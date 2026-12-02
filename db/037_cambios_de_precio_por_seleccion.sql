-- Cambios de precio por seleccion (porcentaje, sumar pesos o precio a mano), desde Deposito, Oficina, Carga o la API. Todos usan el mismo
-- registro: cada sucursal sigue cobrando el precio de su etiqueta hasta reetiquetar. Aplicar ANTES de desplegar; se puede correr mas de una vez.
alter table cambios_precio alter column pct drop not null;
alter table cambios_precio drop constraint if exists cambios_precio_pct_check;
alter table cambios_precio add column if not exists modo   text not null default 'porcentaje' check (modo in ('porcentaje', 'monto', 'precio'));
alter table cambios_precio add column if not exists monto  integer;                 -- pesos sumados o precio puesto
alter table cambios_precio add column if not exists origen text not null default 'oficina' check (origen in ('oficina', 'deposito', 'carga', 'buscar', 'api'));

-- Llave de la API que solo puede ver y cambiar precios.
alter table tokens_api drop constraint if exists tokens_api_alcance_check;
alter table tokens_api add constraint tokens_api_alcance_check check (alcance in ('informes', 'promos', 'stock', 'precios'));
