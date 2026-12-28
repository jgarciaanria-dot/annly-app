-- Mensajes de temporada (fin de año, etc.) en la agenda pública.
-- Interruptor por negocio (encendido por defecto) que se maneja en Perfil.
alter table public.businesses add column if not exists mensajes_temporada boolean not null default true;

-- ¿La agenda pública puede mostrarlos? (interruptor encendido, negocio activo y cuenta no suspendida)
create or replace function public.mensajes_temporada_activos(p_business uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((
    select b.mensajes_temporada
       and coalesce(b.activo, true)
       and not public.negocio_suspendido(b.id)
    from businesses b where b.id = p_business
  ), false);
$$;
grant execute on function public.mensajes_temporada_activos(uuid) to anon, authenticated;
