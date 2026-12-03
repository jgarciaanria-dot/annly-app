// =========================================================
// Edge Function: agenda-profesional
// Agenda personal de un profesional, para su celular. La página mi-agenda.html manda { c: codigo } (enlace corto
// annly.app/agenda/paola-3fa9c01b27de) o { t: token } (enlace largo de siempre; sigue funcionando).
// El token lo crea el dueño en Equipo (tabla agenda_profesional_enlaces).
//
// Sin "accion": devuelve las citas de ESE profesional (cliente, teléfono, servicio, fecha, hora, estado, precio y
// su % de comisión) y lo que ella marcó como completado. Nunca devuelve datos de otros profesionales ni las
// finanzas del negocio.
//
// Acciones de la profesional:
//   { accion: "completar", cita, monto? }  → la marca como completada en SU registro (agenda_prof_registros) para
//                                             su indicador de ingresos. monto solo si el precio es "por confirmar".
//   { accion: "deshacer", cita }           → quita esa marca.
//   { accion: "disponibilidad", cita, fecha? } → días abiertos de los próximos 45 días y, con fecha, sus horas libres.
//   { accion: "reprogramar", cita, fecha, hora } → mueve la cita (misma regla de horarios que el panel). Esta SÍ
//                                             cambia la cita real: el negocio la ve y el cliente recibe el correo de
//                                             "cita reprogramada" (webhook de appointments). No puede cancelar.
// "completar"/"deshacer" NO tocan appointments ni Finanzas: el panel del negocio no se entera.
//
// "Verify JWT" APAGADO (el visitante no tiene sesión; el token hace de llave).
// Deploy: supabase functions deploy agenda-profesional --no-verify-jwt
// =========================================================
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const ORIGENES = new Set(["https://annly.app", "https://www.annly.app", "https://dev.annly.app"]);
const DIAS_ADELANTE = 60;
const DIAS_ATRAS = 7;          // para ver la semana en curso completa
const DIAS_REGISTRO = 62;      // lo completado que se suma en el indicador (semana y mes en curso)
const DIAS_REPROGRAMAR = 45;   // hasta cuántos días adelante puede mover una cita
const OCULTAS = ["cancelada", "cancelado", "rechazado"];
const CAMPOS_REG = "appointment_id, fecha, monto_servicio, comision_pct, comision_monto";

// ---- Horarios: misma regla que horarios.js (agenda pública y panel) ----
// La hora de cierre es la última hora en que se recibe a un cliente, dure lo que dure el servicio.
const PASO_MIN = 30;
const POR_DEFECTO = { abre: "8:00", cierra: "16:00" };
const aMin = (t: unknown) => { const [h, m] = String(t || "0:00").split(":").map(Number); return (h || 0) * 60 + (m || 0); };
const aKey = (min: number) => Math.floor(min / 60) + ":" + String(min % 60).padStart(2, "0");
const aLbl = (min: number) => { const h = Math.floor(min / 60), m = min % 60; return (h % 12 || 12) + ":" + String(m).padStart(2, "0") + (h >= 12 ? " p. m." : " a. m."); };
const bloqueDelDia = (dow: number, h: any) =>
  (h && (h.lun || h.mar || h.mie || h.jue || h.vie)) ? ["dom", "lun", "mar", "mie", "jue", "vie", "sab"][dow] : (dow === 0 ? "dom" : (dow === 6 ? "sab" : "lv"));
const cfgDia = (h: any, dow: number) => !h ? (dow === 0 ? { cerrado: true } : { ...POR_DEFECTO, cerrado: false }) : (h[bloqueDelDia(dow, h)] || { cerrado: true });
const abierto = (c: any) => !!(c && !c.cerrado && c.abre && c.cierra && aMin(c.abre) <= aMin(c.cierra));
const dowDe = (iso: string) => { const [y, m, d] = iso.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); };

const corsPara = (req: Request) => {
  const o = req.headers.get("origin") || "";
  return {
    "Access-Control-Allow-Origin": ORIGENES.has(o) ? o : "https://annly.app",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
};

// Fecha de hoy en Panamá (YYYY-MM-DD) y la de dentro de n días; minutos transcurridos hoy en Panamá
const fechaPanama = (suma = 0) => {
  const d = new Date(Date.now() + suma * 86400000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Panama", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
};
const minutosAhoraPanama = () => {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: "America/Panama", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());
  return aMin(p);
};
const r2 = (n: number) => Math.round(n * 100) / 100;
const mapReg = (r: any) => ({ cita: r.appointment_id, fecha: r.fecha, monto: Number(r.monto_servicio) || 0, pct: Number(r.comision_pct) || 0, comision: Number(r.comision_monto) || 0 });

Deno.serve(async (req) => {
  const CORS = corsPara(req);
  const resp = (obj: unknown, status = 200) =>
    new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return resp({ ok: false, error: "Método no permitido" }, 405);
  const origen = req.headers.get("origin") || "";
  if (origen && !ORIGENES.has(origen)) return resp({ ok: false, error: "Origen no permitido" }, 403);

  try {
    const cuerpo = await req.json().catch(() => ({}));
    const token = typeof cuerpo?.t === "string" ? cuerpo.t.trim().toLowerCase() : "";
    const codigo = typeof cuerpo?.c === "string" ? cuerpo.c.trim().toLowerCase() : "";
    const accion = typeof cuerpo?.accion === "string" ? cuerpo.accion : "";
    const tokenOk = /^[a-f0-9]{48}$/.test(token), codigoOk = /^[a-z0-9-]{1,40}-[a-f0-9]{12}$/.test(codigo);
    if (!tokenOk && !codigoOk) return resp({ ok: false, error: "enlace_invalido" }, 404);

    const { data: enlace } = await sb.from("agenda_profesional_enlaces").select("employee_id, business_id")
      .eq(tokenOk ? "token" : "codigo", tokenOk ? token : codigo).maybeSingle();
    if (!enlace) return resp({ ok: false, error: "enlace_invalido" }, 404);
    const E = enlace.employee_id, B = enlace.business_id;

    const [{ data: emp }, { data: neg }, { data: porServicio }] = await Promise.all([
      sb.from("employees").select("nombre, comision_global").eq("id", E).eq("business_id", B).maybeSingle(),
      sb.from("businesses").select("nombre, logo_url, color_primario, color_secundario, fuente, horario_estructurado").eq("id", B).maybeSingle(),
      sb.from("employee_services").select("service_id, comision").eq("employee_id", E),
    ]);
    if (!emp) return resp({ ok: false, error: "enlace_invalido" }, 404);

    // % de comisión: el del servicio si tiene uno propio; si no, su comisión general
    const pctGeneral = Math.min(100, Math.max(0, Number(emp.comision_global) || 0));
    const pctServ: Record<string, number> = {};
    (porServicio || []).forEach((x: any) => {
      if (x.comision !== null && x.comision !== undefined && x.comision !== "") pctServ[String(x.service_id)] = Math.min(100, Math.max(0, Number(x.comision) || 0));
    });
    const pctDe = (serviceId: unknown) => (serviceId && pctServ[String(serviceId)] !== undefined) ? pctServ[String(serviceId)] : pctGeneral;

    const hoy = fechaPanama(0);
    const esUuid = (v: unknown) => typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v);
    const fechaOk = (f: unknown) => typeof f === "string" && /^\d{4}-\d{2}-\d{2}$/.test(f);
    const leerCita = async (id: unknown) => {
      if (!esUuid(id)) return null;
      const { data } = await sb.from("appointments")
        .select("id, fecha, hora, duracion_min, estado, service_id, location_id, grupo_cita_id, precio_total, precio_es_consultar")
        .eq("id", id as string).eq("business_id", B).eq("employee_id", E).maybeSingle();
      return data;
    };

    // ---------- Marcar una cita como completada (solo su registro) ----------
    if (accion === "completar") {
      const cita = await leerCita(cuerpo?.cita);
      if (!cita) return resp({ ok: false, error: "cita_no_encontrada" }, 404);
      if (cita.fecha > hoy) return resp({ ok: false, error: "cita_futura" }, 400);
      let monto = r2(Number(cita.precio_total) || 0);
      if (cita.precio_es_consultar) {
        const m = r2(Number(cuerpo?.monto));
        if (!Number.isFinite(m) || m < 0 || m > 10000) return resp({ ok: false, error: "monto_invalido" }, 400);
        monto = m;
      }
      const pct = pctDe(cita.service_id);
      const { data: reg, error } = await sb.from("agenda_prof_registros").upsert({
        business_id: B, employee_id: E, appointment_id: cita.id, fecha: cita.fecha, resultado: "atendida",
        monto_servicio: monto, propina: 0, metodo: null, comision_pct: pct, comision_monto: r2(monto * pct / 100), nota: null,
        actualizado_en: new Date().toISOString(),
      }, { onConflict: "appointment_id" }).select(CAMPOS_REG).single();
      if (error) { console.error("agenda-profesional completar", error); return resp({ ok: false, error: "no_disponible" }, 500); }
      return resp({ ok: true, registro: mapReg(reg) });
    }

    // ---------- Quitar la marca de completada ----------
    if (accion === "deshacer") {
      if (!esUuid(cuerpo?.cita)) return resp({ ok: false, error: "datos_invalidos" }, 400);
      await sb.from("agenda_prof_registros").delete().eq("appointment_id", cuerpo.cita).eq("employee_id", E);
      return resp({ ok: true });
    }

    // ---------- Disponibilidad y reprogramación ----------
    if (accion === "disponibilidad" || accion === "reprogramar") {
      const cita = await leerCita(cuerpo?.cita);
      if (!cita || OCULTAS.includes(String(cita.estado || "").toLowerCase())) return resp({ ok: false, error: "cita_no_encontrada" }, 404);
      if (cita.grupo_cita_id) return resp({ ok: false, error: "cita_doble" }, 409);
      if (cita.estado !== "confirmada") return resp({ ok: false, error: "cita_por_confirmar" }, 409);
      if (cita.fecha < hoy) return resp({ ok: false, error: "cita_pasada" }, 409);
      const { data: reg } = await sb.from("agenda_prof_registros").select("id").eq("appointment_id", cita.id).maybeSingle();
      if (reg) return resp({ ok: false, error: "cita_completada" }, 409);

      // Horario: el de la profesional (de la sede de la cita o la principal) → el de la sede → el del negocio
      const [{ data: hEmp }, { data: locs }] = await Promise.all([
        sb.from("employee_schedules").select("horario_estructurado, location_id").eq("employee_id", E).not("horario_estructurado", "is", null),
        sb.from("locations").select("id, is_main, horario_estructurado").eq("business_id", B),
      ]);
      const sede = (locs || []).find((l: any) => l.id === cita.location_id) || (locs || []).find((l: any) => l.is_main) || null;
      const filaEmp = (hEmp || []).find((x: any) => sede && x.location_id === sede.id) || (hEmp || []).find((x: any) => !x.location_id) || (hEmp || [])[0];
      const horario = filaEmp?.horario_estructurado || sede?.horario_estructurado || neg?.horario_estructurado || null;
      const durMin = Number(cita.duracion_min) || 60;
      const filtroSede = sede ? `location_id.eq.${sede.id},location_id.is.null` : null;

      const desde = hoy, hasta = fechaPanama(DIAS_REPROGRAMAR);
      let qD = sb.from("blocked_dates").select("fecha").eq("business_id", B).gte("fecha", desde).lte("fecha", hasta);
      if (filtroSede) qD = qD.or(filtroSede);
      const { data: bloqD } = await qD;
      const diasBloq = new Set((bloqD || []).map((x: any) => x.fecha));

      const slotsDe = async (fecha: string) => {
        const c = cfgDia(horario, dowDe(fecha));
        if (!abierto(c) || diasBloq.has(fecha)) return [];
        const ini = aMin(c.abre), fin = aMin(c.cierra);
        let qH = sb.from("blocked_hours").select("hora").eq("business_id", B).eq("fecha", fecha);
        if (filtroSede) qH = qH.or(filtroSede);
        const [{ data: bloqH }, { data: ocup }] = await Promise.all([
          qH,
          sb.from("appointments").select("id, hora, duracion_min, estado").eq("business_id", B).eq("employee_id", E).eq("fecha", fecha),
        ]);
        const horasBloq = new Set((bloqH || []).map((x: any) => String(x.hora)));
        const otras = (ocup || []).filter((o: any) => o.id !== cita.id && !OCULTAS.includes(String(o.estado || "").toLowerCase()));
        const ahora = fecha === hoy ? minutosAhoraPanama() : -1;
        const out: { key: string; lbl: string }[] = [];
        for (let t = ini; t <= fin; t += PASO_MIN) {
          if (t <= ahora || horasBloq.has(aKey(t))) continue;
          const choca = otras.some((o: any) => { const oi = aMin(o.hora), od = Number(o.duracion_min) || 60; return t < oi + od && t + durMin > oi; });
          if (!choca) out.push({ key: aKey(t), lbl: aLbl(t) });
        }
        return out;
      };

      if (accion === "disponibilidad") {
        const dias: { fecha: string; abierto: boolean }[] = [];
        for (let i = 0; i <= DIAS_REPROGRAMAR; i++) {
          const f = fechaPanama(i);
          dias.push({ fecha: f, abierto: abierto(cfgDia(horario, dowDe(f))) && !diasBloq.has(f) });
        }
        const fecha = fechaOk(cuerpo?.fecha) && cuerpo.fecha >= hoy && cuerpo.fecha <= hasta ? cuerpo.fecha : null;
        return resp({ ok: true, dias, fecha, slots: fecha ? await slotsDe(fecha) : [] });
      }

      // reprogramar
      const fecha = cuerpo?.fecha, hora = String(cuerpo?.hora || "");
      if (!fechaOk(fecha) || fecha < hoy || fecha > hasta || !/^\d{1,2}:\d{2}$/.test(hora)) return resp({ ok: false, error: "datos_invalidos" }, 400);
      const libres = await slotsDe(fecha);
      if (!libres.some((s) => s.key === aKey(aMin(hora)))) return resp({ ok: false, error: "hora_no_disponible" }, 409);
      const { error } = await sb.from("appointments").update({ fecha, hora: aKey(aMin(hora)) }).eq("id", cita.id).eq("business_id", B).eq("employee_id", E);
      if (error) { console.error("agenda-profesional reprogramar", error); return resp({ ok: false, error: "hora_no_disponible" }, 409); }
      return resp({ ok: true });
    }

    if (accion) return resp({ ok: false, error: "accion_desconocida" }, 400);

    // ---------- Cargar la agenda ----------
    const [{ data: citas, error }, { data: regs }, { data: locs }] = await Promise.all([
      sb.from("appointments")
        .select("id, fecha, hora, duracion_min, cliente_nombre, cliente_telefono, servicio_nombre, estado, location_id, service_id, grupo_cita_id, precio_total, precio_es_consultar")
        .eq("business_id", B).eq("employee_id", E)
        .gte("fecha", fechaPanama(-DIAS_ATRAS)).lte("fecha", fechaPanama(DIAS_ADELANTE))
        .order("fecha", { ascending: true }).order("hora", { ascending: true }).limit(400),
      sb.from("agenda_prof_registros").select(CAMPOS_REG).eq("employee_id", E).eq("resultado", "atendida").gte("fecha", fechaPanama(-DIAS_REGISTRO)),
      sb.from("locations").select("id, name, is_active").eq("business_id", B),
    ]);
    if (error) { console.error("agenda-profesional citas", error); return resp({ ok: false, error: "no_disponible" }, 500); }

    // Nombre de la sucursal (solo útil si el negocio tiene más de una activa)
    const activas = (locs || []).filter((l: any) => l.is_active !== false);
    const sedes: Record<string, string> = Object.fromEntries(activas.map((l: any) => [String(l.id), l.name || ""]));
    const variasSedes = activas.length > 1;

    return resp({
      ok: true,
      profesional: emp.nombre,
      negocio: neg?.nombre || "",
      // Marca del negocio para que la página se vea como la suya (solo datos públicos de la agenda)
      marca: { logo: neg?.logo_url || "", color: neg?.color_primario || "", color2: neg?.color_secundario || "", fuente: neg?.fuente || "" },
      hoy,
      comision: pctGeneral,
      citas: (citas || []).filter((c: any) => !OCULTAS.includes(String(c.estado || "").toLowerCase())).map((c: any) => ({
        id: c.id, fecha: c.fecha, hora: String(c.hora || "").slice(0, 5), duracion: c.duracion_min || null,
        cliente: c.cliente_nombre || "", telefono: c.cliente_telefono || "", servicio: c.servicio_nombre || "",
        estado: c.estado || "", sede: variasSedes ? (sedes[String(c.location_id)] || "") : "",
        precio: c.precio_es_consultar ? null : (Number(c.precio_total) || 0), pct: pctDe(c.service_id), doble: !!c.grupo_cita_id,
      })),
      completadas: (regs || []).map(mapReg),
    });
  } catch (e) {
    console.error("agenda-profesional", e);
    return resp({ ok: false, error: "no_disponible" }, 500);
  }
});
