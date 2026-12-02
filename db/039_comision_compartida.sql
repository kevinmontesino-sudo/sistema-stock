-- Comision compartida: segundo vendedor de una venta (mitad y mitad). La venta original no se toca. Aplicar ANTES de desplegar;
-- se puede correr mas de una vez.
create table if not exists venta_compartida (
  venta_id             bigint primary key references ventas(id),
  vendedor_id          bigint not null references vendedores(id),
  vendedor_nombre      text not null,
  vendedor_sucursal_id text not null references sucursales(id),
  asignado_en          timestamptz not null default now(),
  asignado_por         text not null,
  usuario_id           bigint references usuarios(id)
);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'stock_web') then
    grant select, insert, update, delete on venta_compartida to stock_web;
  end if;
end;
$$;
