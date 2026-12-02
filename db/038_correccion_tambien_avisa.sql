-- Una correccion de precio ("corre ya") tambien tiene que avisar a los locales que tienen la prenda etiquetada: el pendiente queda abierto
-- para reetiquetar, pero la caja ya cobra el precio nuevo (cobra_nuevo). Aplicar ANTES de desplegar; se puede correr mas de una vez.
alter table precios_pendientes add column if not exists cobra_nuevo boolean not null default false;

create or replace function pendiente_viaja_con_traslado() returns trigger language plpgsql as $$
begin
  insert into precios_pendientes (cambio_id, sku, sucursal_id, lista_vieja, medios_viejos, cobra_nuevo)
  select p.cambio_id, p.sku, new.hasta, p.lista_vieja, p.medios_viejos, p.cobra_nuevo
  from precios_pendientes p where p.sku = new.sku and p.sucursal_id = new.desde and p.cerrado_en is null
  on conflict (sku, sucursal_id) where cerrado_en is null do nothing;
  return new;
end;
$$;
