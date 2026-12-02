// "Etiqueta vieja": despues de un aumento (o de deshacerlo) las etiquetas impresas antes ya no valen. Este SQL da, por prenda,
// desde cuando cuentan las etiquetas de una sucursal ($1 = sucursal). Si el aumento se deshizo y no se llego a reetiquetar, no cuenta.
export const SQL_CAMBIO_PRECIO = `
  select ci.sku, max(coalesce(c.deshecho_en, c.creado_en)) as t
  from cambio_precio_items ci join cambios_precio c on c.id = ci.cambio_id
  where c.deshecho_en is null
     or exists (select 1 from etiquetas_impresas e where e.sku = ci.sku and e.sucursal_id = $1 and e.creado_en between c.creado_en and c.deshecho_en)
  group by ci.sku`;
