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
//   { accion: "completar", cita, monto?, cambio?, extras? } → la marca como completada en SU registro (agenda_prof_registros) para
//                                             su indicador de ingresos. monto solo si el precio es "por confirmar".
//                                             extras: [{ detalle, monto }] = adicionales fuera del menú que pidió la clienta
//                                             durante la cita (ej. "Decoración en 2 uñas", 8). Se suman al total y
//                                             a la comisión; el detalle queda en "nota".
//                                             cambio: { servicio, adicionales } = lo que se hizo de verdad, si fue distinto a lo
//                                             reservado; monto pasa a ser el precio final del servicio y la comisión usa el % del
//                                             servicio realizado. En "nota" queda lo reservado y lo que se hizo.
//                                             Si algo cambió (cambio, extras o monto), la cita REAL se actualiza: servicio, precio
//                                             y detalle (ajuste_detalle). Así el panel la cobra bien y Finanzas sale con ese precio.
//                                             Lo reservado se guarda en "reservado" para poder deshacer.
//   { accion: "deshacer", cita }           → quita esa marca y devuelve la cita a lo reservado (si el negocio aún no la cobró).
//   { accion: "disponibilidad", cita, fecha? } → días abiertos de los próximos 45 días y, con fecha, sus horas libres.
//   { accion: "reprogramar", cita, fecha, hora } → mueve la cita (misma regla de horarios que el panel). Esta SÍ
//                                             cambia la cita real: el negocio la ve y el cliente recibe el correo de
//                                             "cita reprogramada" (webhook de appointments). No puede cancelar.
//   { accion: "horas_directa", servicio, adicionales, fecha? } → días/horas libres para una cita directa.
//   { accion: "crear_directa", servicio, adicionales, origen: sin_cita|llamada|pasada, ahora?, fecha?, hora?, horaFin?, precioFinal?, nombre, telefono? }
//                                             pasada = ya la atendió (hoy o hasta 7 días atrás): queda completada.
//                                             horaFin (solo pasada) = cuándo terminó: la duración es la real.
//                                             precioFinal (solo pasada) = lo que pagó de verdad: total y comisión salen de ahí.
//                                             → crea una cita REAL confirmada y sin abono (la ve el negocio y entra a Finanzas).
// El cobro (medio de pago) lo sigue registrando el negocio en su panel: "completar" aquí no marca completada_en.
// Si el negocio ya la cobró, no se puede cambiar desde aquí.
//
// "Verify JWT" APAGADO (el visitante no tiene sesión; el token hace de llave).
// Deploy: supabase functions deploy agenda-profesional --no-verify-jwt
// =========================================================
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const ORIGENES = new Set(["https://annly.app", "https://www.annly.app", "https://dev.annly.app"]);
const DIAS_ADELANTE = 60;
const DIAS_ATRAS = 15;         // para ver, completar o corregir las citas de toda la quincena
const DIAS_PASADA = 7;         // hasta cuántos días atrás puede registrar una cita que ya atendió
const DIAS_REGISTRO = 62;      // lo completado que se suma en el indicador (semana y mes en curso)
const DIAS_REPROGRAMAR = 45;   // hasta cuántos días adelante puede mover una cita
const OCULTAS = ["cancelada", "cancelado", "rechazado"];
const CAMPOS_REG = "appointment_id, fecha, monto_servicio, comision_pct, comision_monto, nota";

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
const mapReg = (r: any) => ({ cita: r.appointment_id, fecha: r.fecha, monto: Number(r.monto_servicio) || 0, pct: Number(r.comision_pct) || 0, comision: Number(r.comision_monto) || 0, nota: r.nota || "" });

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
        .select("id, fecha, hora, duracion_min, estado, service_id, location_id, grupo_cita_id, precio_total, precio_es_consultar, servicio_nombre, categoria, precio_final, descuento_cupon, descuento_cupon_monto, ajuste_detalle, completada_en, nota, es_cortesia")
        .eq("id", id as string).eq("business_id", B).eq("employee_id", E).maybeSingle();
      return data;
    };


    // ---- Horas libres de la profesional (misma regla que horarios.js) ----
    // Horario: el de la profesional (de la sede o la principal) → el de la sede → el del negocio.
    const horarioDe = async (locationId: unknown, durMin: number, excluirId: string | null) => {
      const [{ data: hEmp }, { data: locs }] = await Promise.all([
        sb.from("employee_schedules").select("horario_estructurado, location_id").eq("employee_id", E).not("horario_estructurado", "is", null),
        sb.from("locations").select("id, is_main, horario_estructurado").eq("business_id", B),
      ]);
      const sede = (locs || []).find((l: any) => l.id === locationId) || (locs || []).find((l: any) => l.is_main) || null;
      const filaEmp = (hEmp || []).find((x: any) => sede && x.location_id === sede.id) || (hEmp || []).find((x: any) => !x.location_id) || (hEmp || [])[0];
      const horario = filaEmp?.horario_estructurado || sede?.horario_estructurado || neg?.horario_estructurado || null;
      const filtroSede = sede ? `location_id.eq.${sede.id},location_id.is.null` : null;
      const hasta = fechaPanama(DIAS_REPROGRAMAR);
      let qD = sb.from("blocked_dates").select("fecha").eq("business_id", B).gte("fecha", hoy).lte("fecha", hasta);
      if (filtroSede) qD = qD.or(filtroSede);
      const { data: bloqD } = await qD;
      const diasBloq = new Set((bloqD || []).map((x: any) => x.fecha));
      const dias = () => {
        const out: { fecha: string; abierto: boolean }[] = [];
        for (let i = 0; i <= DIAS_REPROGRAMAR; i++) { const f = fechaPanama(i); out.push({ fecha: f, abierto: abierto(cfgDia(horario, dowDe(f))) && !diasBloq.has(f) }); }
        return out;
      };
      const slotsDe = async (fecha: string) => {
        const c = cfgDia(horario, dowDe(fecha));
        if (!abierto(c) || diasBloq.has(fecha)) return [] as { key: string; lbl: string }[];
        const ini = aMin(c.abre), fin = aMin(c.cierra);
        let qH = sb.from("blocked_hours").select("hora").eq("business_id", B).eq("fecha", fecha);
        if (filtroSede) qH = qH.or(filtroSede);
        const [{ data: bloqH }, { data: ocup }] = await Promise.all([
          qH,
          sb.from("appointments").select("id, hora, duracion_min, estado").eq("business_id", B).eq("employee_id", E).eq("fecha", fecha),
        ]);
        const horasBloq = new Set((bloqH || []).map((x: any) => String(x.hora)));
        const otras = (ocup || []).filter((o: any) => o.id !== excluirId && !OCULTAS.includes(String(o.estado || "").toLowerCase()));
        const ahora = fecha === hoy ? minutosAhoraPanama() : -1;
        const out: { key: string; lbl: string }[] = [];
        for (let t = ini; t <= fin; t += PASO_MIN) {
          if (t <= ahora || horasBloq.has(aKey(t))) continue;
          const choca = otras.some((o: any) => { const oi = aMin(o.hora), od = Number(o.duracion_min) || 60; return t < oi + od && t + durMin > oi; });
          if (!choca) out.push({ key: aKey(t), lbl: aLbl(t) });
        }
        return out;
      };
      return { dias, slotsDe, hasta };
    };

    // ---- Servicios que hace la profesional (los asignados en Equipo; si no tiene, todos los activos) ----
    const serviciosDe = async () => {
      const ids = (porServicio || []).map((x: any) => x.service_id);
      let q = sb.from("services").select("id, nombre, categoria, precio, dur_min, duracion_minutos, adicionales, orden, es_doble").eq("business_id", B).eq("activo", true);
      if (ids.length) q = q.in("id", ids);
      const { data } = await q.order("categoria").order("orden");
      return (data || []).filter((x: any) => !x.es_doble);
    };
    // Precio, duración y texto de los adicionales elegidos: [{ g: grupo, o: opción }]
    const armarServicio = (svc: any, elegidos: unknown) => {
      const grupos = Array.isArray(svc.adicionales) ? svc.adicionales : [];
      const lista = Array.isArray(elegidos) ? elegidos : [];
      const sel: { nombre: string; precio: number; min: number }[] = [];
      const usados = new Set<number>();
      for (const e of lista as any[]) {
        const g = grupos[Number(e?.g)], o = g?.opciones?.[Number(e?.o)];
        if (!g || !o) continue;
        if (!g.multi && usados.has(Number(e.g))) continue;
        usados.add(Number(e.g));
        sel.push({ nombre: String(o.nombre || ""), precio: Number(o.precio) || 0, min: Number(o.min) || 0 });
      }
      const base = Number(svc.precio) || 0, durBase = Number(svc.dur_min || svc.duracion_minutos) || 60;
      return {
        precio: base > 0 ? r2(base + sel.reduce((t, a) => t + a.precio, 0)) : 0,
        consultar: base <= 0,
        dur: durBase + sel.reduce((t, a) => t + a.min, 0),
        texto: sel.length ? "Adicionales: " + sel.map((a) => a.nombre + (a.precio ? " (+$" + a.precio.toFixed(2) + ")" : "") + (a.min ? " (+" + a.min + " min)" : "")).join(" · ") : "",
      };
    };

    const nombresAdic = (grupos: any, elegidos: unknown) => (Array.isArray(elegidos) ? elegidos : [])
      .map((e: any) => String((Array.isArray(grupos) ? grupos : [])[Number(e?.g)]?.opciones?.[Number(e?.o)]?.nombre || "")).filter(Boolean).slice(0, 20);
    // Adicionales del menú que la clienta eligió al reservar, leídos de la nota ("Adicionales: French Nails (+$8.00, +15 min) · …")
    const adicReservados = (nota: unknown, grupos: any) => {
      const txt = String(nota || ""), i = txt.indexOf("Adicionales: ");
      if (i < 0 || !Array.isArray(grupos)) return [] as { g: number; o: number }[];
      const partes = txt.slice(i + 13).split(/\n| \| /)[0].split(" · ").map((x) => x.trim());
      const out: { g: number; o: number }[] = [];
      grupos.forEach((g: any, gi: number) => (g?.opciones || []).forEach((o: any, oi: number) => {
        const n = String(o?.nombre || "").trim();
        if (n && partes.some((x) => x === n || x.startsWith(n + " (+")) && (g.multi || !out.some((e) => e.g === gi))) out.push({ g: gi, o: oi });
      }));
      return out;
    };

    // ---------- Marcar una cita como completada (y reflejar en la cita lo que cambió) ----------
    if (accion === "completar") {
      const actual = await leerCita(cuerpo?.cita);
      if (!actual) return resp({ ok: false, error: "cita_no_encontrada" }, 404);
      // Si ya la había completado con cambios, se parte otra vez de lo reservado
      const { data: previo } = await sb.from("agenda_prof_registros").select("reservado").eq("appointment_id", actual.id).maybeSingle();
      const cita = { ...actual, ...(previo?.reservado || {}) };
      if (cita.fecha > hoy) return resp({ ok: false, error: "cita_futura" }, 400);
      let monto = r2(Number(cita.precio_total) || 0);
      const cambio = cuerpo?.cambio && typeof cuerpo.cambio === "object" ? cuerpo.cambio : null;
      if (cambio && (cita.grupo_cita_id || cita.es_cortesia)) return resp({ ok: false, error: "cambio_no_permitido" }, 409);
      if (cita.precio_es_consultar || cambio) {
        const m = r2(Number(cuerpo?.monto));
        if (!Number.isFinite(m) || m < 0 || m > 10000) return resp({ ok: false, error: "monto_invalido" }, 400);
        monto = m;
      }
      // Lo que se hizo fue distinto a lo reservado: otro servicio, otros adicionales u otro precio
      let servicioReal = cita.service_id, nombreReal = cita.servicio_nombre, categoriaReal = cita.categoria, notaCambio = "";
      if (cambio) {
        const idNuevo = esUuid(cambio.servicio) ? cambio.servicio : cita.service_id, mismo = String(idNuevo) === String(cita.service_id);
        const { data: svc } = idNuevo
          ? await sb.from("services").select("id, nombre, categoria, adicionales, es_doble, activo").eq("id", idNuevo).eq("business_id", B).maybeSingle()
          : { data: null };
        const permitidos = (porServicio || []).map((x: any) => String(x.service_id));
        if (!mismo && (!svc || !svc.activo || svc.es_doble || (permitidos.length && !permitidos.includes(String(svc.id))))) return resp({ ok: false, error: "servicio_invalido" }, 400);
        if (!mismo) { servicioReal = idNuevo; nombreReal = svc!.nombre; categoriaReal = svc!.categoria || null; }
        const clave = (l: any) => (Array.isArray(l) ? l : []).map((e: any) => Number(e?.g) + "-" + Number(e?.o)).sort().join(",");
        const reservado = cita.precio_es_consultar ? "por confirmar" : "$" + r2(Number(cita.precio_total) || 0).toFixed(2);
        const distinto = !mismo || (svc && Array.isArray(cambio.adicionales) && clave(cambio.adicionales) !== clave(adicReservados(cita.nota, svc.adicionales)));
        if (distinto) {
          const hecho = [svc?.nombre || cita.servicio_nombre || "Servicio"].concat(svc ? nombresAdic(svc.adicionales, cambio.adicionales) : []).join(" + ");
          notaCambio = "Reservó: " + (cita.servicio_nombre || "Cita") + " (" + reservado + ") · Se hizo: " + hecho + " ($" + monto.toFixed(2) + ")";
        } else if (!cita.precio_es_consultar && monto !== r2(Number(cita.precio_total) || 0)) {
          notaCambio = "Precio final $" + monto.toFixed(2) + " (reservado " + reservado + ")";
        }
      }
      // Adicionales fuera del menú (máx. 5): detalle 2–80 caracteres y monto mayor que 0
      const crudos = Array.isArray(cuerpo?.extras) ? cuerpo.extras : [];
      if (crudos.length > 5) return resp({ ok: false, error: "extras_invalidos" }, 400);
      const extras: { detalle: string; monto: number }[] = [];
      for (const x of crudos) {
        const detalle = String(x?.detalle ?? "").replace(/\s+/g, " ").trim().slice(0, 80), m = r2(Number(x?.monto));
        if (detalle.length < 2 || !Number.isFinite(m) || m <= 0 || m > 5000) return resp({ ok: false, error: "extras_invalidos" }, 400);
        extras.push({ detalle, monto: m });
      }
      const totalExtras = r2(extras.reduce((t, x) => t + x.monto, 0));
      const notaExtras = extras.length ? "Adicionales: " + extras.map((x) => x.detalle + " (+$" + x.monto.toFixed(2) + ")").join(" · ") : "";
      const nota = [notaCambio, notaExtras].filter(Boolean).join(" · ") || null;
      monto = r2(monto + totalExtras);
      const pct = pctDe(servicioReal);
      // ¿Hay algo que reflejar en la cita? (las citas dobles y las cortesías las ajusta el negocio)
      const reflejar = !cita.grupo_cita_id && !cita.es_cortesia && !!(nota || cita.precio_es_consultar);
      const aplicado = !!previo?.reservado;
      if ((reflejar || aplicado) && actual.completada_en) return resp({ ok: false, error: "cita_cobrada" }, 409);
      const original = { service_id: cita.service_id, servicio_nombre: cita.servicio_nombre, categoria: cita.categoria, precio_total: cita.precio_total,
        precio_final: cita.precio_final, precio_es_consultar: cita.precio_es_consultar, ajuste_detalle: cita.ajuste_detalle };
      if (reflejar || aplicado) {
        const neto = Math.max(0, r2(monto - monto * (Number(cita.descuento_cupon) || 0) / 100 - (Number(cita.descuento_cupon_monto) || 0)));
        const nuevo = reflejar
          ? { service_id: servicioReal, servicio_nombre: nombreReal, categoria: categoriaReal, precio_total: monto, precio_final: neto, precio_es_consultar: false,
              ajuste_detalle: (nota || "Precio confirmado $" + monto.toFixed(2)) + " — " + emp.nombre }
          : original;
        // Lo reservado se guarda ANTES de tocar la cita: si algo falla a mitad, siempre se puede deshacer
        const { error: errRes } = await sb.from("agenda_prof_registros").upsert({
          business_id: B, employee_id: E, appointment_id: cita.id, fecha: cita.fecha, resultado: "atendida", monto_servicio: monto, propina: 0, metodo: null,
          comision_pct: pct, comision_monto: r2(monto * pct / 100), nota, reservado: original,
        }, { onConflict: "appointment_id" });
        if (errRes) { console.error("agenda-profesional reservado", errRes); return resp({ ok: false, error: "no_disponible" }, 500); }
        const { data: hecha, error: errCita } = await sb.from("appointments").update(nuevo).eq("id", cita.id).eq("business_id", B).eq("employee_id", E).is("completada_en", null).select("id");
        if (errCita || !hecha?.length) {
          if (!previo) await sb.from("agenda_prof_registros").delete().eq("appointment_id", cita.id).eq("employee_id", E);
          if (errCita) console.error("agenda-profesional reflejar", errCita);
          return resp({ ok: false, error: errCita ? "no_disponible" : "cita_cobrada" }, errCita ? 500 : 409);
        }
      }
      const { data: reg, error } = await sb.from("agenda_prof_registros").upsert({
        business_id: B, employee_id: E, appointment_id: cita.id, fecha: cita.fecha, resultado: "atendida",
        monto_servicio: monto, propina: 0, metodo: null, comision_pct: pct, comision_monto: r2(monto * pct / 100), nota,
        reservado: reflejar ? original : null, actualizado_en: new Date().toISOString(),
      }, { onConflict: "appointment_id" }).select(CAMPOS_REG).single();
      if (error) { console.error("agenda-profesional completar", error); return resp({ ok: false, error: "no_disponible" }, 500); }
      return resp({ ok: true, registro: mapReg(reg) });
    }

    // ---------- Quitar la marca de completada ----------
    if (accion === "deshacer") {
      if (!esUuid(cuerpo?.cita)) return resp({ ok: false, error: "datos_invalidos" }, 400);
      const { data: previo } = await sb.from("agenda_prof_registros").select("reservado").eq("appointment_id", cuerpo.cita).eq("employee_id", E).maybeSingle();
      if (previo?.reservado) {
        // La cita vuelve a lo reservado, salvo que el negocio ya la haya cobrado con esos cambios
        const { data: vuelta, error } = await sb.from("appointments").update(previo.reservado).eq("id", cuerpo.cita).eq("business_id", B).eq("employee_id", E).is("completada_en", null).select("id");
        if (error) { console.error("agenda-profesional deshacer", error); return resp({ ok: false, error: "no_disponible" }, 500); }
        if (!vuelta?.length) return resp({ ok: false, error: "cita_cobrada" }, 409);
      }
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

      const { dias, slotsDe, hasta } = await horarioDe(cita.location_id, Number(cita.duracion_min) || 60, cita.id);

      if (accion === "disponibilidad") {
        const fecha = fechaOk(cuerpo?.fecha) && cuerpo.fecha >= hoy && cuerpo.fecha <= hasta ? cuerpo.fecha : null;
        return resp({ ok: true, dias: dias(), fecha, slots: fecha ? await slotsDe(fecha) : [] });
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


    // ---------- Cita directa: llegó sin cita o llamó por teléfono ----------
    // Crea una cita REAL (confirmada, sin abono): bloquea el horario, el negocio la ve y entra a Finanzas
    // como cualquier otra. Al negocio le llega el correo de "Nueva cita" (webhook de appointments).
    if (accion === "horas_directa" || accion === "crear_directa") {
      const { data: svc } = await sb.from("services").select("id, nombre, categoria, precio, dur_min, duracion_minutos, adicionales, es_doble, activo")
        .eq("id", esUuid(cuerpo?.servicio) ? cuerpo.servicio : "00000000-0000-0000-0000-000000000000").eq("business_id", B).maybeSingle();
      const permitidos = (porServicio || []).map((x: any) => String(x.service_id));
      if (!svc || !svc.activo || svc.es_doble || (permitidos.length && !permitidos.includes(String(svc.id)))) return resp({ ok: false, error: "servicio_invalido" }, 400);
      const armado = armarServicio(svc, cuerpo?.adicionales);
      const { dias, slotsDe, hasta } = await horarioDe(null, armado.dur, null);

      if (accion === "horas_directa") {
        const fecha = fechaOk(cuerpo?.fecha) && cuerpo.fecha >= hoy && cuerpo.fecha <= hasta ? cuerpo.fecha : null;
        return resp({ ok: true, dias: dias(), fecha, slots: fecha ? await slotsDe(fecha) : [], precio: armado.consultar ? null : armado.precio, duracion: armado.dur });
      }

      const nombre = String(cuerpo?.nombre || "").trim().slice(0, 80);
      const telefono = String(cuerpo?.telefono || "").replace(/[^\d+ -]/g, "").trim().slice(0, 20);
      const origen = cuerpo?.origen === "llamada" ? "llamada" : (cuerpo?.origen === "pasada" ? "pasada" : "sin_cita");
      if (!nombre) return resp({ ok: false, error: "falta_nombre" }, 400);
      let fecha: string, hora: string, durReal = 0, precioReal: number | null = null;
      if (origen === "pasada") {
        // Ya la atendió (hoy o hasta 7 días atrás): cualquier hora del día; la base igual evita encimar otra cita
        fecha = cuerpo?.fecha; hora = String(cuerpo?.hora || "");
        if (!fechaOk(fecha) || fecha > hoy || fecha < fechaPanama(-DIAS_PASADA) || !/^\d{1,2}:\d{2}$/.test(hora)) return resp({ ok: false, error: "datos_invalidos" }, 400);
        const hm = aMin(hora);
        if (hm < 5 * 60 || hm > 23 * 60 + 30 || (fecha === hoy && hm > minutosAhoraPanama())) return resp({ ok: false, error: "hora_invalida" }, 400);
        hora = aKey(hm);
        // Hora en que terminó (opcional): la duración guardada es la real, no la del servicio
        const hf = String(cuerpo?.horaFin || "");
        if (/^\d{1,2}:\d{2}$/.test(hf)) {
          const fm = aMin(hf);
          if (fm <= hm || fm - hm > 12 * 60 || (fecha === hoy && fm > minutosAhoraPanama() + 5)) return resp({ ok: false, error: "hora_invalida" }, 400);
          durReal = fm - hm;
        }
        // Precio final cobrado (opcional): puede ser distinto al del servicio; la comisión sale de aquí
        if (cuerpo?.precioFinal !== null && cuerpo?.precioFinal !== undefined && cuerpo?.precioFinal !== "") {
          const pf = r2(Number(cuerpo.precioFinal));
          if (!Number.isFinite(pf) || pf < 0 || pf > 10000) return resp({ ok: false, error: "monto_invalido" }, 400);
          precioReal = pf;
        }
      } else if (origen === "sin_cita" && cuerpo?.ahora) {
        // Llegó sin cita y se atiende ya: hora actual (redondeada a 5 min), sin exigir que sea una hora "ofrecida"
        const m = Math.floor(minutosAhoraPanama() / 5) * 5;
        fecha = hoy; hora = aKey(m);
      } else {
        fecha = cuerpo?.fecha; hora = String(cuerpo?.hora || "");
        if (!fechaOk(fecha) || fecha < hoy || fecha > hasta || !/^\d{1,2}:\d{2}$/.test(hora)) return resp({ ok: false, error: "datos_invalidos" }, 400);
        const libres = await slotsDe(fecha);
        if (!libres.some((x) => x.key === aKey(aMin(hora)))) return resp({ ok: false, error: "hora_no_disponible" }, 409);
        hora = aKey(aMin(hora));
      }
      const etiqueta = origen === "llamada" ? "Por llamada" : (origen === "pasada" ? "registrada después" : "Llegó sin cita");
      const nota = "[Cita directa · " + etiqueta + " · registrada por " + emp.nombre + "]" + (armado.texto ? " " + armado.texto : "");
      const id = crypto.randomUUID();
      const { error } = await sb.from("appointments").insert({
        id, business_id: B, employee_id: E, service_id: svc.id,
        cliente_nombre: nombre, cliente_telefono: telefono || null, cliente_correo: null, nota,
        servicio_nombre: svc.nombre, categoria: svc.categoria || null,
        precio_total: precioReal !== null && armado.consultar ? precioReal : armado.precio, precio_final: precioReal ?? armado.precio,
        precio_es_consultar: precioReal !== null ? false : armado.consultar,
        fecha, hora, duracion_min: durReal || armado.dur, abono_monto: 0, abono_tipo: null, metodo_pago: null, comprobante: null,
        estado: "confirmada", cita_id_externo: "directa-" + Date.now(),
      });
      if (error) {
        console.error("agenda-profesional crear_directa", error);
        return resp({ ok: false, error: /HORARIO_OCUPADO/.test(error.message || "") ? "hora_no_disponible" : "no_disponible" }, /HORARIO_OCUPADO/.test(error.message || "") ? 409 : 500);
      }
      // Si ya la atendió, queda completada de una vez en su registro (suma a su indicador)
      if (origen === "pasada") {
        const pct = pctDe(svc.id), cobrado = precioReal ?? armado.precio;
        await sb.from("agenda_prof_registros").upsert({
          business_id: B, employee_id: E, appointment_id: id, fecha, resultado: "atendida",
          monto_servicio: cobrado, propina: 0, metodo: null, comision_pct: pct, comision_monto: r2(cobrado * pct / 100),
          nota: precioReal !== null && !armado.consultar && precioReal !== armado.precio ? "Precio final $" + precioReal.toFixed(2) + " (servicio $" + armado.precio.toFixed(2) + ")" : null,
          actualizado_en: new Date().toISOString(),
        }, { onConflict: "appointment_id" });
      }
      return resp({ ok: true, cita: { id, fecha, hora } });
    }

    if (accion) return resp({ ok: false, error: "accion_desconocida" }, 400);

    // ---------- Cargar la agenda ----------
    const [{ data: citas, error }, { data: regs }, { data: locs }] = await Promise.all([
      sb.from("appointments")
        .select("id, fecha, hora, duracion_min, cliente_nombre, cliente_telefono, servicio_nombre, nota, estado, location_id, service_id, grupo_cita_id, precio_total, precio_es_consultar, es_cortesia, cortesia_pct, recordatorio_enviado_en, asistencia_confirmada_en")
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

    const servicios = await serviciosDe();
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
        // Lo reservado, para que al completar pueda cambiar lo que se hizo distinto
        servicioId: c.service_id || null, adic: adicReservados(c.nota, servicios.find((s: any) => s.id === c.service_id)?.adicionales),
        // Cortesía: la comisión igual sale del precio real (precio_total)
        cortesia: c.es_cortesia ? (Number(c.cortesia_pct) || 100) : null,
        asistencia: !!c.asistencia_confirmada_en,
        sinConfirmar: !c.asistencia_confirmada_en && !!c.recordatorio_enviado_en && (Date.now() - new Date(c.recordatorio_enviado_en).getTime()) >= 12 * 3600000,
      })),
      completadas: (regs || []).map(mapReg),
      servicios: servicios.map((x: any) => ({
        id: x.id, nombre: x.nombre, categoria: x.categoria || "", precio: Number(x.precio) > 0 ? Number(x.precio) : null,
        duracion: Number(x.dur_min || x.duracion_minutos) || 60, pct: pctDe(x.id),
        adicionales: (Array.isArray(x.adicionales) ? x.adicionales : []).map((g: any) => ({
          grupo: g.grupo || "", multi: !!g.multi,
          opciones: (g.opciones || []).map((o: any) => ({ nombre: o.nombre || "", precio: Number(o.precio) || 0, min: Number(o.min) || 0 })),
        })),
      })),
    });
  } catch (e) {
    console.error("agenda-profesional", e);
    return resp({ ok: false, error: "no_disponible" }, 500);
  }
});
