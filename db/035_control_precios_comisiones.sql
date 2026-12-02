-- Control de stock por local, aumento de precios por porcentaje (con deshacer) y vendedor agregado despues a ventas sin vendedor.
-- Aplicar ANTES de desplegar (despues de la 034); se puede correr mas de una vez.

-- Control de stock: un control abierto por sucursal; se puede dejar a medias y seguir. Los terminados quedan como historial.
create table if not exists conteos (
  id           bigint generated always as identity primary key,
  sucursal_id  text not null references sucursales(id),
  creado_en    timestamptz not null default now(),
  creado_por   text not null,
  cerrado_en   timestamptz,
  cerrado_por  text
);
create unique index if not exists conteos_abierto_idx on conteos (sucursal_id) where cerrado_en is null;

create table if not exists conteo_items (
  conteo_id    bigint not null references conteos(id) on delete cascade,
  sku          text not null references productos(sku),
  contado      integer not null check (contado >= 0 and contado <= 100000),
  sistema      integer not null,              -- lo que decia el sistema cuando se conto (para corregir sin pisar ventas posteriores)
  contado_en   timestamptz not null default now(),
  contado_por  text not null,
  corregido_en timestamptz,                   -- cuando se paso la diferencia al stock
  corregido_por text,
  primary key (conteo_id, sku)
);

-- Aumentos de precios: queda quien, cuanto y los precios de antes (para poder deshacer).
create table if not exists cambios_precio (
  id           bigint generated always as identity primary key,
  creado_en    timestamptz not null default now(),
  pct          numeric(6,2) not null check (pct > 0),
  tipo         text,                           -- categoria (null = toda la ropa)
  redondeo     integer not null,
  productos    integer not null,
  hecho_por    text not null,
  usuario_id   bigint references usuarios(id),
  deshecho_en  timestamptz,
  deshecho_por text
);
create table if not exists cambio_precio_items (
  cambio_id     bigint not null references cambios_precio(id),
  sku           text not null references productos(sku),
  lista_antes   integer not null,
  lista_despues integer not null,
  medios_antes  jsonb,
  medios_despues jsonb,
  primary key (cambio_id, sku)
);
create index if not exists cambio_precio_items_sku_idx on cambio_precio_items (sku);

-- Vendedor agregado DESPUES a una venta que se cobro sin vendedor (comisiones anotadas en papel). La venta original no se toca.
create table if not exists venta_vendedor (
  venta_id             bigint primary key references ventas(id),
  vendedor_id          bigint not null references vendedores(id),
  vendedor_nombre      text not null,
  vendedor_sucursal_id text not null references sucursales(id),
  asignado_en          timestamptz not null default now(),
  asignado_por         text not null,
  usuario_id           bigint references usuarios(id)
);

-- Las etiquetas tambien se imprimen desde el control de stock.
alter table etiquetas_impresas drop constraint if exists etiquetas_impresas_origen_check;
alter table etiquetas_impresas add constraint etiquetas_impresas_origen_check check (origen in ('carga', 'buscar', 'lote', 'control'));

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'stock_web') then
    grant select, insert, update, delete on conteos, conteo_items, venta_vendedor to stock_web;
    grant select, insert, update on cambios_precio to stock_web;
    grant select, insert on cambio_precio_items to stock_web;
    grant usage, select on all sequences in schema public to stock_web;
  end if;
end;
$$;
