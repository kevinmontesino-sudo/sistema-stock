-- El precio nuevo de un aumento corre en cada sucursal recien cuando reetiquetan y confirman. Mientras tanto esa sucursal cobra el viejo.
-- Ademas el aumento se puede limitar a la ropa cargada antes de una fecha. Aplicar ANTES de desplegar; se puede correr mas de una vez.
alter table cambios_precio add column if not exists antes_de date;

create table if not exists precios_pendientes (
  id            bigint generated always as identity primary key,
  cambio_id     bigint not null references cambios_precio(id),
  sku           text not null references productos(sku),
  sucursal_id   text not null references sucursales(id),
  lista_vieja   integer not null,        -- lo que dice la etiqueta puesta en esa sucursal (y lo que se cobra ahi hasta activar)
  medios_viejos jsonb,
  creado_en     timestamptz not null default now(),
  cerrado_en    timestamptz,             -- cuando empezo a correr el precio nuevo (o se anulo el pendiente)
  cerrado_por   text,
  motivo        text check (motivo in ('reetiquetado', 'forzado', 'deshecho', 'precio_a_mano'))
);
create unique index if not exists precios_pendientes_abierto_idx on precios_pendientes (sku, sucursal_id) where cerrado_en is null;
create index if not exists precios_pendientes_cambio_idx on precios_pendientes (cambio_id);

-- Si se manda mercaderia desde una sucursal que todavia tiene etiquetas viejas, las etiquetas viajan con la prenda: la sucursal que
-- recibe tambien queda pendiente para esa prenda.
create or replace function pendiente_viaja_con_traslado() returns trigger language plpgsql as $$
begin
  insert into precios_pendientes (cambio_id, sku, sucursal_id, lista_vieja, medios_viejos)
  select p.cambio_id, p.sku, new.hasta, p.lista_vieja, p.medios_viejos
  from precios_pendientes p where p.sku = new.sku and p.sucursal_id = new.desde and p.cerrado_en is null
  on conflict (sku, sucursal_id) where cerrado_en is null do nothing;
  return new;
end;
$$;
drop trigger if exists traslados_pendiente_precio on traslados;
create trigger traslados_pendiente_precio after insert on traslados for each row execute function pendiente_viaja_con_traslado();

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'stock_web') then
    grant select, insert, update on precios_pendientes to stock_web;
    grant usage, select on all sequences in schema public to stock_web;
  end if;
end;
$$;
