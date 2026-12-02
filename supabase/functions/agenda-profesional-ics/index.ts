// =========================================================
// Edge Function: agenda-profesional-ics
// Calendario por suscripción (.ics) de UN profesional, para verlo en Google Calendar, iPhone, Outlook, etc.
// Se usa con el mismo código/token del enlace de agenda (tabla agenda_profesional_enlaces):
//   GET  .../functions/v1/agenda-profesional-ics?c=fernanda-f0b4a8f29fc8     (enlace corto)
//   GET  .../functions/v1/agenda-profesional-ics?t=<token de 48 caracteres>   (enlace largo)
// Devuelve las citas próximas de ESE profesional (sin las canceladas): cliente, servicio, WhatsApp y estado.
// No devuelve precios, finanzas ni citas de otros profesionales.
// "Verify JWT" APAGADO (Google Calendar no tiene sesión; el código del enlace hace de llave).
// Deploy: supabase functions deploy agenda-profesional-ics --no-verify-jwt
// =========================================================
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const DIAS_ATRAS = 30;
const DIAS_ADELANTE = 120;
const OCULTAS = ["cancelada", "cancelado", "rechazado"];
const POR_CONFIRMAR = ["por_confirmar", "pendiente"];
const OFFSET_PANAMA_H = 5; // Panamá es UTC-5 todo el año (sin horario de verano)

// Fecha de hoy en Panamá (YYYY-MM-DD) desplazada n días
const fechaPanama = (suma = 0) => {
  const d = new Date(Date.now() + suma * 86400000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Panama", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
};

// Texto ICS: escapa \ ; , y saltos de línea
export const esc = (t: unknown) =>
  String(t ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

// Las líneas ICS no deben pasar de 75 bytes: se parten y se continúan con un espacio
export const doblar = (linea: string) => {
  const enc = new TextEncoder(), dec = new TextDecoder();
  const bytes = enc.encode(linea);
  if (bytes.length <= 75) return linea;
  const partes: string[] = [];
  let i = 0, limite = 75;
  while (i < bytes.length) {
    let fin = Math.min(i + limite, bytes.length);
    while (fin < bytes.length && (bytes[fin] & 0xc0) === 0x80) fin--;   // no cortar a mitad de un carácter
    partes.push(dec.decode(bytes.slice(i, fin)));
    i = fin; limite = 74;
  }
  return partes.join("\r\n ");
};

// "2026-12-02" + "09:30" (hora de Panamá) -> "20261202T143000Z" (UTC)
export const aUtc = (fecha: string, hora: string, sumaMin = 0) => {
  const [y, m, d] = fecha.split("-").map(Number);
  const [hh, mm] = String(hora || "00:00").split(":").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d, hh + OFFSET_PANAMA_H, (mm || 0) + sumaMin));
  const p = (n: number) => String(n).padStart(2, "0");
  return `${t.getUTCFullYear()}${p(t.getUTCMonth() + 1)}${p(t.getUTCDate())}T${p(t.getUTCHours())}${p(t.getUTCMinutes())}00Z`;
};

const marcaTiempo = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");

const wa = (tel: string) => {
  const d = String(tel || "").replace(/\D/g, "");
  return d ? "https://wa.me/" + (d.length === 8 ? "507" + d : d) : "";
};

export const construirIcs = (nombreCal: string, citas: any[], sedes: Record<string, string>, variasSedes: boolean) => {
  const L: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Annly//Agenda profesional//ES",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${esc(nombreCal)}`,
    "X-WR-TIMEZONE:America/Panama",
    "REFRESH-INTERVAL;VALUE=DURATION:PT1H",
    "X-PUBLISHED-TTL:PT1H",
  ];
  const stamp = marcaTiempo();
  for (const c of citas) {
    const dur = Number(c.duracion_min) || 60;
    const pc = POR_CONFIRMAR.includes(String(c.estado || "").toLowerCase());
    const titulo = `${c.servicio_nombre || "Cita"} - ${c.cliente_nombre || "Cliente"}`;
    const desc = [
      `Cliente: ${c.cliente_nombre || ""}`,
      c.cliente_telefono ? `Teléfono: ${c.cliente_telefono}` : "",
      wa(c.cliente_telefono) ? `WhatsApp: ${wa(c.cliente_telefono)}` : "",
      `Servicio: ${c.servicio_nombre || ""}`,
      `Estado: ${pc ? "Por confirmar" : "Confirmada"}`,
    ].filter(Boolean).join("\n");
    const sede = variasSedes ? (sedes[String(c.location_id)] || "") : "";
    L.push(
      "BEGIN:VEVENT",
      `UID:cita-${c.id}@annly.app`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${aUtc(c.fecha, String(c.hora || "").slice(0, 5))}`,
      `DTEND:${aUtc(c.fecha, String(c.hora || "").slice(0, 5), dur)}`,
      `SUMMARY:${esc((pc ? "(Por confirmar) " : "") + titulo)}`,
      `DESCRIPTION:${esc(desc)}`,
      ...(sede ? [`LOCATION:${esc(sede)}`] : []),
      `STATUS:${pc ? "TENTATIVE" : "CONFIRMED"}`,
      "END:VEVENT",
    );
  }
  L.push("END:VCALENDAR");
  return L.map(doblar).join("\r\n") + "\r\n";
};

const sinCalendario = (status: number, msg: string) =>
  new Response(msg, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });

Deno.serve(async (req) => {
  if (req.method !== "GET" && req.method !== "HEAD") return sinCalendario(405, "Método no permitido");
  try {
    const u = new URL(req.url);
    const token = (u.searchParams.get("t") || "").trim().toLowerCase();
    const codigo = (u.searchParams.get("c") || "").trim().toLowerCase();
    const tokenOk = /^[a-f0-9]{48}$/.test(token), codigoOk = /^[a-z0-9-]{1,40}-[a-f0-9]{12}$/.test(codigo);
    if (!tokenOk && !codigoOk) return sinCalendario(404, "Enlace no válido");

    const { data: enlace } = await sb.from("agenda_profesional_enlaces").select("employee_id, business_id")
      .eq(tokenOk ? "token" : "codigo", tokenOk ? token : codigo).maybeSingle();
    if (!enlace) return sinCalendario(404, "Enlace no disponible");

    const [{ data: emp }, { data: neg }] = await Promise.all([
      sb.from("employees").select("nombre").eq("id", enlace.employee_id).eq("business_id", enlace.business_id).maybeSingle(),
      sb.from("businesses").select("nombre").eq("id", enlace.business_id).maybeSingle(),
    ]);
    if (!emp) return sinCalendario(404, "Enlace no disponible");

    const { data: citas, error } = await sb.from("appointments")
      .select("id, fecha, hora, duracion_min, cliente_nombre, cliente_telefono, servicio_nombre, estado, location_id")
      .eq("business_id", enlace.business_id).eq("employee_id", enlace.employee_id)
      .gte("fecha", fechaPanama(-DIAS_ATRAS)).lte("fecha", fechaPanama(DIAS_ADELANTE))
      .order("fecha", { ascending: true }).order("hora", { ascending: true }).limit(1500);
    if (error) { console.error("agenda-profesional-ics citas", error); return sinCalendario(500, "No disponible"); }

    let sedes: Record<string, string> = {};
    try {
      const { data: locs } = await sb.from("locations").select("id, nombre").eq("business_id", enlace.business_id);
      sedes = Object.fromEntries((locs || []).map((l: any) => [String(l.id), l.nombre]));
    } catch (_) { /* sin sedes */ }
    const variasSedes = Object.keys(sedes).length > 1;

    const visibles = (citas || []).filter((c: any) => !OCULTAS.includes(String(c.estado || "").toLowerCase()) && c.fecha);
    const nombreCal = `Agenda de ${emp.nombre}${neg?.nombre ? " · " + neg.nombre : ""}`;
    const ics = construirIcs(nombreCal, visibles, sedes, variasSedes);
    return new Response(req.method === "HEAD" ? null : ics, {
      status: 200,
      headers: {
        "Content-Type": "text/calendar; charset=utf-8",
        "Content-Disposition": 'inline; filename="agenda.ics"',
        "Cache-Control": "private, max-age=300",
      },
    });
  } catch (e) {
    console.error("agenda-profesional-ics", e);
    return sinCalendario(500, "No disponible");
  }
});
