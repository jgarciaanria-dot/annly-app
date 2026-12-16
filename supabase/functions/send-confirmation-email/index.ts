// =========================================================
// Supabase Edge Function: send-confirmation-email (multi-tenant)
//
// Tiene DOS formas de dispararse:
//
// 1) Database Webhook de Supabase sobre `appointments` (INSERT y UPDATE) —
//    Postgres llama esta función solo, sin que ningún código JS la invoque.
//    Manda correo al cliente, al dueño y a la profesional de la cita (si tiene
//    correo en su ficha) cuando hay cita nueva, reprogramada o cancelada. Si el negocio tiene más de una sucursal activa, el correo
//    muestra la sucursal de la cita (nombre, dirección, "Cómo llegar") y usa
//    su WhatsApp y su dirección.
//    En la cancelación explica qué pasó con el abono (saldo a favor,
//    penalidad o reembolso) y con el certificado (devuelto al saldo).
//    En la cancelación NO se muestra "total a pagar" (ya no hay nada que pagar).
//
// 2) Llamada directa desde el navegador (fetch con {tipo, businessId, datos})
//    para los correos de Certificados, que no tienen una tabla con webhook
//    propio: comprador, destinatario, negocio (pendiente de pago / activado).
//    Cualquier otro tipo que llegue por esta vía se ignora (los correos de
//    citas los manda solo el webhook).
// =========================================================

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY");
const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
// service_role (no anon) porque necesitamos leer auth.users para el correo del dueño
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const TIPOS_CERTIFICADO = ["certificado_comprador", "certificado_destinatario", "certificado_pendiente_pago", "certificado_activado"];

// Número de WhatsApp: solo dígitos; un número panameño de 8 dígitos recibe el 507
function normalizarWhatsApp(t) {
  let d = String(t || "").replace(/\D/g, "");
  if (d.length === 8) d = "507" + d;
  return d;
}

function construirLinkGoogleCalendar(cita, negocio, direccion) {
  const horaCorta = (cita.hora || "00:00").split(":").slice(0, 2).join(":");
  const fecha = new Date(cita.fecha + "T" + horaCorta + ":00-05:00"); // hora de Panamá
  const fin = new Date(fecha.getTime() + (cita.duracion_min || 60) * 60000);
  const fmt = (d) => d.toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";
  const params = new URLSearchParams({
    action: "TEMPLATE",
    text: `Cita: ${cita.servicio_nombre}`,
    dates: `${fmt(fecha)}/${fmt(fin)}`,
    details: `Cita en ${negocio.nombre || "tu negocio"}. Servicio: ${cita.servicio_nombre}`,
    location: direccion || ""
  });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

function linkGoogleMaps(direccion) {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(direccion + ", Panamá")}`;
}

function formatearFechaHora(cita) {
  const fechaLegible = new Date(cita.fecha + "T00:00:00").toLocaleDateString("es-PA", {
    weekday: "long", day: "numeric", month: "long", year: "numeric"
  });
  const fechaCapitalizada = fechaLegible.charAt(0).toUpperCase() + fechaLegible.slice(1);
  const [h, m] = (cita.hora || "0:0").split(":");
  const hNum = parseInt(h);
  const horaLegible = `${hNum > 12 ? hNum - 12 : (hNum === 0 ? 12 : hNum)}:${m} ${hNum >= 12 ? "p.m." : "a.m."}`;
  return { fechaLegible: fechaCapitalizada, horaLegible };
}

// Correos del negocio: el de acceso al panel (dueño) y, si lo configuró, el correo extra de avisos.
// Siempre llegan a los dos (sin repetir si son el mismo).
function correosDelNegocio(negocio, correoDueno) {
  const lista = [];
  for (const c of [correoDueno, negocio?.correo_avisos]) {
    const limpio = String(c || "").trim();
    if (/^\S+@\S+\.\S+$/.test(limpio) && !lista.some((x) => x.toLowerCase() === limpio.toLowerCase())) lista.push(limpio);
  }
  return lista;
}

async function enviarCorreo(destinatario, nombreRemitente, asunto, html, claveUnica) {
  if (!destinatario) return { skipped: true };
  const headers = { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" };
  // Con la misma clave, Resend no vuelve a enviar el mismo correo (24 h): protege contra
  // webhooks duplicados o repetidos.
  if (claveUnica) headers["Idempotency-Key"] = String(claveUnica).slice(0, 250);
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers,
    body: JSON.stringify({ from: `${nombreRemitente} <notificaciones@annly.app>`, to: destinatario, subject: asunto, html })
  });
  const result = await res.json();
  if (!res.ok) {
    // 409 = ese mismo correo ya se envió: no es un error
    if (res.status === 409) return { ok: true, duplicado: true };
    console.error("Error de Resend:", result);
  }
  return { ok: res.ok, result };
}

// ---------- Molde único de tabla HTML (mismo diseño para todos los correos) ----------
// Diseño: una sola columna que se adapta al celular (sin columnas angostas), título centrado en serif,
// datos como lista limpia (etiqueta pequeña + valor) y botones a todo el ancho.
function mezclarConBlanco(hex, k) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
  if (!m) return "#f4efe8";
  const n = parseInt(m[1], 16), c = [n >> 16 & 255, n >> 8 & 255, n & 255].map(v => Math.round(v + (255 - v) * k));
  return "#" + c.map(v => v.toString(16).padStart(2, "0")).join("");
}
function armarPlantillaCorreo({ nombreNegocio, tagline, colorAcento, emojiHeader, titulo, saludo, subtitulo, filas, botones, notaTitulo, notaTexto, direccion }) {
  const SERIF = "Georgia,'Times New Roman',serif";
  const SANS = "-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
  const tinte = mezclarConBlanco(colorAcento, 0.86);
  // El emoji del calendario muestra siempre "JUL 17" en algunos teléfonos: se cambia por una marca de verificación
  const marca = (emojiHeader === "📅" || emojiHeader === "✅") ? "✓" : emojiHeader;
  const filasHtml = filas.map((f, i) => `
              <tr>
                <td style="padding:10px 0;${i ? "border-top:1px solid #eee8e1;" : ""}">
                  <div style="font-family:${SANS};font-size:10px;line-height:13px;letter-spacing:1.2px;color:#8c8580;text-transform:uppercase;margin-bottom:3px;">${f.etiqueta}</div>
                  <div style="font-family:${SANS};font-size:14.5px;line-height:20px;color:#241f21;font-weight:${f.negrita !== false ? 600 : 400};${f.tachado ? "text-decoration:line-through;color:#a8a29d;" : ""}">${f.valor}</div>
                </td>
              </tr>`).join("");

  const botonesHtml = (botones || []).map((b, i) => `
          <tr>
            <td style="padding:0 20px ${i === botones.length - 1 ? "22px" : "8px"};">
              <a href="${b.url}" target="_blank" style="display:block;${i === 0 ? `background:${colorAcento};color:#ffffff;border:1px solid ${colorAcento};` : `background:#ffffff;color:${colorAcento};border:1px solid ${colorAcento};`}text-decoration:none;padding:12px 14px;border-radius:9px;font-family:${SANS};font-size:14px;font-weight:600;text-align:center;">${b.emoji ? `<span style="font-size:15px;vertical-align:-1px;">${b.emoji === "📆" ? "🗓️" : b.emoji}</span>&nbsp;&nbsp;` : ""}${b.texto}</a>
            </td>
          </tr>`).join("");

  const notaHtml = notaTitulo ? `
          <tr>
            <td style="padding:0 20px 22px;">
              <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f8f5f1;border-left:3px solid ${colorAcento};border-radius:6px;">
                <tr><td style="padding:12px 14px;">
                  <div style="font-family:${SANS};font-size:13px;font-weight:700;color:#241f21;margin-bottom:3px;">${notaTitulo}</div>
                  <div style="font-family:${SANS};font-size:12.5px;line-height:18px;color:#6b645f;">${notaTexto}</div>
                </td></tr>
              </table>
            </td>
          </tr>` : "";

  return `<!DOCTYPE html>
<html lang="es" style="-webkit-text-size-adjust:100%;text-size-adjust:100%;">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${titulo}</title>
<style>html,body,table,td,div,a,span,p{-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;text-size-adjust:100%;}</style></head>
<body style="margin:0;padding:0;background:#f1ece6;color:#241f21;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;text-size-adjust:100%;">
  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f1ece6;">
    <tr><td align="center" style="padding:20px 18px;">
      <table width="440" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:440px;background:#ffffff;border-radius:14px;overflow:hidden;">

        <tr><td style="height:4px;line-height:4px;font-size:0;background:${colorAcento};">&nbsp;</td></tr>

        <tr><td align="center" style="padding:20px 20px 4px;">
          <div style="font-family:${SERIF};font-size:16px;line-height:20px;letter-spacing:2.5px;font-weight:600;color:#241f21;">${nombreNegocio.toUpperCase()}</div>
          ${tagline ? `<div style="font-family:${SANS};margin-top:5px;font-size:9.5px;letter-spacing:2px;color:#9a938d;text-transform:uppercase;">${tagline}</div>` : ""}
        </td></tr>

        <tr><td align="center" style="padding:16px 20px 2px;">
          <table cellpadding="0" cellspacing="0" border="0" align="center"><tr>
            <td align="center" valign="middle" width="44" height="44" style="width:44px;height:44px;border-radius:22px;background:${tinte};font-family:${SANS};font-size:${marca === "✓" || marca === "✕" ? "20px" : "19px"};line-height:44px;font-weight:700;color:${colorAcento};text-align:center;">${marca}</td>
          </tr></table>
        </td></tr>

        <tr><td align="center" style="padding:10px 20px 2px;">
          <div style="font-family:${SERIF};font-size:21px;line-height:27px;font-weight:700;color:#241f21;">${titulo}</div>
        </td></tr>
        <tr><td align="center" style="padding:8px 24px 16px;">
          <div style="font-family:${SANS};font-size:13.5px;line-height:20px;color:#6b645f;"><strong style="color:#241f21;">${saludo}</strong><br>${subtitulo}</div>
        </td></tr>

        <tr><td style="padding:0 20px 16px;">
          <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid #e6dfd7;border-bottom:1px solid #e6dfd7;">
            <tr><td>
              <table width="100%" cellpadding="0" cellspacing="0" border="0">
                ${filasHtml}
              </table>
            </td></tr>
          </table>
        </td></tr>

        ${botonesHtml}
        ${notaHtml}

        <tr><td align="center" style="padding:16px 20px 18px;background:#faf7f4;">
          <div style="font-family:${SERIF};font-size:12px;font-weight:600;letter-spacing:1.8px;color:#4f4843;">${nombreNegocio.toUpperCase()}</div>
          ${direccion ? `<div style="font-family:${SANS};margin-top:4px;font-size:11.5px;line-height:16px;color:#8c8580;">${direccion}</div>` : ""}
        </td></tr>

      </table>
      <div style="font-family:${SANS};font-size:10.5px;color:#a39c96;padding:10px 10px 2px;">Enviado con Annly</div>
    </td></tr>
  </table>
</body>
</html>`;
}

// Fila con el saldo que le queda al certificado tras esta cita (se guarda en la cita al reservar)
function filaSaldoCertificado(cita) {
  if (cita.certificado_saldo_restante === null || cita.certificado_saldo_restante === undefined || cita.certificado_saldo_restante === "") return null;
  return { emoji: "🎁", etiqueta: "SALDO RESTANTE DEL CERTIFICADO", valor: `$${Number(cita.certificado_saldo_restante).toFixed(2)}`, negrita: false };
}

// Cortesía parcial (1–99%): monto que no se le cobra a la clienta. 0 si no aplica.
function cortesiaParcial(cita: any): number {
  const pct = Number(cita.cortesia_pct);
  if (!cita.es_cortesia || !(pct > 0 && pct < 100)) return 0;
  return Math.round((Number(cita.precio_total) || 0) * pct) / 100;
}

// Certificado que el cliente validó al reservar pero que aún no se descontó (precio no fijo):
// se aplica el día de la cita, cuando se confirma el precio final.
function filaCertificadoPorAplicar(cita, audiencia) {
  const monto = Number(cita.certificado_monto) || 0;
  if (!cita.certificado_codigo || monto > 0) return null;
  if (audiencia === "dueno") {
    return { emoji: "🎁", etiqueta: "CERTIFICADO POR APLICAR", valor: `${cita.certificado_codigo} · el cliente lo presentará; se descuenta al completar la cita, según el precio final`, negrita: false };
  }
  return { emoji: "🎁", etiqueta: "CERTIFICADO", valor: `${cita.certificado_codigo} · validado. No se ha descontado nada: se aplicará el día de tu cita, cuando se confirme el precio`, negrita: false };
}

// Fila de sucursal (solo cuando el negocio tiene más de una)
function filaSucursal(sucursal, tachado) {
  if (!sucursal) return [];
  const valor = sucursal.direccion ? `${sucursal.nombre}<br><span style="font-size:14px;font-weight:400;color:#626b7d;">${sucursal.direccion}</span>` : sucursal.nombre;
  return [{ emoji: "📍", etiqueta: "SUCURSAL", valor, tachado }];
}

// Qué pasó con el abono y el certificado al cancelar (lo guarda el panel en la cita)
function filasCancelacion(cita, audiencia) {
  const f = [];
  const cli = audiencia === "cliente";
  const abono = Number(cita.abono_monto) || 0;
  const dev = Number(cita.certificado_devuelto) || 0;
  if (abono > 0 && cita.abono_destino) {
    let valor = "";
    if (cita.abono_destino === "credito") {
      const vence = cita.credito_vence
        ? new Date(cita.credito_vence + "T00:00:00").toLocaleDateString("es-PA", { day: "numeric", month: "long", year: "numeric" })
        : "";
      valor = cli
        ? `$${abono.toFixed(2)} quedó como saldo a favor. Úsalo al reservar con el código <strong>${cita.credito_codigo || ""}</strong>${vence ? ", válido hasta el " + vence : ""}.`
        : `$${abono.toFixed(2)} pasó a saldo a favor del cliente (${cita.credito_codigo || ""}${vence ? ", vence el " + vence : ""}).`;
    } else if (cita.abono_destino === "penalidad") {
      const porque = cita.cancelacion_caso === "no_show"
        ? (cli ? "no te presentaste a la cita" : "no se presentó")
        : "la cancelación fue con menos aviso del mínimo";
      valor = cli ? `$${abono.toFixed(2)} no es reembolsable porque ${porque}.` : `$${abono.toFixed(2)} queda como penalidad: ${porque}.`;
    } else if (cita.abono_destino === "reembolso") {
      const medio = { yappy: "Yappy", transferencia: "transferencia", efectivo: "efectivo" }[cita.reembolso_metodo] || "el medio acordado";
      valor = cli ? `Te devolveremos $${abono.toFixed(2)} por ${medio}.` : `Hay que devolverle $${abono.toFixed(2)} por ${medio}.`;
    }
    if (valor) f.push({ emoji: "💳", etiqueta: cli ? "TU ABONO" : "ABONO", valor, negrita: false });
  }
  if (dev > 0) {
    f.push({ emoji: "🎁", etiqueta: "CERTIFICADO", valor: `${cli ? "Te devolvimos" : "Se devolvieron"} $${dev.toFixed(2)} al certificado ${cita.certificado_codigo || ""}.`, negrita: false });
  } else if (cita.certificado_codigo && Number(cita.certificado_monto) > 0 && cita.cancelacion_caso === "no_show") {
    f.push({ emoji: "🎁", etiqueta: "CERTIFICADO", valor: cli ? "El certificado de cortesía se consumió al no presentarte a la cita." : "El certificado de cortesía se consumió (no se presentó).", negrita: false });
  }
  return f;
}

function subtituloCancelacion(cita, audiencia) {
  const c = cita.cancelacion_caso, cli = audiencia === "cliente";
  if (c === "abono_rechazado") return cli ? "No pudimos validar tu abono, así que tu reserva fue cancelada. Si fue un error, escríbenos y lo revisamos." : "Cancelaste la reserva porque el abono no llegó.";
  if (c === "no_show") return cli ? "No te presentaste a tu cita. Si quieres reservar de nuevo, contáctanos." : "El cliente no se presentó a su cita.";
  if (c === "negocio") return cli ? "Lamentamos tener que cancelar tu cita. Contáctanos para reservar de nuevo." : "Cancelaste esta cita desde el negocio.";
  if (c === "tarde") return cli ? "Tu cita fue cancelada con menos aviso del mínimo." : "El cliente canceló con menos aviso del mínimo.";
  return cli ? "Si fue un error o quieres reservar de nuevo, contáctanos." : "Un cliente canceló su cita.";
}

// ---------- Arma los datos (filas/botones/texto) según destinatario + tipo de CITA ----------
// sucursal: { nombre, direccion, telefono } o null (negocio con una sola sucursal)
function armarCorreoCita(audiencia, tipo, cita, negocio, profesional, sucursal, pagoAutomatico = false) {
  const nombreNegocio = negocio.nombre || "Tu negocio";
  const tagline = negocio.categoria ? negocio.categoria.toUpperCase() : "";
  const colorAcento = negocio.color_primario || "#a47c48";
  const { fechaLegible, horaLegible } = formatearFechaHora(cita);
  // Dirección y WhatsApp: los de la sucursal de la cita, con los del negocio como respaldo
  const direccion = (sucursal && sucursal.direccion) || negocio.direccion || "";
  const linkCalendario = construirLinkGoogleCalendar(cita, negocio, direccion);
  const tachado = tipo === "cancelada";
  const whatsappNegocio = (sucursal && sucursal.telefono) ? normalizarWhatsApp(sucursal.telefono) : (negocio.whatsapp || "").replace(/\D/g, "");
  const telCliente = (cita.cliente_telefono || "").replace(/\D/g, "");
  const nombreLugar = sucursal ? `${nombreNegocio} · ${sucursal.nombre}` : nombreNegocio;
  const pie = sucursal ? `${sucursal.nombre}${direccion ? " · " + direccion : ""}` : direccion;

  if (audiencia === "cliente") {
    const filas = [
      { emoji: "👤", etiqueta: "CLIENTE", valor: cita.cliente_nombre || "" },
      { emoji: "🏷️", etiqueta: "SERVICIO", valor: cita.servicio_nombre || "", tachado },
      ...(profesional ? [{ emoji: "💆", etiqueta: "PROFESIONAL", valor: profesional, tachado }] : []),
      ...filaSucursal(sucursal, tachado),
      { emoji: "📅", etiqueta: "FECHA", valor: fechaLegible, tachado },
      { emoji: "🕘", etiqueta: "HORA", valor: horaLegible, tachado }
    ];
    const abono = Number(cita.abono_monto) || 0;
    const certMontoCliente = Number(cita.certificado_monto) || 0;
    let notaAbono = null;
    if (cita.es_cortesia && !(Number(cita.cortesia_pct) < 100)) {
      // Cortesía total: la clienta no paga nada; no se muestran precios
      filas.push({ emoji: "🎁", etiqueta: "CORTESÍA", valor: "Este servicio es una cortesía: no tienes nada que pagar" });
    } else if (cita.precio_es_consultar) {
      filas.push({ emoji: "$", etiqueta: "PRECIO", valor: "Por confirmar" });
      { const pend = filaCertificadoPorAplicar(cita, audiencia); if (pend && tipo !== "cancelada") filas.push(pend); }
      if (certMontoCliente > 0 && tipo !== "cancelada") {
        filas.push({ emoji: "🎁", etiqueta: "CERTIFICADO APLICADO", valor: `-$${certMontoCliente.toFixed(2)} (${cita.certificado_codigo || ""})`, negrita: false });
        const saldoCert = filaSaldoCertificado(cita);
        if (saldoCert) filas.push(saldoCert);
      }
      if (abono > 0 && tipo !== "cancelada") {
        filas.push({ emoji: "✓", etiqueta: "ABONO PAGADO", valor: `$${abono.toFixed(2)}` });
        notaAbono = "El precio final se confirma el día de tu cita según el servicio acordado — tu abono y tu certificado (si aplicaste uno) se descuentan del total.";
      }
    } else {
      const precioServicio = Number(cita.precio_total) || 0;
      const descCortesia = cortesiaParcial(cita);
      const totalAntesDeAbono = Math.max(0, precioServicio - descCortesia - certMontoCliente);
      const porPagar = Math.max(0, totalAntesDeAbono - abono);
      filas.push({ emoji: "$", etiqueta: "PRECIO DEL SERVICIO", valor: `$${precioServicio.toFixed(2)}`, negrita: false });
      if (descCortesia > 0) filas.push({ emoji: "🎁", etiqueta: `CORTESÍA ${Number(cita.cortesia_pct)}%`, valor: `-$${descCortesia.toFixed(2)}`, negrita: false });
      { const pend = filaCertificadoPorAplicar(cita, audiencia); if (pend && tipo !== "cancelada") filas.push(pend); }
      if (certMontoCliente > 0 && tipo !== "cancelada") {
        filas.push({ emoji: "🎁", etiqueta: "CERTIFICADO APLICADO", valor: `-$${certMontoCliente.toFixed(2)} (${cita.certificado_codigo || ""})`, negrita: false });
        const saldoCert = filaSaldoCertificado(cita);
        if (saldoCert) filas.push(saldoCert);
      }
      if (abono > 0 && tipo !== "cancelada") {
        filas.push({ emoji: "✓", etiqueta: "ABONO PAGADO", valor: `-$${abono.toFixed(2)}`, negrita: false });
      }
      // En una cita cancelada ya no hay nada que pagar ese día
      if (tipo !== "cancelada") filas.push({ emoji: "$", etiqueta: "TOTAL A PAGAR EL DÍA DE LA CITA", valor: `$${porPagar.toFixed(2)}` });
    }
    const mensajeWa = encodeURIComponent(`Hola, quisiera hacer un cambio en mi cita del ${fechaLegible} a las ${horaLegible} (${cita.servicio_nombre})${sucursal ? " en " + sucursal.nombre : ""}.`);
    const botonWaNegocio = whatsappNegocio ? { emoji: "💬", texto: `Escribir a ${nombreLugar}`, url: `https://wa.me/${whatsappNegocio}?text=${mensajeWa}`, color: "#20c66a" } : null;
    // "Cómo llegar": solo con varias sucursales, para que el cliente vaya a la correcta
    const botonComoLlegar = (sucursal && direccion) ? { emoji: "📍", texto: `Cómo llegar a ${sucursal.nombre}`, url: linkGoogleMaps(direccion), color: "#6B7280" } : null;

    if (tipo === "por_confirmar" && pagoAutomatico) {
      // Pagó con el botón de Yappy y la confirmación automática aún no llega: no es un abono a mano
      return {
        asunto: `Estamos confirmando tu pago — ${nombreLugar}`,
        html: armarPlantillaCorreo({
          nombreNegocio, tagline, colorAcento, emojiHeader: "💳",
          titulo: "¡Recibimos tu pago!", saludo: `Hola, ${cita.cliente_nombre || ""}!`,
          subtitulo: "Estamos confirmando tu pago con Yappy. En unos minutos recibirás la confirmación de tu cita.",
          filas,
          botones: [botonWaNegocio].filter(Boolean),
          notaTitulo: "¿Qué sigue?",
          notaTexto: `No necesitas hacer nada más. Tu pago por Yappy${cita.comprobante ? " (orden " + cita.comprobante + ")" : ""} se está confirmando y tu cita quedará confirmada automáticamente.`,
          direccion: pie
        })
      };
    }
    if (tipo === "por_confirmar") {
      return {
        asunto: `Recibimos tu reserva — ${nombreLugar}`,
        html: armarPlantillaCorreo({
          nombreNegocio, tagline, colorAcento, emojiHeader: "⏳",
          titulo: "¡Recibimos tu reserva!", saludo: `Hola, ${cita.cliente_nombre || ""}!`,
          subtitulo: "Tu horario quedó apartado. Estamos validando tu abono y te avisaremos por correo apenas quede confirmada.",
          filas,
          botones: [botonWaNegocio].filter(Boolean),
          notaTitulo: "¿Qué sigue?",
          notaTexto: `Revisaremos tu comprobante${cita.comprobante ? " (" + cita.comprobante + ")" : ""}. Si hay algún problema con el pago, te escribiremos.`,
          direccion: pie
        })
      };
    }
    if (tipo === "nueva" || tipo === "abono_confirmado") {
      return {
        asunto: `Tu cita ha sido confirmada — ${nombreLugar}`,
        html: armarPlantillaCorreo({
          nombreNegocio, tagline, colorAcento, emojiHeader: "📅",
          titulo: "¡Tu cita está confirmada!", saludo: `Hola, ${cita.cliente_nombre || ""}!`,
          subtitulo: "Tu cita ha sido agendada con éxito. Aquí tienes toda la información.",
          filas,
          botones: [{ emoji: "📆", texto: "Agregar a Google Calendar", url: linkCalendario, color: "#4285F4" }, botonComoLlegar, botonWaNegocio].filter(Boolean),
          notaTitulo: notaAbono ? "Sobre tu abono" : "¿Necesitas hacer algún cambio?",
          notaTexto: notaAbono || "Puedes contactarnos por WhatsApp. Estamos para ayudarte.",
          direccion: pie
        })
      };
    }
    if (tipo === "reprogramada") {
      return {
        asunto: `Tu cita cambió de horario — ${nombreLugar}`,
        html: armarPlantillaCorreo({
          nombreNegocio, tagline, colorAcento, emojiHeader: "🔄",
          titulo: "¡Tu cita cambió de horario!", saludo: `Hola, ${cita.cliente_nombre || ""}!`,
          subtitulo: "Estos son los datos actualizados de tu cita.",
          filas,
          botones: [{ emoji: "📆", texto: "Agregar a Google Calendar", url: linkCalendario, color: "#4285F4" }, botonComoLlegar, botonWaNegocio].filter(Boolean),
          notaTitulo: notaAbono ? "Sobre tu abono" : "¿Necesitas hacer algún cambio?",
          notaTexto: notaAbono || "Puedes contactarnos por WhatsApp. Estamos para ayudarte.",
          direccion: pie
        })
      };
    }
    return {
      asunto: `Tu cita fue cancelada — ${nombreLugar}`,
      html: armarPlantillaCorreo({
        nombreNegocio, tagline, colorAcento: "#C2695A", emojiHeader: "✕",
        titulo: "Tu cita fue cancelada", saludo: `Hola, ${cita.cliente_nombre || ""}!`,
        subtitulo: subtituloCancelacion(cita, "cliente"),
        filas: [...filas, ...filasCancelacion(cita, "cliente")],
        botones: [botonWaNegocio ? { ...botonWaNegocio, texto: "Reservar otra cita" } : null].filter(Boolean),
        direccion: pie
      })
    };
  }

  // audiencia === "dueno"
  const abonoDueno = Number(cita.abono_monto) || 0;
  const certMontoDueno = Number(cita.certificado_monto) || 0;
  const filas = [
    { emoji: "👤", etiqueta: "CLIENTE", valor: cita.cliente_nombre || "" },
    { emoji: "💬", etiqueta: "WHATSAPP", valor: cita.cliente_telefono || "—", negrita: false },
    { emoji: "🏷️", etiqueta: "SERVICIO", valor: cita.servicio_nombre || "", tachado },
    ...(profesional ? [{ emoji: "💆", etiqueta: "PROFESIONAL", valor: profesional, tachado }] : []),
    ...filaSucursal(sucursal, tachado),
    { emoji: "📅", etiqueta: "FECHA", valor: fechaLegible, tachado },
    { emoji: "🕘", etiqueta: "HORA", valor: horaLegible, tachado }
  ];
  let notaAbonoDueno = null;
  if (cita.es_cortesia && !(Number(cita.cortesia_pct) < 100)) {
    // Cortesía total: no se cobra; la profesional recibe su comisión sobre el precio del servicio
    filas.push({ emoji: "🎁", etiqueta: "CORTESÍA", valor: `No se cobra al cliente · comisión sobre $${(Number(cita.precio_total) || 0).toFixed(2)}`, negrita: false });
  } else if (cita.precio_es_consultar) {
    filas.push({ emoji: "$", etiqueta: "PRECIO", valor: "Por confirmar" });
    { const pend = filaCertificadoPorAplicar(cita, audiencia); if (pend && tipo !== "cancelada") filas.push(pend); }
    if (certMontoDueno > 0 && tipo !== "cancelada") {
      filas.push({ emoji: "🎁", etiqueta: "CERTIFICADO APLICADO", valor: `-$${certMontoDueno.toFixed(2)} (${cita.certificado_codigo || ""})`, negrita: false });
      const saldoCert = filaSaldoCertificado(cita);
      if (saldoCert) filas.push(saldoCert);
    }
    if (abonoDueno > 0 && tipo !== "cancelada") {
      filas.push({ emoji: "✓", etiqueta: "ABONO YA PAGADO", valor: `$${abonoDueno.toFixed(2)}` });
      notaAbonoDueno = `El precio es "desde", así que el total se confirma con el cliente el día de la cita. Ya pagó $${abonoDueno.toFixed(2)} de abono${certMontoDueno > 0 ? ` y aplicó un certificado de $${certMontoDueno.toFixed(2)}` : ''} — descuéntalo(s) del total acordado.`;
    }
  } else {
    const precioServicioDueno = Number(cita.precio_total) || 0;
    const descCortesiaDueno = cortesiaParcial(cita);
    const totalAntesDeAbonoDueno = Math.max(0, precioServicioDueno - descCortesiaDueno - certMontoDueno);
    const porPagarDueno = Math.max(0, totalAntesDeAbonoDueno - abonoDueno);
    filas.push({ emoji: "$", etiqueta: "PRECIO DEL SERVICIO", valor: `$${precioServicioDueno.toFixed(2)}`, negrita: false });
    if (descCortesiaDueno > 0) filas.push({ emoji: "🎁", etiqueta: `CORTESÍA ${Number(cita.cortesia_pct)}%`, valor: `-$${descCortesiaDueno.toFixed(2)} · comisión sobre $${precioServicioDueno.toFixed(2)}`, negrita: false });
    { const pend = filaCertificadoPorAplicar(cita, audiencia); if (pend && tipo !== "cancelada") filas.push(pend); }
    if (certMontoDueno > 0 && tipo !== "cancelada") {
      filas.push({ emoji: "🎁", etiqueta: "CERTIFICADO APLICADO", valor: `-$${certMontoDueno.toFixed(2)} (${cita.certificado_codigo || ""})`, negrita: false });
      const saldoCert = filaSaldoCertificado(cita);
      if (saldoCert) filas.push(saldoCert);
    }
    if (abonoDueno > 0 && tipo !== "cancelada") {
      filas.push({ emoji: "✓", etiqueta: "ABONO YA PAGADO", valor: `-$${abonoDueno.toFixed(2)}`, negrita: false });
    }
    // En una cita cancelada ya no hay nada pendiente de cobrar
    if (tipo !== "cancelada") filas.push({ emoji: "$", etiqueta: "LE FALTA PAGAR", valor: `$${porPagarDueno.toFixed(2)}` });
  }
  const mensajeWaCliente = encodeURIComponent(`Hola ${cita.cliente_nombre || ""}, te escribo de ${nombreLugar} sobre tu cita del ${fechaLegible} a las ${horaLegible}.`);
  const botonContactarCliente = telCliente ? { emoji: "💬", texto: `Contactar a ${cita.cliente_nombre || "cliente"} por WhatsApp`, url: `https://wa.me/${telCliente}?text=${mensajeWaCliente}`, color: "#20c66a" } : null;
  const enSucursal = sucursal ? ` en ${sucursal.nombre}` : "";

  if (tipo === "por_confirmar" && pagoAutomatico) {
    return {
      asunto: `Reserva con pago por Yappy en confirmación${enSucursal}: ${cita.cliente_nombre || "Cliente"} — ${nombreNegocio}`,
      html: armarPlantillaCorreo({
        nombreNegocio, tagline, colorAcento, emojiHeader: "💳",
        titulo: "Reserva con pago por Yappy", saludo: "",
        subtitulo: `Un cliente reservó${enSucursal} y pagó con el botón de Yappy. La cita se confirmará sola cuando Yappy avise.`,
        filas: [...filas, { emoji: "🧾", etiqueta: "ORDEN DE YAPPY", valor: cita.comprobante || "—", negrita: false }],
        botones: [botonContactarCliente].filter(Boolean),
        notaTitulo: "¿Debo hacer algo?",
        notaTexto: "No. Si en unos minutos no se confirma sola, revisa el pago en tu cuenta de Yappy y confírmala en Panel de administración → Citas → Por confirmar abono.",
        direccion: pie
      })
    };
  }
  if (tipo === "por_confirmar") {
    return {
      asunto: `Abono por confirmar${enSucursal}: ${cita.cliente_nombre || "Cliente"} — ${nombreNegocio}`,
      html: armarPlantillaCorreo({
        nombreNegocio, tagline, colorAcento, emojiHeader: "🔔",
        titulo: "Nueva reserva por confirmar", saludo: "",
        subtitulo: `Un cliente reservó${enSucursal} y pagó el abono a mano. Revisa que el dinero haya llegado y confírmala.`,
        filas: [...filas, { emoji: "🧾", etiqueta: "COMPROBANTE", valor: cita.comprobante || "—", negrita: false }],
        botones: [botonContactarCliente].filter(Boolean),
        notaTitulo: "¿Dónde la confirmo?",
        notaTexto: "Panel de administración → Citas → Por confirmar abono. Hasta que la confirmes, el cliente no recibe la confirmación y el horario queda apartado.",
        direccion: pie
      })
    };
  }
  if (tipo === "nueva") {
    return {
      asunto: `Nueva cita agendada${enSucursal}: ${cita.cliente_nombre || "Cliente"} — ${nombreNegocio}`,
      html: armarPlantillaCorreo({
        nombreNegocio, tagline, colorAcento, emojiHeader: "📅",
        titulo: "¡Nueva cita agendada!", saludo: "", subtitulo: `Tienes una nueva cita en tu agenda${enSucursal}.`,
        filas,
        botones: [{ emoji: "📆", texto: "Agregar a Google Calendar", url: linkCalendario, color: "#4285F4" }, botonContactarCliente].filter(Boolean),
        notaTitulo: notaAbonoDueno ? "Sobre el abono" : "Recuerda preparar todo para su visita",
        notaTexto: notaAbonoDueno || "Tu cliente tiene una nueva cita en la agenda.",
        direccion: pie
      })
    };
  }
  if (tipo === "reprogramada") {
    return {
      asunto: `Cita reprogramada${enSucursal}: ${cita.cliente_nombre || "Cliente"} — ${nombreNegocio}`,
      html: armarPlantillaCorreo({
        nombreNegocio, tagline, colorAcento, emojiHeader: "🔄",
        titulo: "Cita reprogramada", saludo: "", subtitulo: "Un cliente cambió el horario de su cita.",
        filas,
        botones: [{ emoji: "📆", texto: "Agregar a Google Calendar", url: linkCalendario, color: "#4285F4" }, botonContactarCliente].filter(Boolean),
        notaTitulo: notaAbonoDueno ? "Sobre el abono" : null,
        notaTexto: notaAbonoDueno || null,
        direccion: pie
      })
    };
  }
  return {
    asunto: `Cita cancelada${enSucursal}: ${cita.cliente_nombre || "Cliente"} — ${nombreNegocio}`,
    html: armarPlantillaCorreo({
      nombreNegocio, tagline, colorAcento: "#C2695A", emojiHeader: "✕",
      titulo: "Cita cancelada", saludo: "", subtitulo: subtituloCancelacion(cita, "dueno"),
      filas: [...filas, ...filasCancelacion(cita, "dueno")],
      botones: [botonContactarCliente].filter(Boolean),
      direccion: pie
    })
  };
}

// ---------- Arma los correos de CERTIFICADOS (llamada directa vía fetch, no webhook) ----------
function armarCorreoCertificado(tipo, negocio, datos) {
  const nombreNegocio = negocio.nombre || "Tu negocio";
  const tagline = negocio.categoria ? negocio.categoria.toUpperCase() : "";
  const colorAcento = negocio.color_primario || "#a47c48";

  if (tipo === "certificado_comprador") {
    const filas = [
      { emoji: "🎁", etiqueta: "CÓDIGO", valor: datos.codigo || "" },
      { emoji: "$", etiqueta: "MONTO", valor: `$${Number(datos.monto || 0).toFixed(2)}` },
      { emoji: "👤", etiqueta: "PARA", valor: datos.nombreDestinatario || "—" },
      { emoji: "📅", etiqueta: "VENCE", valor: datos.fechaVencimiento || "—" }
    ];
    return {
      asunto: `Tu certificado de regalo está listo — ${nombreNegocio}`,
      html: armarPlantillaCorreo({
        nombreNegocio, tagline, colorAcento, emojiHeader: "🎁",
        titulo: "¡Gracias por tu compra!", saludo: `Hola, ${datos.nombreComprador || ""}!`,
        subtitulo: `Tu certificado ya está en camino a ${datos.nombreDestinatario || "su destinatario"}.`,
        filas, botones: [], direccion: negocio.direccion
      })
    };
  }

  if (tipo === "certificado_destinatario") {
    // El monto NO se muestra aquí: el destinatario lo ve al abrir su regalo.
    // (El comprador sí recibe el monto en su propio correo.)
    const filas = [
      { emoji: "💝", etiqueta: "DE PARTE DE", valor: datos.nombreComprador || "Alguien especial" }
    ];
    if (datos.mensaje) filas.push({ emoji: "💬", etiqueta: "MENSAJE", valor: datos.mensaje, negrita: false });
    return {
      asunto: `Tienes un regalo de ${nombreNegocio}`,
      html: armarPlantillaCorreo({
        nombreNegocio, tagline, colorAcento, emojiHeader: "🎁",
        titulo: "¡Alguien pensó en ti!", saludo: "",
        subtitulo: `${datos.nombreComprador || "Alguien"} quiere regalarte una experiencia especial en ${nombreNegocio}.`,
        filas,
        botones: datos.linkCertificado ? [{ emoji: "🎁", texto: "Abrir mi regalo", url: datos.linkCertificado, color: colorAcento }] : [],
        direccion: negocio.direccion
      })
    };
  }

  if (tipo === "certificado_pendiente_pago") {
    const filas = [
      { emoji: "$", etiqueta: "MONTO", valor: `$${Number(datos.monto || 0).toFixed(2)}` },
      { emoji: "👤", etiqueta: "COMPRADOR", valor: datos.nombreComprador || "" },
      { emoji: "💳", etiqueta: "MÉTODO DE PAGO", valor: datos.metodoPago === "bank" ? "Transferencia" : "Yappy", negrita: false },
      { emoji: "🧾", etiqueta: "COMPROBANTE", valor: datos.comprobante || "—", negrita: false }
    ];
    return {
      asunto: `Nueva compra de certificado — $${Number(datos.monto || 0).toFixed(2)}`,
      html: armarPlantillaCorreo({
        nombreNegocio, tagline, colorAcento, emojiHeader: "🔔",
        titulo: "Nuevo certificado por confirmar", saludo: "",
        subtitulo: "Un cliente compró un certificado — revisa el pago para activarlo.",
        filas, botones: [],
        notaTitulo: "¿Dónde lo confirmo?",
        notaTexto: "Panel de administración → Certificados → Pendientes de pago.",
        direccion: negocio.direccion
      })
    };
  }

  // certificado_activado
  return {
    asunto: `Certificado activado — ${datos.codigo || ""}`,
    html: armarPlantillaCorreo({
      nombreNegocio, tagline, colorAcento, emojiHeader: "✅",
      titulo: "Certificado activado", saludo: "",
      subtitulo: `El certificado ${datos.codigo || ""} quedó activo y se le notificó al comprador y al destinatario.`,
      filas: [], botones: [], direccion: negocio.direccion
    })
  };
}

async function manejarCertificado(req) {
  const { tipo, businessId, datos } = await req.json();
  if (!tipo || !businessId) {
    return new Response(JSON.stringify({ ok: false, error: "Faltan tipo o businessId" }), {
      status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  }

  const { data: negocio, error: errNegocio } = await sb.from("businesses").select("*").eq("id", businessId).maybeSingle();
  if (errNegocio || !negocio) {
    return new Response(JSON.stringify({ ok: false, error: "Negocio no encontrado" }), {
      status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  }

  let correoDueno = null;
  if (negocio.owner_user_id) {
    const { data: userData } = await sb.auth.admin.getUserById(negocio.owner_user_id);
    correoDueno = userData?.user?.email || null;
  }

  const dirigidoAlNegocio = tipo === "certificado_pendiente_pago" || tipo === "certificado_activado";
  const destinatarios = dirigidoAlNegocio
    ? correosDelNegocio(negocio, correoDueno)
    : [datos?.correoComprador || datos?.correoDestinatario].filter(Boolean);
  if (!destinatarios.length) {
    return new Response(JSON.stringify({ ok: false, error: "Sin destinatario para este correo" }), {
      status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  }

  const { asunto, html } = armarCorreoCertificado(tipo, negocio, datos || {});
  const resultados = await Promise.all(destinatarios.map((d) => enviarCorreo(d, negocio.nombre || "Tu negocio", asunto, html)));
  const resultado = { ok: resultados.some((r) => r.ok), skipped: resultados.every((r) => r.skipped) };

  return new Response(JSON.stringify({ ok: !!resultado.ok || !!resultado.skipped }), {
    status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" }
  });
}

// Sucursal de la cita: solo se muestra si el negocio tiene más de una sucursal activa
async function leerSucursalCita(cita) {
  if (!cita.location_id) return null;
  const { count, error: errCount } = await sb.from("locations").select("id", { count: "exact", head: true })
    .eq("business_id", cita.business_id).eq("is_active", true);
  if (errCount) { console.error("No se pudo contar las sucursales:", errCount); return null; }
  if (!count || count < 2) return null;
  const { data: loc, error } = await sb.from("locations").select("name, address, phone").eq("id", cita.location_id).maybeSingle();
  if (error || !loc) { if (error) console.error("No se pudo leer la sucursal:", error); return null; }
  return { nombre: loc.name, direccion: loc.address || "", telefono: loc.phone || "" };
}

async function manejarWebhookCita(payload) {
  const cita = payload.record;
  const anterior = payload.old_record;
  const tipoEvento = payload.type; // 'INSERT' | 'UPDATE'

  if (!cita) return new Response(JSON.stringify({ skipped: true, reason: "sin registro" }), { status: 200 });

  let tipo = null;
  if (tipoEvento === "INSERT") {
    // Abono pagado a mano: todavía no es una cita confirmada
    tipo = cita.estado === "por_confirmar" ? "por_confirmar" : "nueva";
  } else if (tipoEvento === "UPDATE") {
    if (anterior?.estado === "por_confirmar" && cita.estado === "confirmada") {
      // El negocio confirmó el abono: ahora sí sale la confirmación (solo al cliente)
      tipo = "abono_confirmado";
    } else if (cita.estado === "cancelada" && anterior?.estado !== "cancelada") {
      tipo = "cancelada";
    } else if (anterior && (cita.fecha !== anterior.fecha || cita.hora !== anterior.hora)) {
      tipo = "reprogramada";
    } else {
      return new Response(JSON.stringify({ skipped: true, reason: "cambio no relevante para correo" }), { status: 200 });
    }
  } else {
    return new Response(JSON.stringify({ skipped: true, reason: "tipo de evento desconocido" }), { status: 200 });
  }

  const { data: negocio, error: errNegocio } = await sb.from("businesses").select("*").eq("id", cita.business_id).maybeSingle();
  if (errNegocio || !negocio) {
    console.error("No se encontró el negocio para business_id:", cita.business_id, errNegocio);
    return new Response(JSON.stringify({ skipped: true, reason: "negocio no encontrado" }), { status: 200 });
  }

  let correoDueno = null;
  if (negocio.owner_user_id) {
    const { data: userData, error: errUser } = await sb.auth.admin.getUserById(negocio.owner_user_id);
    if (errUser) console.error("No se pudo leer el correo del dueño:", errUser);
    correoDueno = userData?.user?.email || null;
  }

  // Profesional con quien se reservó (garantía para el cliente y aviso para el negocio)
  let profesional = null;
  let correoProfesional = null;
  if (cita.employee_id) {
    const { data: emp, error: errEmp } = await sb.from("employees").select("nombre, correo").eq("id", cita.employee_id).maybeSingle();
    if (errEmp) console.error("No se pudo leer el profesional:", errEmp);
    profesional = emp?.nombre || null;
    const correoEmp = String(emp?.correo || "").trim();
    if (/^\S+@\S+\.\S+$/.test(correoEmp)) correoProfesional = correoEmp;
  }

  const sucursal = await leerSucursalCita(cita);

  // ¿Pagó con el botón de Yappy (orden registrada por el servidor) y solo falta que Yappy avise? Entonces no es un abono a mano
  let pagoAutomatico = false;
  if (tipo === "por_confirmar" && cita.comprobante) {
    const { data: yo } = await sb.from("yappy_orders").select("id").eq("business_id", cita.business_id).eq("order_id", String(cita.comprobante).trim()).maybeSingle();
    pagoAutomatico = !!yo;
  }

  // Clave única por cita, tipo de aviso y horario: si el webhook llega repetido, no se duplican los correos
  const base = [tipo, cita.id, anterior ? `${anterior.fecha}-${anterior.hora}` : "", `${cita.fecha}-${cita.hora}`, cita.estado].join("|");
  const envios = [];
  if (cita.cliente_correo) {
    const { asunto, html } = armarCorreoCita("cliente", tipo, cita, negocio, profesional, sucursal, pagoAutomatico);
    envios.push(enviarCorreo(cita.cliente_correo, negocio.nombre || "Tu negocio", asunto, html, `cliente|${base}|${cita.cliente_correo}`));
  }
  if (tipo !== "abono_confirmado") {
    const { asunto, html } = armarCorreoCita("dueno", tipo, cita, negocio, profesional, sucursal, pagoAutomatico);
    for (const correo of correosDelNegocio(negocio, correoDueno)) {
      envios.push(enviarCorreo(correo, "Annly", asunto, html, `dueno|${base}|${correo}`));
    }
  }
  // Aviso a la profesional de la cita (si tiene correo en su ficha): nueva, abono confirmado, reprogramada o cancelada.
  // No se le avisa mientras el abono está por confirmar (aún no es una cita firme), ni si su correo ya es uno de los del negocio.
  if (correoProfesional && tipo !== "por_confirmar") {
    const yaLoRecibe = correosDelNegocio(negocio, correoDueno).some((x) => x.toLowerCase() === correoProfesional.toLowerCase());
    if (!yaLoRecibe) {
      const tipoProf = tipo === "abono_confirmado" ? "nueva" : tipo;
      const { asunto, html } = armarCorreoCita("dueno", tipoProf, cita, negocio, profesional, sucursal, pagoAutomatico);
      envios.push(enviarCorreo(correoProfesional, "Annly", asunto, html, `prof|${base}|${correoProfesional}`));
    }
  }

  await Promise.all(envios);
  return new Response(JSON.stringify({ sent: true, tipo }), { status: 200 });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const payload = await req.clone().json();

    // Llamada directa: solo se atienden los correos de certificados.
    // Los de citas los manda el webhook de appointments; cualquier otro tipo se ignora.
    if (payload.tipo && payload.businessId) {
      if (!TIPOS_CERTIFICADO.includes(payload.tipo)) {
        return new Response(JSON.stringify({ ok: true, skipped: true, reason: "tipo atendido por el webhook de citas" }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }
      return await manejarCertificado(req);
    }

    // Si no, es el Database Webhook de appointments.
    return await manejarWebhookCita(payload);

  } catch (err) {
    console.error("Error en la función:", err);
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  }
});
