import { pool, tx } from "./db";
import { empresa } from "./empresa.config";
import { ErrorNegocio } from "./repo";
import { auditar } from "./seguridad/auditoria";
import { usuarioEnCurso } from "./seguridad/contexto";
import { ES_CODIGO_VENTA, NO_ANULADA, nombreSucursal } from "./util";

// Agregar el vendedor DESPUES a una venta que se cobro sin vendedor (comisiones anotadas en papel), o compartirla con un segundo vendedor
// (mitad y mitad). La venta original no se toca: queda en venta_vendedor / venta_compartida y en la auditoria. Lo cargado a mano se puede
// corregir; el vendedor puesto al cobrar no se cambia.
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
  const r = await pool.query<{ codigo: string; fecha: Date; total: number; prendas: string; vendedor: string | null; por: string | null; libre: boolean; mayorista: boolean; compartido: string | null }>(
    `select v.codigo, v.creado_en as fecha, v.total,
       (select string_agg(i.cantidad || ' ' || i.nombre, ', ' order by i.id) from venta_items i where i.venta_id = v.id) as prendas,
       coalesce(v.vendedor_nombre, vv.vendedor_nombre) as vendedor, vv.asignado_por as por,
       v.vendedor_id is null and v.cliente_mayorista_id is null as libre, v.cliente_mayorista_id is not null as mayorista, vc.vendedor_nombre as compartido
     from ventas v left join venta_vendedor vv on vv.venta_id = v.id left join venta_compartida vc on vc.venta_id = v.id
     where v.sucursal_id = $1 and ${NO_ANULADA}
       and case when $3 = '' then v.creado_en >= ($2::date)::timestamp at time zone '${TZ}' and v.creado_en < ($2::date + 1)::timestamp at time zone '${TZ}'
           else v.creado_en >= now() - interval '90 days' and (
             v.codigo ilike '%' || $3 || '%' or v.total = $4::int
             or exists (select 1 from venta_items i where i.venta_id = v.id and (i.nombre ilike '%' || $3 || '%' or i.sku ilike '%' || $3 || '%'))) end
     order by v.creado_en desc limit 200`, [sucursal, q ? "2000-01-01" : dia, q, monto]);
  return r.rows.map((x) => ({ ...x, fecha: x.fecha.toISOString() }));
}

type Vend = { id: number; nombre: string; suc: string };
async function vendedorActivo(id: number | null): Promise<Vend | null> {
  if (id === null) return null;
  const v = (await pool.query<Vend>("select id::int as id, nombre, sucursal_id as suc from vendedores where id = $1 and activo", [id])).rows[0];
  return v ?? falla("Ese vendedor no está activo. Elegí otro.");
}

async function ventaParaComision(c: Pick<typeof pool, "query">, cod: string, soloSucursal: string | null) {
  const v = (await c.query<{ id: number; suc: string; vendedor: number | null; mayorista: number | null; total: number; anulada: boolean; aMano: number | null }>(
    `select v.id::int as id, v.sucursal_id as suc, v.vendedor_id::int as vendedor, v.cliente_mayorista_id as mayorista, v.total,
       exists (select 1 from ventas_anuladas a where a.venta_id = v.id) as anulada, vv.vendedor_id::int as "aMano"
     from ventas v left join venta_vendedor vv on vv.venta_id = v.id where v.codigo = $1 for update of v`, [cod])).rows[0];
  if (!v) return falla(`No existe la venta ${cod}`);
  if (soloSucursal && v.suc !== soloSucursal) return falla(`La venta ${cod} es de ${nombreSucursal(v.suc)}.`);
  if (v.anulada) return falla(`La venta ${cod} está anulada.`);
  if (v.mayorista !== null) return falla(`La venta ${cod} es de un cliente mayorista: comisiona cuando paga.`);
  return v;
}

const DATOS = "(venta_id, vendedor_id, vendedor_nombre, vendedor_sucursal_id, asignado_por, usuario_id) values ($1, $2, $3, $4, $5, $6)";
const REEMPLAZAR = `on conflict (venta_id) do update set vendedor_id = excluded.vendedor_id, vendedor_nombre = excluded.vendedor_nombre,
  vendedor_sucursal_id = excluded.vendedor_sucursal_id, asignado_en = now(), asignado_por = excluded.asignado_por, usuario_id = excluded.usuario_id`;

// `vendedorId` = quien vendio (puede faltar si todas las ventas ya tienen vendedor y solo se comparten). `compartidoId` = el segundo.
export async function asignarVendedor(codigos: string[], vendedorId: number | null, soloSucursal: string | null, compartidoId: number | null = null) {
  const cods = [...new Set(codigos.map((c) => String(c).trim().toUpperCase()))].filter((c) => ES_CODIGO_VENTA.test(c));
  if (!cods.length || cods.length > 200) falla("Elegí las ventas.");
  const vend = await vendedorActivo(vendedorId);
  const otro = await vendedorActivo(compartidoId);
  if (!vend && !otro) falla("Elegí el vendedor.");
  if (vend && otro && vend.id === otro.id) falla("Para compartir elegí dos vendedores distintos.");
  const u = usuarioEnCurso();
  const quien = [u?.nombre ?? "sistema", u?.id ?? null];
  return tx(async (c) => {
    let total = 0;
    for (const cod of cods) {
      const v = await ventaParaComision(c, cod, soloSucursal);
      if (v.vendedor !== null) {
        if (!otro) return falla(`La venta ${cod} ya tiene vendedor desde que se cobró. Solo se puede compartir.`);
        if (vend && vend.id !== v.vendedor) return falla(`La venta ${cod} ya tiene otro vendedor desde que se cobró: no se cambia. Elegí solo con quién se comparte.`);
        if (otro.id === v.vendedor) return falla(`La venta ${cod} ya es de ${otro.nombre}: elegí a la otra persona para compartir.`);
      } else {
        if (!vend && v.aMano === null) return falla(`La venta ${cod} no tiene vendedor: elegí quién vendió.`);
        if (otro && !vend && v.aMano === otro.id) return falla(`La venta ${cod} ya es de ${otro.nombre}: elegí a la otra persona para compartir.`);
        if (vend) {
          await c.query(`insert into venta_vendedor ${DATOS} ${REEMPLAZAR}`, [v.id, vend.id, vend.nombre, vend.suc, ...quien]);
          if (!otro) await c.query("delete from venta_compartida where venta_id = $1", [v.id]);
        }
      }
      if (otro) await c.query(`insert into venta_compartida ${DATOS} ${REEMPLAZAR}`, [v.id, otro.id, otro.nombre, otro.suc, ...quien]);
      await auditar("comision_agregada", { venta: cod, total: v.total, vendedor: vend?.nombre ?? null, vendedorId: vend?.id ?? null, compartidaCon: otro?.nombre ?? null, compartidaConId: otro?.id ?? null }, { db: c });
      total += v.total;
    }
    return { ventas: cods.length, total, vendedor: vend?.nombre ?? null, compartido: otro?.nombre ?? null };
  });
}

export async function quitarCompartida(codigo: string, soloSucursal: string | null) {
  const cod = String(codigo).trim().toUpperCase();
  if (!ES_CODIGO_VENTA.test(cod)) falla("Elegí la venta.");
  return tx(async (c) => {
    const v = await ventaParaComision(c, cod, soloSucursal);
    const r = await c.query<{ nombre: string }>("delete from venta_compartida where venta_id = $1 returning vendedor_nombre as nombre", [v.id]);
    if (!r.rows[0]) return falla("Esa venta no está compartida.");
    await auditar("comision_compartida_quitada", { venta: cod, total: v.total, era: r.rows[0].nombre }, { db: c });
    return { quitado: r.rows[0].nombre };
  });
}
