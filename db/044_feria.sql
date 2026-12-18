-- FERIA: un producto "de feria" a $2.500 (mismo precio con cualquier medio de pago, sin stock) y la promo "cada 5 a $10.000".
-- Es una NxM comun: lleva 5, paga 4 (4 x 2.500 = 10.000). Se repite por cada tanda: 13 unidades = 2 tandas ($20.000) + 3 sueltas ($7.500).
-- El codigo FER000001 es fijo (ver empresa.feria). Sin stock: no entra en inventario ni controles. Se puede correr mas de una vez.
insert into tipos (codigo, nombre) select 'FER', 'Feria' where not exists (select 1 from tipos where codigo = 'FER');
insert into contadores_sku (tipo) select 'FER' where not exists (select 1 from contadores_sku where tipo = 'FER');
insert into productos (sku, tipo, nombre, nombre_norm, precio_lista, precios_medio)
select 'FER000001', 'FER', 'Producto de feria', 'producto de feria', 2500, '{"efectivo":2500,"transferencia":2500,"tarjeta":2500}'::jsonb
 where not exists (select 1 from productos where sku = 'FER000001');
-- Vale en todos los locales, sin fecha de fin real (las ferias vuelven): se apaga desde Oficina > Promos.
insert into promos (nombre, tipo, n, m, sucursales, tipos, desde, hasta, descuento_efectivo, sin_cambio, skus)
select 'Feria: 5 por $10.000', 'nxm', 5, 4, '{}', '{}', date '2026-12-18', date '2030-12-31', true, true, array['FER000001']
 where not exists (select 1 from promos where nombre = 'Feria: 5 por $10.000');
