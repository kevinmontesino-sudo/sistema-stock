import { pool, tx } from "./db";
import { empresa } from "./empresa.config";
import { ErrorNegocio } from "./repo";
import { auditar } from "./seguridad/auditoria";
import { usuarioEnCurso } from "./seguridad/contexto";
import { ES_CODIGO_VENTA, NO_ANULADA, nombreSucursal } from "./util";

// Agregar el vendedor DESPUES a una venta que se cobro sin vendedor (comisiones anotadas en papel). La venta original no se toca:
// queda en venta_vendedor y en la auditoria. Si se cargo a mano, se puede corregir; el vendedor puesto al cobrar no se cambia.
const falla: (m: string) => never = (m) => { throw new ErrorNegocio(m); };
const TZ = "America/Argentina/Buenos_Aires";
const FECHA = /^\d{4}-\d{2}-\d{2}$/;

// Las ventas de un dia, o las que coinciden con la busqueda (ticket, prenda, codigo de prenda o total) en los ultimos 90 dias.
// Se muestran todas; `libre` = se le puede poner (o corregir) el vendedor a mano.
export async function ventasParaVendedor(sucursal: string, dia: string, busqueda?: string) {
  if (!empresa.sucursales.some((s) => s.id === sucursal)) falla("Elegí una sucursal.");
  const q = String(busqueda ?? "").trim().slice(0, 60).replace(/[%_\\]/g, "");
  if (!q && !FECHA.test(dia)) falla("Elegí el día.");
  const monto = /^\$?\s*\d{1,3}(\.?\d{3})*$/.test(q) ? Number(q.replace(/\D/g, "")) : null;
  const r = await pool.query<{ codigo: string; fecha: Date; total: number; prendas: string; vendedor: string | null; por: string | null; libre: boolean; mayorista: boolean }>(
    `select v.codigo, v.creado_en as fecha, v.total,
       (select string_agg(i.cantidad || ' ' || i.nombre, ', ' order by i.id) from venta_items i where i.venta_id = v.id) as prendas,
       coalesce(v.vendedor_nombre, vv.vendedor_nombre) as vendedor, vv.asignado_por as por,
       v.vendedor_id is null and v.cliente_mayorista_id is null as libre, v.cliente_mayorista_id is not null as mayorista
     from ventas v left join venta_vendedor vv on vv.venta_id = v.id
     where v.sucursal_id = $1 and ${NO_ANULADA}
       and case when $3 = '' then v.creado_en >= ($2::date)::timestamp at time zone '${TZ}' and v.creado_en < ($2::date + 1)::timestamp at time zone '${TZ}'
           else v.creado_en >= now() - interval '90 days' and (
             v.codigo ilike '%' || $3 || '%' or v.total = $4::int
             or exists (select 1 from venta_items i where i.venta_id = v.id and (i.nombre ilike '%' || $3 || '%' or i.sku ilike '%' || $3 || '%'))) end
     order by v.creado_en desc limit 200`, [sucursal, q ? "2000-01-01" : dia, q, monto]);
  return r.rows.map((x) => ({ ...x, fecha: x.fecha.toISOString() }));
}

export async function asignarVendedor(codigos: string[], vendedorId: number, soloSucursal: string | null) {
  const cods = [...new Set(codigos.map((c) => String(c).trim().toUpperCase()))].filter((c) => ES_CODIGO_VENTA.test(c));
  if (!cods.length || cods.length > 200) falla("Elegí las ventas.");
  const vend = (await pool.query<{ id: number; nombre: string; suc: string }>("select id::int as id, nombre, sucursal_id as suc from vendedores where id = $1 and activo", [vendedorId])).rows[0];
  if (!vend) return falla("Elegí el vendedor.");
  const u = usuarioEnCurso();
  return tx(async (c) => {
    let total = 0;
    for (const cod of cods) {
      const v = (await c.query<{ id: number; suc: string; vendedor: number | null; mayorista: number | null; total: number; anulada: boolean }>(
        "select id::int as id, sucursal_id as suc, vendedor_id as vendedor, cliente_mayorista_id as mayorista, total, exists (select 1 from ventas_anuladas a where a.venta_id = ventas.id) as anulada from ventas where codigo = $1", [cod])).rows[0];
      if (!v) return falla(`No existe la venta ${cod}`);
      if (soloSucursal && v.suc !== soloSucursal) return falla(`La venta ${cod} es de ${nombreSucursal(v.suc)}.`);
      if (v.anulada) return falla(`La venta ${cod} está anulada.`);
      if (v.vendedor !== null) return falla(`La venta ${cod} ya tiene vendedor desde que se cobró.`);
      if (v.mayorista !== null) return falla(`La venta ${cod} es de un cliente mayorista: comisiona cuando paga.`);
      await c.query(
        `insert into venta_vendedor (venta_id, vendedor_id, vendedor_nombre, vendedor_sucursal_id, asignado_por, usuario_id) values ($1, $2, $3, $4, $5, $6)
         on conflict (venta_id) do update set vendedor_id = excluded.vendedor_id, vendedor_nombre = excluded.vendedor_nombre,
           vendedor_sucursal_id = excluded.vendedor_sucursal_id, asignado_en = now(), asignado_por = excluded.asignado_por, usuario_id = excluded.usuario_id`,
        [v.id, vend.id, vend.nombre, vend.suc, u?.nombre ?? "sistema", u?.id ?? null]);
      await auditar("comision_agregada", { venta: cod, total: v.total, vendedor: vend.nombre, vendedorId: vend.id }, { db: c });
      total += v.total;
    }
    return { ventas: cods.length, total, vendedor: vend.nombre };
  });
}
