-- Etiquetas impresas: cuantas etiquetas se mandaron a imprimir de cada prenda y para que sucursal (Carga, Buscar y Etiquetas por lote).
-- Sirve para "Etiquetas por lote": saber que prendas con stock todavia no tienen etiqueta. Se anota DESPUES de que la impresora
-- (o el agente) acepto el pedido. No se edita ni se borra (como la auditoria). Aplicar ANTES de desplegar; se puede correr mas de una vez.
create table if not exists etiquetas_impresas (
  id             bigint generated always as identity primary key,
  sku            text not null references productos(sku),
  sucursal_id    text references sucursales(id),            -- para que local son (null = no se sabe)
  cantidad       integer not null check (cantidad > 0 and cantidad <= 100000),
  origen         text not null check (origen in ('carga', 'buscar', 'lote')),
  registrado_por text not null,
  usuario_id     bigint references usuarios(id),
  creado_en      timestamptz not null default now()
);
create index if not exists etiquetas_impresas_sku_idx on etiquetas_impresas (sku);
create index if not exists etiquetas_impresas_suc_sku_idx on etiquetas_impresas (sucursal_id, sku);

create or replace function proteger_etiquetas_impresas() returns trigger language plpgsql as $$
begin
  if current_setting('app.mantenimiento', true) = 'on' then return coalesce(new, old); end if;
  raise exception 'Las etiquetas impresas no se editan ni se borran';
end;
$$;
drop trigger if exists etiquetas_impresas_inmutable on etiquetas_impresas;
create trigger etiquetas_impresas_inmutable before update or delete on etiquetas_impresas
  for each row execute function proteger_etiquetas_impresas();

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'stock_web') then
    grant select, insert on etiquetas_impresas to stock_web;
    grant usage, select on all sequences in schema public to stock_web;
  end if;
end;
$$;
