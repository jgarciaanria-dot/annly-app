-- =========================================================
-- Calendario de Google por negocio (el negocio recibe sus citas como eventos en su propio Google Calendar)
-- Cómo funciona: cada negocio que lo pide tiene UNA fila en calendar_hooks con la URL de su Apps Script (corre con la cuenta
-- de Google del negocio) y una clave secreta compartida. Cuando una cita se crea, cambia o se cancela, un trigger avisa a
-- ese Apps Script (pg_net, asíncrono) y el script crea / mueve / borra el evento. Los negocios sin fila no se ven afectados.
-- Es seguro: el trigger nunca bloquea ni hace fallar el guardado de la cita (cualquier error solo queda como aviso).
-- =========================================================

create table if not exists public.calendar_hooks (
  business_id uuid primary key references public.businesses(id) on delete cascade,
  url         text not null,
  secret      text not null,
  activo      boolean not null default true,
  creado_en   timestamptz not null default now()
);
alter table public.calendar_hooks enable row level security;   -- sin políticas: solo el servidor (service_role / postgres) la ve
revoke all on public.calendar_hooks from anon, authenticated;

-- Datos de una cita tal como los necesita el calendario
create or replace function public.cita_a_json_calendario(a public.appointments)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', a.id,
    'fecha', to_char(a.fecha, 'YYYY-MM-DD'),
    'hora', to_char(a.hora, 'HH24:MI'),
    'duracion_min', coalesce(a.duracion_min, 60),
    'cliente_nombre', coalesce(a.cliente_nombre, ''),
    'cliente_telefono', coalesce(a.cliente_telefono, ''),
    'servicio_nombre', coalesce(a.servicio_nombre, ''),
    'estado', coalesce(a.estado, ''),
    'nota', coalesce(a.nota, ''),
    'profesional', coalesce((select e.nombre from public.employees e where e.id = a.employee_id), '')
  );
$$;
revoke all on function public.cita_a_json_calendario(public.appointments) from public, anon, authenticated;

create or replace function public.notificar_calendario_google()
returns trigger language plpgsql security definer set search_path = public, net as $$
declare
  h record; r public.appointments; accion text;
begin
  begin
    if tg_op = 'DELETE' then r := old; else r := new; end if;
    select url, secret into h from public.calendar_hooks where business_id = r.business_id and activo;
    if not found then
      if tg_op = 'DELETE' then return old; else return new; end if;
    end if;

    if tg_op = 'UPDATE' and
       old.fecha is not distinct from new.fecha and old.hora is not distinct from new.hora and
       old.duracion_min is not distinct from new.duracion_min and old.estado is not distinct from new.estado and
       old.servicio_nombre is not distinct from new.servicio_nombre and old.cliente_nombre is not distinct from new.cliente_nombre and
       old.cliente_telefono is not distinct from new.cliente_telefono and old.employee_id is not distinct from new.employee_id and
       old.nota is not distinct from new.nota then
      return new;   -- cambio que no afecta al calendario
    end if;

    if tg_op = 'DELETE' or lower(coalesce(r.estado, '')) in ('cancelada', 'cancelado', 'rechazado') then accion := 'delete'; else accion := 'upsert'; end if;

    perform net.http_post(
      url := h.url,
      body := jsonb_build_object('secret', h.secret, 'accion', accion, 'cita', public.cita_a_json_calendario(r)),
      headers := jsonb_build_object('Content-Type', 'application/json'),
      timeout_milliseconds := 8000
    );
  exception when others then
    raise warning 'notificar_calendario_google: %', sqlerrm;   -- nunca debe impedir guardar la cita
  end;
  if tg_op = 'DELETE' then return old; else return new; end if;
end $$;
revoke all on function public.notificar_calendario_google() from public, anon, authenticated;

drop trigger if exists trg_calendario_google on public.appointments;
create trigger trg_calendario_google
  after insert or update or delete on public.appointments
  for each row execute function public.notificar_calendario_google();

-- Envía de una sola vez las citas FUTURAS no canceladas de un negocio (para la primera carga o para volver a sincronizar).
-- Uso (solo desde el servidor):  select public.sincronizar_calendario_google('<business_id>');
create or replace function public.sincronizar_calendario_google(p_business uuid)
returns integer language plpgsql security definer set search_path = public, net as $$
declare h record; citas jsonb; n integer;
begin
  select url, secret into h from public.calendar_hooks where business_id = p_business and activo;
  if not found then raise exception 'Este negocio no tiene calendario de Google conectado'; end if;
  select coalesce(jsonb_agg(public.cita_a_json_calendario(a) order by a.fecha, a.hora), '[]'::jsonb), count(*)
    into citas, n
    from public.appointments a
   where a.business_id = p_business
     and a.fecha >= (now() at time zone 'America/Panama')::date
     and lower(coalesce(a.estado, '')) not in ('cancelada', 'cancelado', 'rechazado');
  if n > 0 then
    perform net.http_post(
      url := h.url,
      body := jsonb_build_object('secret', h.secret, 'accion', 'lote', 'citas', citas),
      headers := jsonb_build_object('Content-Type', 'application/json'),
      timeout_milliseconds := 60000
    );
  end if;
  return n;
end $$;
revoke all on function public.sincronizar_calendario_google(uuid) from public, anon, authenticated;
