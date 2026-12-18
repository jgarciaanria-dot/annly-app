// ANNLY — send-cierre-comprobante
// Deploy: Supabase Dashboard → Edge Functions → send-cierre-comprobante → Code → pega todo → Deploy
// Secreto requerido: RESEND_API_KEY (SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY los inyecta Supabase)
//
// Recibe: { tipo: 'cierre_profesional' | 'cierre_negocio', businessId, datos }
// - cierre_profesional: datos = { employeeId, periodo:{desde,hasta}, sucursal?, resumen:{comisionTotal,propinasTotal,propinasContado,adelantosTotal,netoPagado}, detalle:{citas,ventas,propinas,adelantos} }
//                       Las citas de cortesía traen { cortesia, cortesiaPct, cobrado }: el PDF las lista aparte.
// - estado_profesional: mismo formato que cierre_profesional + { enviar: boolean } — estado PARCIAL a la fecha:
//                       no congela nada, se puede pedir cuantas veces se quiera; si enviar=false solo devuelve el PDF
// - cierre_negocio:     datos = { periodo:{desde,hasta}, sucursal?, resumen:{ingresosTotal,comisionesTotal,cortesias?}, porProfesional:[{nombre,comisionTotal,propinasTotal,netoPagado}] }
//                       El correo muestra además la ganancia bruta = ingresos − comisiones y el detalle de cortesías.
// sucursal = { id, nombre, direccion, telefono, esPrincipal } o null (negocio con una sola sede)
// Devuelve: { ok: true, pdfBase64?: string } o { ok: false, error: string }

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { PDFDocument, StandardFonts, rgb, degrees } from 'https://esm.sh/pdf-lib@1.17.1';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

// Símbolo de moneda en PDF y correos (en Panamá "$" y "B/." valen lo mismo)
const MONEDA = '$';

const MESES = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}

function fmtFecha(iso: string): string {
  if (!iso) return '';
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}
function fmtMoney(n: number): string {
  return MONEDA + (Number(n) || 0).toFixed(2);
}
// "16 al 31 de enero de 2026" · "25 de enero al 7 de febrero de 2026" · "28 de diciembre de 2025 al 3 de enero de 2026"
function fmtRango(desde: string, hasta: string): string {
  if (!desde || !hasta) return '';
  const [y1, m1, d1] = desde.split('-').map(Number);
  const [y2, m2, d2] = hasta.split('-').map(Number);
  if (y1 === y2 && m1 === m2) return `${d1} al ${d2} de ${MESES[m2 - 1]} de ${y2}`;
  if (y1 === y2) return `${d1} de ${MESES[m1 - 1]} al ${d2} de ${MESES[m2 - 1]} de ${y2}`;
  return `${d1} de ${MESES[m1 - 1]} de ${y1} al ${d2} de ${MESES[m2 - 1]} de ${y2}`;
}
// "30/09/2026 17:12" en hora de Panamá (armado a mano: es-PA pone el mes primero)
function ahoraPanama(): string {
  const partes = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Panama', day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(new Date()).map(p => [p.type, p.value]));
  return `${partes.day}/${partes.month}/${partes.year} ${partes.hour}:${partes.minute}`;
}
// La fuente estándar del PDF (WinAnsi) no dibuja emojis ni símbolos raros: se quitan
function sanitizarPdf(t: any): string {
  if (t === null || t === undefined) return '';
  return String(t).replace(/[^\x20-\x7E\xA0-\xFF]/g, '').replace(/\s+/g, ' ').trim();
}
function escHtml(t: any): string {
  return String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function hexARgb(hex: string, respaldo = rgb(0.486, 0.227, 0.929)) {
  const h = String(hex || '').replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(h)) return respaldo;
  return rgb(parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255);
}
// Texto de la sede para títulos y asuntos ('' si el negocio tiene una sola sede)
function textoSede(sucursal: any): string {
  return sucursal && sucursal.nombre ? String(sucursal.nombre) : '';
}
// "Cortesía 100%" / "Cortesía 50%"
function textoCortesia(pct: any): string {
  const p = Number(pct) || 100;
  return p >= 100 ? 'Cortesía 100%' : `Cortesía ${p}%`;
}

// Logo del negocio (PNG o JPG; URL o data:). Si no se puede, el comprobante sale sin logo.
async function cargarLogo(doc: any, logoUrl: string) {
  if (!logoUrl) return null;
  try {
    let bytes: Uint8Array;
    if (logoUrl.startsWith('data:')) {
      const b64 = logoUrl.split(',')[1] || '';
      bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    } else {
      const r = await fetch(logoUrl);
      if (!r.ok) return null;
      bytes = new Uint8Array(await r.arrayBuffer());
    }
    const esPng = bytes[0] === 0x89 && bytes[1] === 0x50;
    const esJpg = bytes[0] === 0xFF && bytes[1] === 0xD8;
    if (esPng) return await doc.embedPng(bytes);
    if (esJpg) return await doc.embedJpg(bytes);
    return null; // webp/svg no los soporta pdf-lib
  } catch (e) {
    console.error('No se pudo cargar el logo:', e);
    return null;
  }
}

// ---------- PDF del comprobante por profesional ----------
// opts.parcial = estado a la fecha (no es comprobante de pago)
async function generarPdfCierre(negocio: any, profesionalNombre: string, periodo: any, sucursal: any, resumen: any, detalle: any, opts: { parcial?: boolean } = {}): Promise<Uint8Array> {
  const parcial = !!opts.parcial;
  const doc = await PDFDocument.create();
  const fReg = await doc.embedFont(StandardFonts.Helvetica);
  const fBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const logo = await cargarLogo(doc, negocio.logo_url);

  const MARGIN = 50;
  const PAGE_W = 595.28, PAGE_H = 841.89; // A4
  const ANCHO = PAGE_W - MARGIN * 2;
  let page = doc.addPage([PAGE_W, PAGE_H]);
  let y = PAGE_H - MARGIN;

  const cTexto = rgb(0.2, 0.2, 0.22);
  const cSoft = rgb(0.45, 0.45, 0.48);
  const cLinea = rgb(0.86, 0.86, 0.88);
  const cAccent = hexARgb(negocio.color_primario);
  const cAviso = rgb(0.72, 0.42, 0.05);

  const nuevaPagina = () => { page = doc.addPage([PAGE_W, PAGE_H]); y = PAGE_H - MARGIN; };
  const espacio = (h: number) => { if (y - h < MARGIN + 20) { nuevaPagina(); return true; } return false; };

  const ancho = (t: string, size: number, font = fReg) => font.widthOfTextAtSize(t, size);
  // Corta el texto con "..." para que quepa en la columna
  const ajustar = (t: string, max: number, size: number, font = fReg) => {
    let s = sanitizarPdf(t);
    if (ancho(s, size, font) <= max) return s;
    while (s.length > 1 && ancho(s + '...', size, font) > max) s = s.slice(0, -1);
    return s + '...';
  };
  const centrado = (t: string, size: number, font = fReg, color = cTexto) => {
    const s = sanitizarPdf(t);
    page.drawText(s, { x: (PAGE_W - ancho(s, size, font)) / 2, y, size, font, color });
  };
  const hr = (grosor = 0.6, color = cLinea) => {
    page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_W - MARGIN, y }, thickness: grosor, color });
  };

  // ---- Encabezado centrado ----
  if (logo) {
    const alto = 62;
    const esc = alto / logo.height;
    const w = logo.width * esc;
    page.drawImage(logo, { x: (PAGE_W - w) / 2, y: y - alto, width: w, height: alto });
    y -= alto + 26;
  }
  centrado(negocio.nombre || 'Annly', 22, fBold);
  y -= 20;
  centrado(`${parcial ? 'Estado de ingresos' : 'Comprobante de Pago'} - ${profesionalNombre}`, 11.5, fBold, cSoft);
  y -= 22;
  {
    const et = parcial ? 'Periodo a la fecha: ' : 'Periodo: ';
    const val = fmtRango(periodo.desde, periodo.hasta);
    const total = ancho(et, 11, fBold) + ancho(val, 11);
    const x0 = (PAGE_W - total) / 2;
    page.drawText(et, { x: x0, y, size: 11, font: fBold, color: cTexto });
    page.drawText(sanitizarPdf(val), { x: x0 + ancho(et, 11, fBold), y, size: 11, font: fReg, color: cTexto });
    y -= 16;
  }
  if (textoSede(sucursal)) {
    const sede = 'Sede: ' + textoSede(sucursal) + (sucursal.direccion ? ' · ' + sucursal.direccion : '');
    centrado(ajustar(sede, ANCHO, 10), 10, fReg, cAccent);
    y -= 16;
  }
  if (parcial) {
    y -= 6;
    const aviso = 'ESTADO PARCIAL A LA FECHA - NO ES UN COMPROBANTE DE PAGO';
    const w = ancho(aviso, 9.5, fBold) + 28;
    page.drawRectangle({ x: (PAGE_W - w) / 2, y: y - 7, width: w, height: 22, color: rgb(1, 0.96, 0.88), borderColor: cAviso, borderWidth: 0.8 });
    centrado(aviso, 9.5, fBold, cAviso);
    y -= 26;
  }
  y -= 12;

  // ---- Tabla genérica ----
  type Col = { t: string; w: number; der?: boolean };
  const dibujarEncabezado = (cols: Col[]) => {
    let x = MARGIN;
    for (const c of cols) {
      const tx = c.der ? x + c.w - 8 - ancho(c.t, 9.5, fBold) : x + 8;
      page.drawText(c.t, { x: tx, y, size: 9.5, font: fBold, color: cTexto });
      x += c.w;
    }
    y -= 7; hr(0.8, rgb(0.78, 0.78, 0.8)); y -= 14;
  };
  // opts.total: fila de total; su etiqueta (1ª columna) usa el ancho de las columnas vacías que le siguen
  const dibujarFila = (cols: Col[], valores: string[], opts: { bold?: boolean; color?: any } = {}) => {
    if (espacio(22)) dibujarEncabezado(cols);
    const font = opts.bold ? fBold : fReg;
    let x = MARGIN;
    cols.forEach((c, i) => {
      let w = c.w;
      if (i === 0) { for (let k = 1; k < cols.length && !valores[k]; k++) w += cols[k].w; }
      const s = ajustar(valores[i] || '', w - 16, 9.5, font);
      const tx = c.der ? x + c.w - 8 - ancho(s, 9.5, font) : x + 8;
      page.drawText(s, { x: tx, y, size: 9.5, font, color: opts.color || cTexto });
      x += c.w;
    });
    y -= 7; hr(); y -= 14;
  };
  const tituloSeccion = (t: string) => {
    espacio(60);
    y -= 8;
    page.drawText(sanitizarPdf(t), { x: MARGIN, y, size: 14, font: fBold, color: cTexto });
    y -= 22;
  };

  // ---- Servicios y ventas ----
  const filasServ = [
    ...(detalle.citas || []).map((c: any) => ({ ...c, servicio: c.servicio || 'Servicio' })),
    ...(detalle.ventas || []).map((v: any) => ({ ...v, servicio: 'Venta: ' + (v.servicio || 'Producto') }))
  ].sort((a: any, b: any) => String(a.fecha).localeCompare(String(b.fecha)));

  const colsServ: Col[] = [
    { t: 'Fecha', w: 70 }, { t: 'Cliente', w: 112 }, { t: 'Servicio', w: 158 },
    { t: 'Precio', w: 75, der: true }, { t: 'Comisión', w: ANCHO - 415, der: true }
  ];
  if (filasServ.length) {
    dibujarEncabezado(colsServ);
    for (const f of filasServ) {
      dibujarFila(colsServ, [fmtFecha(f.fecha), f.cliente || '-', f.servicio, fmtMoney(f.precio), fmtMoney(f.comisionMonto)]);
    }
    dibujarFila(colsServ, ['Subtotal comisiones', '', '', '', fmtMoney(resumen.comisionTotal)], { bold: true });
  } else {
    page.drawText('Sin servicios con comisión en este periodo.', { x: MARGIN, y, size: 10, font: fReg, color: cSoft });
    y -= 20;
  }

  // ---- Cortesías (ya incluidas arriba): qué se le ofreció a la clienta y sobre qué se pagó la comisión ----
  const cortesias = (detalle.citas || []).filter((c: any) => c.cortesia)
    .sort((a: any, b: any) => String(a.fecha).localeCompare(String(b.fecha)));
  if (cortesias.length) {
    tituloSeccion('Cortesías incluidas');
    const colsCort: Col[] = [
      { t: 'Fecha', w: 62 }, { t: 'Cliente', w: 96 }, { t: 'Cortesía', w: 92 },
      { t: 'Precio real', w: 76, der: true }, { t: 'Pagó cliente', w: 80, der: true }, { t: 'Comisión', w: ANCHO - 406, der: true }
    ];
    dibujarEncabezado(colsCort);
    for (const c of cortesias) {
      dibujarFila(colsCort, [fmtFecha(c.fecha), c.cliente || '-', textoCortesia(c.cortesiaPct), fmtMoney(c.precio), fmtMoney(c.cobrado), fmtMoney(c.comisionMonto)]);
    }
    espacio(16);
    page.drawText('La comisión se calcula sobre el precio real del servicio, aunque sea cortesía.', { x: MARGIN, y, size: 8.5, font: fReg, color: cSoft });
    y -= 18;
  }

  // ---- Propinas ----
  const propCorte = (detalle.propinas || []).filter((p: any) => p.estado === 'programada_cierre' || p.estado === 'pagada_cierre');
  const propContado = (detalle.propinas || []).filter((p: any) => p.estado === 'pagada_contado');
  const colsProp: Col[] = [
    { t: 'Fecha', w: 70 }, { t: 'Cliente', w: 150 }, { t: 'Servicio', w: 175 }, { t: 'Monto', w: ANCHO - 395, der: true }
  ];
  if (propCorte.length) {
    tituloSeccion(parcial ? 'Propinas para el corte' : 'Propinas incluidas en este pago');
    dibujarEncabezado(colsProp);
    for (const p of propCorte) dibujarFila(colsProp, [fmtFecha(p.fecha), p.cliente || '-', p.servicio || '-', fmtMoney(p.monto)]);
    dibujarFila(colsProp, ['Total propinas', '', '', fmtMoney(resumen.propinasTotal)], { bold: true });
  }
  if (propContado.length) {
    tituloSeccion('Propinas ya entregadas al contado');
    dibujarEncabezado(colsProp);
    for (const p of propContado) dibujarFila(colsProp, [fmtFecha(p.fecha), p.cliente || '-', p.servicio || '-', fmtMoney(p.monto)], { color: cSoft });
    espacio(16);
    page.drawText(parcial ? 'Informativo: ya se entregaron y no se suman al acumulado.' : 'Informativo: ya se entregaron y no se suman a este pago.', { x: MARGIN, y, size: 8.5, font: fReg, color: cSoft });
    y -= 18;
  }

  const propPend = (detalle.propinas || []).filter((p: any) => p.estado === 'pendiente');
  if (parcial && propPend.length) {
    tituloSeccion('Propinas por decidir');
    dibujarEncabezado(colsProp);
    for (const p of propPend) dibujarFila(colsProp, [fmtFecha(p.fecha), p.cliente || '-', p.servicio || '-', fmtMoney(p.monto)], { color: cSoft });
    espacio(16);
    page.drawText('Aún no se decide si se pagan al contado o en el corte; no se suman al acumulado.', { x: MARGIN, y, size: 8.5, font: fReg, color: cSoft });
    y -= 18;
  }

  // ---- Adelantos ----
  if ((detalle.adelantos || []).length) {
    tituloSeccion('Adelantos');
    const colsAd: Col[] = [{ t: 'Fecha', w: 110 }, { t: 'Motivo', w: 270 }, { t: 'Monto', w: ANCHO - 380, der: true }];
    dibujarEncabezado(colsAd);
    for (const a of detalle.adelantos) dibujarFila(colsAd, [fmtFecha(a.fecha), a.nota || 'Sin motivo', '-' + fmtMoney(a.monto)]);
    dibujarFila(colsAd, ['Total adelantos', '', '-' + fmtMoney(resumen.adelantosTotal)], { bold: true });
  }

  // ---- Resumen y total ----
  espacio(130);
  y -= 16;
  const xDer = PAGE_W - MARGIN;
  const filaResumen = (et: string, val: string, color = cSoft) => {
    page.drawText(et, { x: xDer - 230, y, size: 10, font: fReg, color });
    page.drawText(val, { x: xDer - ancho(val, 10), y, size: 10, font: fReg, color });
    y -= 15;
  };
  filaResumen('Comisiones', fmtMoney(resumen.comisionTotal));
  if (Number(resumen.propinasTotal) > 0) filaResumen(parcial ? 'Propinas para el corte' : 'Propinas de este pago', '+' + fmtMoney(resumen.propinasTotal));
  if (Number(resumen.adelantosTotal) > 0) filaResumen('Adelantos', '-' + fmtMoney(resumen.adelantosTotal));
  y -= 4;
  page.drawLine({ start: { x: xDer - 230, y: y + 8 }, end: { x: xDer, y: y + 8 }, thickness: 0.8, color: cLinea });
  y -= 10;
  const et = parcial ? 'Acumulado a la fecha:' : 'Total a recibir:';
  page.drawText(et, { x: xDer - ancho(et, 12, fBold), y, size: 12, font: fBold, color: cTexto });
  y -= 26;
  const total = fmtMoney(resumen.netoPagado);
  page.drawText(total, { x: xDer - ancho(total, 24, fBold), y, size: 24, font: fBold, color: cAccent });
  y -= 36;
  if (parcial) {
    const n1 = 'Montos preliminares: pueden cambiar hasta el cierre del periodo';
    const n2 = '(citas por completar, propinas por decidir o adelantos nuevos).';
    page.drawText(n1, { x: xDer - ancho(n1, 8.5), y, size: 8.5, font: fReg, color: cAviso }); y -= 12;
    page.drawText(n2, { x: xDer - ancho(n2, 8.5), y, size: 8.5, font: fReg, color: cAviso }); y -= 20;
  }

  const gen = 'Generado automáticamente el ' + ahoraPanama();
  page.drawText(sanitizarPdf(gen), { x: xDer - ancho(sanitizarPdf(gen), 8.5), y, size: 8.5, font: fReg, color: cSoft });

  // Marca de agua en el estado parcial
  const paginas = doc.getPages();
  if (parcial) {
    for (const pg of paginas) {
      const t = 'ESTADO PARCIAL';
      pg.drawText(t, { x: 120, y: 260, size: 64, font: fBold, color: cAviso, opacity: 0.07, rotate: degrees(35) });
    }
  }
  // Número de página al pie (solo si hay más de una)
  if (paginas.length > 1) {
    paginas.forEach((p: any, i: number) => {
      const t = `Página ${i + 1} de ${paginas.length}`;
      p.drawText(sanitizarPdf(t), { x: (PAGE_W - ancho(sanitizarPdf(t), 8)) / 2, y: 28, size: 8, font: fReg, color: cSoft });
    });
  }

  return await doc.save();
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}

// Nombre de archivo sin acentos ni espacios: Comprobante_Juan_Camilo_Duque_Costa_del_Este_2026-01-16_2026-01-31.pdf
function nombreArchivo(profesional: string, sucursal: any, periodo: any) {
  const limpio = (t: string) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const partes = ['Comprobante', limpio(profesional), textoSede(sucursal) ? limpio(textoSede(sucursal)) : '', periodo.desde, periodo.hasta].filter(Boolean);
  return partes.join('_') + '.pdf';
}

// ---------- Envío por Resend ----------
async function enviarResend({ apiKey, from, to, replyTo, subject, html, attachment }: any) {
  const body: any = { from, to: [to], subject, html };
  if (replyTo) body.reply_to = replyTo;
  if (attachment) body.attachments = [attachment];
  const resp = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!resp.ok) throw new Error('Resend respondió ' + resp.status + ': ' + await resp.text());
}

function bloqueSedeHtml(sucursal: any) {
  if (!textoSede(sucursal)) return '';
  return `<p style="margin:0 0 14px;font-size:13px;color:#5B21B6;background:#F3EEFC;border-radius:8px;padding:8px 12px;display:inline-block;">
    📍 Sede: <strong>${escHtml(sucursal.nombre)}</strong>${sucursal.direccion ? ' · ' + escHtml(sucursal.direccion) : ''}
  </p>`;
}

// ---------- Correo: cierre por profesional ----------
function htmlCierreProfesional(negocio: any, profesionalNombre: string, periodo: any, sucursal: any, resumen: any) {
  const color = negocio.color_primario || '#7C3AED';
  return `
  <div style="font-family:Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#242220;">
    ${negocio.logo_url && !String(negocio.logo_url).startsWith('data:') ? `<img src="${escHtml(negocio.logo_url)}" alt="${escHtml(negocio.nombre)}" style="height:48px;margin-bottom:18px;"/>` : ''}
    <h2 style="color:${color};margin:0 0 6px;">¡Gracias por tu trabajo, ${escHtml(profesionalNombre)}!</h2>
    <p style="font-size:14px;line-height:1.6;color:#4a453e;">
      Adjunto va tu comprobante de pago del <strong>${escHtml(fmtRango(periodo.desde, periodo.hasta))}</strong>,
      con el detalle de tus comisiones${Number(resumen.propinasTotal) > 0 ? ', propinas' : ''} y adelantos.
    </p>
    ${bloqueSedeHtml(sucursal)}
    <div style="background:#F7F5FB;border-radius:12px;padding:16px 20px;margin:4px 0 18px;">
      <p style="margin:4px 0;font-size:13.5px;">Comisiones: <strong>${fmtMoney(resumen.comisionTotal)}</strong></p>
      ${Number(resumen.propinasTotal) > 0 ? `<p style="margin:4px 0;font-size:13.5px;">Propinas de este pago: <strong>+${fmtMoney(resumen.propinasTotal)}</strong></p>` : ''}
      ${Number(resumen.adelantosTotal) > 0 ? `<p style="margin:4px 0;font-size:13.5px;">Adelantos: <strong>−${fmtMoney(resumen.adelantosTotal)}</strong></p>` : ''}
      <p style="margin:10px 0 0;font-size:16px;font-weight:700;border-top:1px solid #E4DCF0;padding-top:10px;">Total a recibir: ${fmtMoney(resumen.netoPagado)}</p>
      ${Number(resumen.propinasContado) > 0 ? `<p style="margin:8px 0 0;font-size:12px;color:#8A8378;">Además, ya recibiste ${fmtMoney(resumen.propinasContado)} en propinas entregadas al contado.</p>` : ''}
    </div>
    <p style="font-size:13.5px;line-height:1.6;color:#4a453e;">
      Gracias por tu dedicación y por el cuidado que le pones a cada cliente. ¡Vamos por un excelente próximo periodo!
    </p>
    <p style="font-size:12px;color:#8A8378;margin-top:24px;">${escHtml(negocio.nombre)}${textoSede(sucursal) ? ' · ' + escHtml(sucursal.nombre) : ''}</p>
  </div>`;
}

// ---------- Correo: estado a la fecha ----------
function htmlEstadoProfesional(negocio: any, profesionalNombre: string, periodo: any, sucursal: any, resumen: any) {
  const color = negocio.color_primario || '#7C3AED';
  return `
  <div style="font-family:Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#242220;">
    ${negocio.logo_url && !String(negocio.logo_url).startsWith('data:') ? `<img src="${escHtml(negocio.logo_url)}" alt="${escHtml(negocio.nombre)}" style="height:48px;margin-bottom:18px;"/>` : ''}
    <h2 style="color:${color};margin:0 0 6px;">Tu estado de ingresos a la fecha</h2>
    <p style="font-size:14px;line-height:1.6;color:#4a453e;">
      Hola, ${escHtml(profesionalNombre)}. Adjunto va el detalle de lo que llevas en el periodo, del <strong>${escHtml(fmtRango(periodo.desde, periodo.hasta))}</strong>.
    </p>
    ${bloqueSedeHtml(sucursal)}
    <div style="background:#F7F5FB;border-radius:12px;padding:16px 20px;margin:4px 0 14px;">
      <p style="margin:4px 0;font-size:13.5px;">Comisiones: <strong>${fmtMoney(resumen.comisionTotal)}</strong></p>
      ${Number(resumen.propinasTotal) > 0 ? `<p style="margin:4px 0;font-size:13.5px;">Propinas para el corte: <strong>+${fmtMoney(resumen.propinasTotal)}</strong></p>` : ''}
      ${Number(resumen.adelantosTotal) > 0 ? `<p style="margin:4px 0;font-size:13.5px;">Adelantos: <strong>−${fmtMoney(resumen.adelantosTotal)}</strong></p>` : ''}
      <p style="margin:10px 0 0;font-size:16px;font-weight:700;border-top:1px solid #E4DCF0;padding-top:10px;">Acumulado a la fecha: ${fmtMoney(resumen.netoPagado)}</p>
    </div>
    <p style="font-size:12.5px;line-height:1.6;color:#B86B0D;background:#FFF6E0;border-radius:8px;padding:10px 12px;">
      Este estado es informativo y <strong>no es un comprobante de pago</strong>. Los montos pueden cambiar hasta el cierre del periodo.
    </p>
    <p style="font-size:12px;color:#8A8378;margin-top:24px;">${escHtml(negocio.nombre)}${textoSede(sucursal) ? ' · ' + escHtml(sucursal.nombre) : ''}</p>
  </div>`;
}

// ---------- Correo: cierre general (por sede si aplica) ----------
// Ganancia bruta = ingresos − comisiones pagadas al equipo (sin restar gastos del local).
// Cortesías: cuántas hubo, lo que el negocio dejó de cobrar y el detalle por cita.
function htmlCortesiasNegocio(cort: any) {
  if (!cort || !(Number(cort.cantidad) > 0)) return '';
  const det = Array.isArray(cort.detalle) ? cort.detalle : [];
  const th = 'font-size:11px;color:#8A8378;padding-bottom:6px;';
  const td = 'padding:7px 0;font-size:12.5px;vertical-align:top;';
  const filas = det.map((c: any) => `
      <tr style="border-bottom:1px solid #F0ECF6;">
        <td style="${td}">${escHtml(fmtFecha(c.fecha))}</td>
        <td style="${td}">${escHtml(c.cliente)}<br><span style="color:#8A8378;font-size:11.5px;">${escHtml(c.servicio)}${c.profesional ? ' · ' + escHtml(c.profesional) : ''}</span></td>
        <td style="${td}text-align:center;"><span style="background:#FFF2E0;color:#B5650D;border-radius:999px;padding:2px 8px;font-size:11px;font-weight:700;white-space:nowrap;">${escHtml(textoCortesia(c.pct))}</span></td>
        <td style="${td}text-align:right;">${fmtMoney(c.precio)}</td>
        <td style="${td}text-align:right;">${fmtMoney(c.cobrado)}</td>
        <td style="${td}text-align:right;font-weight:700;">${fmtMoney(Math.max(0, Number(c.precio) - Number(c.cobrado)))}</td>
      </tr>`).join('');
  return `
    <div style="margin:18px 0 6px;padding:14px 16px;border:1px solid #F3D9B1;background:#FFFAF3;border-radius:12px;">
      <p style="margin:0 0 4px;font-size:14px;font-weight:700;">🎁 Cortesías: ${Number(cort.cantidad)} ${Number(cort.cantidad) === 1 ? 'cita' : 'citas'} · el negocio dejó de cobrar ${fmtMoney(cort.descuento)}</p>
      <p style="margin:0 0 10px;font-size:11.5px;color:#8A8378;">La comisión de cada cortesía se pagó sobre el precio real y ya está incluida en las comisiones del equipo.</p>
      ${det.length ? `<table style="width:100%;border-collapse:collapse;">
        <thead><tr style="border-bottom:1px solid #F3D9B1;">
          <th style="text-align:left;${th}">Fecha</th><th style="text-align:left;${th}">Cliente / servicio</th><th style="text-align:center;${th}">Cortesía</th>
          <th style="text-align:right;${th}">Precio real</th><th style="text-align:right;${th}">Pagó</th><th style="text-align:right;${th}">Dejó de cobrar</th>
        </tr></thead>
        <tbody>${filas}</tbody>
      </table>` : ''}
    </div>`;
}

function htmlCierreNegocio(negocio: any, periodo: any, sucursal: any, resumen: any, porProfesional: any[]) {
  const color = negocio.color_primario || '#7C3AED';
  const ingresos = Number(resumen.ingresosTotal) || 0;
  const comisiones = Number(resumen.comisionesTotal) || 0;
  const ganancia = Math.round((ingresos - comisiones) * 100) / 100;
  const margen = ingresos > 0 ? Math.round((ganancia / ingresos) * 100) : 0;
  const colorGanancia = ganancia >= 0 ? '#15803D' : '#E11D2E';
  const filas = porProfesional.map(p => `
    <tr style="border-bottom:1px solid #F0ECF6;">
      <td style="padding:7px 0;font-size:13px;">${escHtml(p.nombre)}</td>
      <td style="padding:7px 0;font-size:13px;text-align:right;">${fmtMoney(p.comisionTotal)}</td>
      <td style="padding:7px 0;font-size:13px;text-align:right;">${fmtMoney(p.propinasTotal)}</td>
      <td style="padding:7px 0;font-size:13px;text-align:right;font-weight:700;">${fmtMoney(p.netoPagado)}</td>
    </tr>`).join('');
  const titulo = textoSede(sucursal) ? `Cierre de periodo — ${escHtml(negocio.nombre)} · ${escHtml(sucursal.nombre)}` : `Cierre de periodo — ${escHtml(negocio.nombre)}`;
  return `
  <div style="font-family:Helvetica,Arial,sans-serif;max-width:600px;margin:0 auto;color:#242220;">
    ${negocio.logo_url && !String(negocio.logo_url).startsWith('data:') ? `<img src="${escHtml(negocio.logo_url)}" alt="${escHtml(negocio.nombre)}" style="height:48px;margin-bottom:18px;"/>` : ''}
    <h2 style="color:${color};margin:0 0 6px;">${titulo}</h2>
    <p style="font-size:14px;line-height:1.6;color:#4a453e;">
      Resumen del <strong>${escHtml(fmtRango(periodo.desde, periodo.hasta))}</strong>, con todo el equipo${textoSede(sucursal) ? ' de esta sede' : ''} ya cerrado.
    </p>
    ${bloqueSedeHtml(sucursal)}
    <div style="background:#F7F5FB;border-radius:12px;padding:16px 20px;margin:4px 0 18px;">
      <p style="margin:4px 0;font-size:13.5px;">Ingresos${textoSede(sucursal) ? ' de la sede' : ' del negocio'}: <strong>${fmtMoney(ingresos)}</strong></p>
      <p style="margin:4px 0;font-size:13.5px;">Comisiones pagadas al equipo: <strong>−${fmtMoney(comisiones)}</strong></p>
      <p style="margin:10px 0 0;font-size:16px;font-weight:700;border-top:1px solid #E4DCF0;padding-top:10px;">Ganancia bruta: <span style="color:${colorGanancia};">${fmtMoney(ganancia)}</span>${ingresos > 0 ? ` <span style="font-size:12.5px;font-weight:400;color:#8A8378;">(${margen}% de los ingresos)</span>` : ''}</p>
      <p style="margin:6px 0 0;font-size:11.5px;color:#8A8378;">Ingresos menos comisiones del equipo. No incluye otros gastos del local.</p>
    </div>
    <table style="width:100%;border-collapse:collapse;margin-top:10px;">
      <thead><tr style="border-bottom:1px solid #E4DCF0;">
        <th style="text-align:left;font-size:11px;color:#8A8378;padding-bottom:6px;">Profesional</th>
        <th style="text-align:right;font-size:11px;color:#8A8378;padding-bottom:6px;">Comisión</th>
        <th style="text-align:right;font-size:11px;color:#8A8378;padding-bottom:6px;">Propinas</th>
        <th style="text-align:right;font-size:11px;color:#8A8378;padding-bottom:6px;">Total pagado</th>
      </tr></thead>
      <tbody>${filas}</tbody>
    </table>
    ${htmlCortesiasNegocio(resumen.cortesias)}
    <p style="font-size:12px;color:#8A8378;margin-top:24px;">${escHtml(negocio.nombre)} — cierre generado desde el panel de administración.</p>
  </div>`;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    const { tipo, businessId, datos } = await req.json();
    if (!tipo || !businessId || !datos) return json({ ok: false, error: 'Faltan parámetros (tipo, businessId, datos).' }, 400);

    const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY');
    if (!RESEND_API_KEY) return json({ ok: false, error: 'Falta el secreto RESEND_API_KEY en este proyecto de Supabase.' }, 500);

    const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

    const { data: negocio, error: errNeg } = await supabase.from('businesses')
      .select('nombre, logo_url, color_primario, owner_user_id').eq('id', businessId).single();
    if (errNeg || !negocio) return json({ ok: false, error: 'No se encontró el negocio.' }, 404);

    const FROM = `${sanitizarPdf(negocio.nombre) || 'Annly'} <notificaciones@annly.app>`;
    const sucursal = datos.sucursal || null;
    const sedeAsunto = textoSede(sucursal) ? ` · ${textoSede(sucursal)}` : '';
    const rangoAsunto = fmtRango(datos.periodo.desde, datos.periodo.hasta);

    let correoDueno: string | undefined;
    if (negocio.owner_user_id) {
      const { data: ownerData } = await supabase.auth.admin.getUserById(negocio.owner_user_id);
      correoDueno = ownerData?.user?.email;
    }

    if (tipo === 'cierre_profesional') {
      const { data: emp, error: errEmp } = await supabase.from('employees')
        .select('nombre, correo').eq('id', datos.employeeId).single();
      if (errEmp || !emp || !emp.correo) return json({ ok: false, error: 'El profesional no tiene correo registrado.' }, 400);

      const pdfBytes = await generarPdfCierre(negocio, emp.nombre, datos.periodo, sucursal, datos.resumen, datos.detalle);
      const pdfBase64 = uint8ToBase64(pdfBytes);

      await enviarResend({
        apiKey: RESEND_API_KEY, from: FROM, to: emp.correo, replyTo: correoDueno,
        subject: `Comprobante de pago${sedeAsunto} — ${rangoAsunto}`,
        html: htmlCierreProfesional(negocio, emp.nombre, datos.periodo, sucursal, datos.resumen),
        attachment: { filename: nombreArchivo(emp.nombre, sucursal, datos.periodo), content: pdfBase64 },
      });

      return json({ ok: true, pdfBase64 });
    }

    if (tipo === 'estado_profesional') {
      const { data: emp, error: errEmp } = await supabase.from('employees')
        .select('nombre, correo').eq('id', datos.employeeId).single();
      if (errEmp || !emp) return json({ ok: false, error: 'No se encontró el profesional.' }, 404);
      if (datos.enviar && !emp.correo) return json({ ok: false, error: 'El profesional no tiene correo registrado.' }, 400);

      const pdfBytes = await generarPdfCierre(negocio, emp.nombre, datos.periodo, sucursal, datos.resumen, datos.detalle, { parcial: true });
      const pdfBase64 = uint8ToBase64(pdfBytes);
      const archivo = nombreArchivo(emp.nombre, sucursal, datos.periodo).replace(/^Comprobante_/, 'Estado_');

      if (datos.enviar) {
        await enviarResend({
          apiKey: RESEND_API_KEY, from: FROM, to: emp.correo, replyTo: correoDueno,
          subject: `Tu estado de ingresos${sedeAsunto} — al ${fmtFecha(datos.periodo.hasta)}`,
          html: htmlEstadoProfesional(negocio, emp.nombre, datos.periodo, sucursal, datos.resumen),
          attachment: { filename: archivo, content: pdfBase64 },
        });
      }
      return json({ ok: true, pdfBase64, archivo, enviadoA: datos.enviar ? emp.correo : null });
    }

    if (tipo === 'cierre_negocio') {
      if (!correoDueno) return json({ ok: false, error: 'No se pudo obtener el correo del dueño.' }, 400);

      await enviarResend({
        apiKey: RESEND_API_KEY, from: 'Annly <notificaciones@annly.app>', to: correoDueno,
        subject: `Cierre de periodo${sedeAsunto} — ${rangoAsunto}`,
        html: htmlCierreNegocio(negocio, datos.periodo, sucursal, datos.resumen, datos.porProfesional || []),
      });

      return json({ ok: true });
    }

    return json({ ok: false, error: 'Tipo desconocido: ' + tipo }, 400);
  } catch (e) {
    console.error(e);
    return json({ ok: false, error: String((e as any)?.message || e) }, 500);
  }
});
