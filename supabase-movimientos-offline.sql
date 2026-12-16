-- Durable, idempotent entry point for product scans queued by the browser.
-- The existing registrar_movimiento(text, integer) remains the source of stock logic.

create table if not exists public.solicitudes_movimiento_idempotentes (
  usuario_id uuid not null,
  solicitud_id uuid not null,
  codigo text not null,
  cantidad integer not null,
  respuesta jsonb,
  creado_en timestamptz not null default now(),
  primary key (usuario_id, solicitud_id),
  check (length(btrim(codigo)) between 1 and 100),
  check (cantidad between -999999 and 999999 and cantidad <> 0)
);

alter table public.solicitudes_movimiento_idempotentes enable row level security;
revoke all on public.solicitudes_movimiento_idempotentes from public, anon, authenticated;
drop policy if exists solicitudes_movimiento_idempotentes_select on public.solicitudes_movimiento_idempotentes;
drop policy if exists solicitudes_movimiento_idempotentes_insert on public.solicitudes_movimiento_idempotentes;
drop policy if exists solicitudes_movimiento_idempotentes_update on public.solicitudes_movimiento_idempotentes;

create or replace function public.registrar_movimiento_idempotente(
  p_codigo text,
  p_cantidad integer,
  p_solicitud_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_usuario_id uuid := auth.uid();
  v_solicitud public.solicitudes_movimiento_idempotentes%rowtype;
  v_respuesta jsonb;
  v_codigo text;
begin
  if v_usuario_id is null then
    raise exception 'Se requiere una sesion iniciada.';
  end if;
  v_codigo := btrim(p_codigo);
  if p_solicitud_id is null then
    raise exception 'El identificador de solicitud no es valido.';
  end if;
  if v_codigo is null or length(v_codigo) not between 1 and 100 then
    raise exception 'El codigo del movimiento no es valido: %', coalesce(v_codigo, '<nulo>');
  end if;
  if p_cantidad is null or p_cantidad not between -999999 and 999999 or p_cantidad = 0 then
    raise exception 'La cantidad del movimiento no es valida: %', coalesce(p_cantidad::text, '<nula>');
  end if;

  insert into public.solicitudes_movimiento_idempotentes (
    usuario_id, solicitud_id, codigo, cantidad
  ) values (
    v_usuario_id, p_solicitud_id, v_codigo, p_cantidad
  )
  on conflict (usuario_id, solicitud_id) do nothing;

  select *
  into v_solicitud
  from public.solicitudes_movimiento_idempotentes
  where usuario_id = v_usuario_id and solicitud_id = p_solicitud_id
  for update;

  if v_solicitud.codigo <> v_codigo or v_solicitud.cantidad <> p_cantidad then
    raise exception 'El identificador ya fue usado para otro movimiento.';
  end if;
  if v_solicitud.respuesta is not null then
    return v_solicitud.respuesta;
  end if;

  select to_jsonb(public.registrar_movimiento(v_codigo, p_cantidad))
  into v_respuesta;

  if v_respuesta is null or jsonb_typeof(v_respuesta) <> 'object' then
    raise exception 'La funcion de inventario devolvio una respuesta no valida.';
  end if;

  update public.solicitudes_movimiento_idempotentes
  set respuesta = v_respuesta
  where usuario_id = v_usuario_id and solicitud_id = p_solicitud_id;

  return v_respuesta;
end;
$$;

revoke all on function public.registrar_movimiento_idempotente(text, integer, uuid) from public, anon, authenticated;
grant execute on function public.registrar_movimiento_idempotente(text, integer, uuid) to authenticated;
