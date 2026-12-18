// =========================================================
// Supabase Edge Function: recordatorios-citas (multi-tenant)
//
// 1) Sin cuerpo (lo llama pg_cron cada 15 min): manda el recordatorio de 24 h a las citas
//    que tocan (ver public.citas_para_recordatorio) de los negocios con recordatorios_activos.
//    El correo trae el botón "Confirmar mi cita". Nunca cancela nada: si la clienta no confirma
//    en 12 h, el panel la muestra en ámbar ("Sin confirmar") para gestionarla por contacto.
//    En la misma vuelta manda el AVISO del mismo día (3 h antes, sin botón de confirmar) a todas
//    las citas confirmadas reservadas con 3 h o más de anticipación (ver public.citas_para_aviso).
// 2) { accion: 'confirmar', token }: lo llama la página /confirmar.html del correo. Marca la
//    asistencia confirmada (y la otra cita si es doble). No dispara correos (el webhook la ignora).
// 3) { accion: 'vista' | 'vista_aviso', token }: devuelve el HTML sin enviarlo (para revisar).
// Seguro de llamar sin sesión: solo envía lo que toca y no devuelve datos privados.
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
// Número de WhatsApp: solo dígitos; un número panameño de 8 dígitos recibe el 507
function normalizarWhatsApp(t) {
  let d = String(t || "").replace(/\D/g, "");
  if (d.length === 8) d = "507" + d;
  return d;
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


function filaSucursal(sucursal, tachado) {
  if (!sucursal) return [];
  const valor = sucursal.direccion ? `${sucursal.nombre}<br><span style="font-size:14px;font-weight:400;color:#626b7d;">${sucursal.direccion}</span>` : sucursal.nombre;
  return [{ emoji: "📍", etiqueta: "SUCURSAL", valor, tachado }];
}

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


// Página de confirmación (vive en el sitio, porque las funciones no sirven HTML)
const SITIO = Deno.env.get("ANNLY_SITIO") || "https://annly.app";

function armarRecordatorio(cita, negocio, profesional, sucursal) {
  const nombreNegocio = negocio.nombre || "Tu negocio";
  const tagline = negocio.categoria ? negocio.categoria.toUpperCase() : "";
  const colorAcento = negocio.color_primario || "#a47c48";
  const { fechaLegible, horaLegible } = formatearFechaHora(cita);
  const direccion = (sucursal && sucursal.direccion) || negocio.direccion || "";
  const whatsapp = normalizarWhatsApp((sucursal && sucursal.telefono) || negocio.whatsapp);
  const filas = [
    { emoji: "🏷️", etiqueta: "SERVICIO", valor: cita.servicio_nombre || "" },
    ...(profesional ? [{ emoji: "💆", etiqueta: "PROFESIONAL", valor: profesional }] : []),
    ...filaSucursal(sucursal, false),
    { emoji: "📅", etiqueta: "FECHA", valor: fechaLegible },
    { emoji: "🕘", etiqueta: "HORA", valor: horaLegible }
  ];
  const linkConfirmar = `${SITIO}/confirmar.html?t=${encodeURIComponent(cita.confirmacion_token)}`;
  const msgWa = encodeURIComponent(`Hola, necesito hacer un cambio en mi cita del ${fechaLegible} a las ${horaLegible} (${cita.servicio_nombre || ""}).`);
  const botones = [
    { emoji: "✓", texto: "Confirmar mi cita", url: linkConfirmar },
    ...(whatsapp ? [{ emoji: "💬", texto: "Necesito cambiarla", url: `https://wa.me/${whatsapp}?text=${msgWa}` }] : [])
  ];
  const nombre = String(cita.cliente_nombre || "").trim().split(/\s+/)[0];
  return {
    asunto: `Recordatorio: tu cita mañana a las ${horaLegible} — ${nombreNegocio}`,
    html: armarPlantillaCorreo({
      nombreNegocio, tagline, colorAcento, emojiHeader: "🔔",
      titulo: "Te esperamos mañana", saludo: `¡Hola${nombre ? ", " + nombre : ""}!`,
      subtitulo: "Te recordamos tu cita. Confírmanos con un toque que vienes para tenerte todo listo.",
      filas, botones,
      notaTitulo: "¿No puedes venir?",
      notaTexto: whatsapp ? "Escríbenos por WhatsApp y te ayudamos a cambiarla. Así el espacio le queda a otra clienta." : "Avísanos lo antes posible para darle el espacio a otra clienta.",
      direccion
    })
  };
}

// Aviso corto del mismo día: solo recuerda la hora; no pide confirmar nada
function armarAviso(cita, negocio, profesional, sucursal) {
  const nombreNegocio = negocio.nombre || "Tu negocio";
  const tagline = negocio.categoria ? negocio.categoria.toUpperCase() : "";
  const colorAcento = negocio.color_primario || "#a47c48";
  const { horaLegible } = formatearFechaHora(cita);
  const direccion = (sucursal && sucursal.direccion) || negocio.direccion || "";
  const whatsapp = normalizarWhatsApp((sucursal && sucursal.telefono) || negocio.whatsapp);
  const filas = [
    { emoji: "🏷️", etiqueta: "SERVICIO", valor: cita.servicio_nombre || "" },
    ...(profesional ? [{ emoji: "💆", etiqueta: "PROFESIONAL", valor: profesional }] : []),
    ...filaSucursal(sucursal, false),
    { emoji: "🕘", etiqueta: "HOY A LAS", valor: horaLegible }
  ];
  const msgWa = encodeURIComponent(`Hola, te escribo por mi cita de hoy a las ${horaLegible} (${cita.servicio_nombre || ""}).`);
  const botones = [
    ...(direccion ? [{ emoji: "📍", texto: "Cómo llegar", url: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(direccion + ", Panamá")}` }] : []),
    ...(whatsapp ? [{ emoji: "💬", texto: `Escribir a ${nombreNegocio}`, url: `https://wa.me/${whatsapp}?text=${msgWa}` }] : [])
  ];
  const nombre = String(cita.cliente_nombre || "").trim().split(/\s+/)[0];
  return {
    asunto: `Hoy a las ${horaLegible}: te esperamos — ${nombreNegocio}`,
    html: armarPlantillaCorreo({
      nombreNegocio, tagline, colorAcento, emojiHeader: "⏰",
      titulo: "¡Hoy es tu cita!", saludo: `¡Hola${nombre ? ", " + nombre : ""}!`,
      subtitulo: `Te esperamos hoy a las ${horaLegible}. Si se te complica llegar a tiempo, avísanos.`,
      filas, botones,
      notaTitulo: null, notaTexto: null,
      direccion
    })
  };
}

async function datosCita(cita) {
  const { data: negocio } = await sb.from("businesses").select("*").eq("id", cita.business_id).maybeSingle();
  let profesional = null;
  if (cita.employee_id) {
    const { data: emp } = await sb.from("employees").select("nombre").eq("id", cita.employee_id).maybeSingle();
    profesional = emp?.nombre || null;
  }
  const sucursal = await leerSucursalCita(cita);
  return { negocio, profesional, sucursal };
}

async function enviarPendientes() {
  const { data: citas, error } = await sb.rpc("citas_para_recordatorio");
  if (error) throw error;
  let enviados = 0;
  for (const cita of citas || []) {
    try {
      const { negocio, profesional, sucursal } = await datosCita(cita);
      if (!negocio) continue;
      // Se marca ANTES de enviar: si dos ejecuciones se cruzan, solo una envía
      let q = sb.from("appointments").update({ recordatorio_enviado_en: new Date().toISOString() })
        .is("recordatorio_enviado_en", null);
      q = cita.grupo_cita_id ? q.eq("grupo_cita_id", cita.grupo_cita_id) : q.eq("id", cita.id);
      const { data: marcadas, error: errM } = await q.select("id");
      if (errM || !marcadas || !marcadas.length) continue;
      const { asunto, html } = armarRecordatorio(cita, negocio, profesional, sucursal);
      const r = await enviarCorreo(cita.cliente_correo, negocio.nombre || "Tu negocio", asunto, html, `recordatorio|${cita.id}|${cita.fecha}-${cita.hora}`);
      if (r && r.ok) enviados++;
      else {
        // No salió: se desmarca para reintentar en la próxima vuelta
        let u = sb.from("appointments").update({ recordatorio_enviado_en: null });
        u = cita.grupo_cita_id ? u.eq("grupo_cita_id", cita.grupo_cita_id) : u.eq("id", cita.id);
        await u;
      }
    } catch (e) {
      console.error("Recordatorio falló para la cita", cita.id, e);
    }
  }
  return { revisadas: (citas || []).length, enviados };
}

async function enviarAvisos() {
  const { data: citas, error } = await sb.rpc("citas_para_aviso");
  if (error) throw error;
  let enviados = 0;
  for (const cita of citas || []) {
    try {
      const { negocio, profesional, sucursal } = await datosCita(cita);
      if (!negocio) continue;
      let q = sb.from("appointments").update({ aviso_enviado_en: new Date().toISOString() }).is("aviso_enviado_en", null);
      q = cita.grupo_cita_id ? q.eq("grupo_cita_id", cita.grupo_cita_id) : q.eq("id", cita.id);
      const { data: marcadas, error: errM } = await q.select("id");
      if (errM || !marcadas || !marcadas.length) continue;
      const { asunto, html } = armarAviso(cita, negocio, profesional, sucursal);
      const r = await enviarCorreo(cita.cliente_correo, negocio.nombre || "Tu negocio", asunto, html, `aviso|${cita.id}|${cita.fecha}-${cita.hora}`);
      if (r && r.ok) enviados++;
      else {
        let u = sb.from("appointments").update({ aviso_enviado_en: null });
        u = cita.grupo_cita_id ? u.eq("grupo_cita_id", cita.grupo_cita_id) : u.eq("id", cita.id);
        await u;
      }
    } catch (e) {
      console.error("Aviso falló para la cita", cita.id, e);
    }
  }
  return { revisadas: (citas || []).length, enviados };
}

async function confirmar(token) {
  if (!/^[0-9a-f-]{36}$/i.test(String(token || ""))) return { ok: false, error: "Enlace no válido." };
  const { data: cita } = await sb.from("appointments")
    .select("id, business_id, estado, fecha, hora, servicio_nombre, cliente_nombre, grupo_cita_id, asistencia_confirmada_en, completada_en, employee_id, location_id")
    .eq("confirmacion_token", token).maybeSingle();
  if (!cita) return { ok: false, error: "No encontramos esta cita. Puede que el enlace sea de una cita anterior." };
  const { negocio, profesional, sucursal } = await datosCita(cita);
  const { fechaLegible, horaLegible } = formatearFechaHora(cita);
  const info = {
    negocio: { nombre: negocio?.nombre || "", logo: negocio?.logo_url || "", color: negocio?.color_primario || "#a47c48", whatsapp: normalizarWhatsApp((sucursal && sucursal.telefono) || negocio?.whatsapp) },
    cita: { cliente: cita.cliente_nombre || "", servicio: cita.servicio_nombre || "", fecha: fechaLegible, hora: horaLegible, profesional: profesional || "", sucursal: sucursal ? sucursal.nombre : "" }
  };
  if (cita.estado === "cancelada") return { ok: false, estado: "cancelada", error: "Esta cita fue cancelada.", ...info };
  if (cita.completada_en) return { ok: true, estado: "completada", ...info };
  const fin = new Date(`${cita.fecha}T${String(cita.hora).slice(0, 5)}:00-05:00`).getTime() + 3 * 3600000;
  if (Date.now() > fin) return { ok: false, estado: "pasada", error: "Esta cita ya pasó.", ...info };
  if (cita.asistencia_confirmada_en) return { ok: true, estado: "ya_confirmada", ...info };
  let q = sb.from("appointments").update({ asistencia_confirmada_en: new Date().toISOString(), asistencia_confirmada_por: "cliente" })
    .is("asistencia_confirmada_en", null);
  q = cita.grupo_cita_id ? q.eq("grupo_cita_id", cita.grupo_cita_id) : q.eq("id", cita.id);
  const { error } = await q;
  if (error) { console.error(error); return { ok: false, error: "No pudimos confirmar tu cita. Inténtalo de nuevo." }; }
  return { ok: true, estado: "confirmada", ...info };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    let body = {};
    try { body = await req.json(); } catch (_) { body = {}; }
    if (body.accion === "confirmar") return json(await confirmar(body.token));
    if (body.accion === "vista" || body.accion === "vista_aviso") {
      if (!/^[0-9a-f-]{36}$/i.test(String(body.token || ""))) return json({ ok: false, error: "Token no válido" }, 400);
      const { data: cita } = await sb.from("appointments").select("*").eq("confirmacion_token", body.token).maybeSingle();
      if (!cita) return json({ ok: false, error: "No existe" }, 404);
      const { negocio, profesional, sucursal } = await datosCita(cita);
      const { asunto, html } = body.accion === "vista" ? armarRecordatorio(cita, negocio, profesional, sucursal) : armarAviso(cita, negocio, profesional, sucursal);
      return json({ ok: true, asunto, html });
    }
    const recordatorios = await enviarPendientes();
    const avisos = await enviarAvisos();
    return json({ ok: true, recordatorios, avisos });
  } catch (e) {
    console.error(e);
    return json({ ok: false, error: String(e?.message || e) }, 500);
  }
});
