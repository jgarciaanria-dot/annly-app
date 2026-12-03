-- =========================================================
-- Agenda de la profesional: citas completadas e indicador de ingresos
--
-- Lo que la profesional marca como completado en su agenda personal (mi-agenda.html)
-- para su indicador de ingresos. Es SU registro: vive aparte y NO modifica
-- appointments, ni Finanzas, ni los cierres del negocio (cierres_profesional /
-- cierres_negocio). El panel del negocio no lo lee.
--
-- Solo la Edge Function agenda-profesional (service_role) lee y escribe aquí:
-- RLS activado y sin políticas → la llave pública no puede ver ni tocar nada.
-- Idempotente: se puede correr de nuevo sin error.
-- =========================================================

create table if not exists public.agenda_prof_registros (
  id              uuid primary key default gen_random_uuid(),
  business_id     uuid not null references public.businesses(id) on delete cascade,
  employee_id     uuid not null references public.employees(id) on delete cascade,
  appointment_id  uuid not null references public.appointments(id) on delete cascade,
  fecha           date not null,
  resultado       text not null check (resultado in ('atendida', 'no_vino', 'cancelada')),
  monto_servicio  numeric(10,2) not null default 0 check (monto_servicio >= 0),
  propina         numeric(10,2) not null default 0 check (propina >= 0),
  metodo          text check (metodo in ('efectivo', 'yappy', 'tarjeta', 'transferencia')),
  comision_pct    numeric(5,2) not null default 0,
  comision_monto  numeric(10,2) not null default 0,
  nota            text,
  creado_en       timestamptz not null default now(),
  actualizado_en  timestamptz not null default now(),
  unique (appointment_id)
);
create index if not exists agenda_prof_registros_emp_fecha on public.agenda_prof_registros (employee_id, fecha);

create table if not exists public.agenda_prof_dias (
  id              uuid primary key default gen_random_uuid(),
  business_id     uuid not null references public.businesses(id) on delete cascade,
  employee_id     uuid not null references public.employees(id) on delete cascade,
  fecha           date not null,
  citas_total     int not null default 0,
  atendidas       int not null default 0,
  no_vino         int not null default 0,
  total_servicios numeric(10,2) not null default 0,
  total_propinas  numeric(10,2) not null default 0,
  total_comision  numeric(10,2) not null default 0,
  cerrado_en      timestamptz not null default now(),
  unique (employee_id, fecha)
);

alter table public.agenda_prof_registros enable row level security;
alter table public.agenda_prof_dias enable row level security;
