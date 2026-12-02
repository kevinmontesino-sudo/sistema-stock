import { type Db, pool } from "./db";
import { empresa } from "./empresa.config";
import { SQL_CAMBIO_PRECIO } from "./etiquetasPendientes";
import { ErrorNegocio, listarMediosPago } from "./repo";
import { usuarioEnCurso } from "./seguridad/contexto";
import { preciosDe, type PreciosMedio } from "./util";
import type { PrecioEtiqueta } from "@/components/Etiqueta";

// Etiquetas impresas (migracion 034): se anota cuantas etiquetas de cada prenda se mandaron a imprimir y para que sucursal.
// Con eso "Etiquetas por lote" sabe que prendas con stock todavia no tienen etiqueta.

export type OrigenEtiquetas = "carga" | "buscar" | "lote" | "control";
export const ORIGENES_ETIQUETAS: OrigenEtiquetas[] = ["carga", "buscar", "lote", "control"];
export const MAX_FILAS_LOTE = 2000;

const SUCURSALES = new Set(empresa.sucursales.map((s) => s.id));

// Anota etiquetas ya enviadas a la impresora. Junta las filas iguales (misma prenda y sucursal) y saltea los codigos que no
// existen (por ejemplo las etiquetas de prueba de la Carga). Devuelve cuantas etiquetas quedaron anotadas.
export async function registrarEtiquetas(origen: OrigenEtiquetas, filas: { sku: string; sucursalId: string | null; cantidad: number }[], db: Db = pool) {
  if (!ORIGENES_ETIQUETAS.includes(origen)) throw new ErrorNegocio("Origen de etiquetas inválido.");
  if (filas.length > 5000) throw new ErrorNegocio("Demasiadas etiquetas en un solo pedido.");
  const juntas = new Map<string, { sku: string; suc: string | null; n: number }>();
  for (const f of filas) {
    const sku = String(f.sku ?? "").trim().toUpperCase();
    const suc = f.sucursalId || null;
    const n = Math.trunc(Number(f.cantidad));
    if (!sku || sku.length > 40 || !(n > 0)) continue;
    if (suc && !SUCURSALES.has(suc)) throw new ErrorNegocio("Sucursal inexistente.");
    const k = `${suc ?? ""}|${sku}`;
    const j = juntas.get(k);
    if (j) j.n += n;
    else juntas.set(k, { sku, suc, n });
  }
  const lista = [...juntas.values()].filter((j) => j.n <= 100000);
  if (lista.length === 0) return { etiquetas: 0 };
  const u = usuarioEnCurso();
  const r = await db.query<{ n: number }>(
    `with nuevas as (
       insert into etiquetas_impresas (sku, sucursal_id, cantidad, origen, registrado_por, usuario_id)
       select f.sku, f.suc, f.n, $4, $5, $6
       from unnest($1::text[], $2::text[], $3::int[]) as f(sku, suc, n)
       join productos p on p.sku = f.sku
       returning cantidad)
     select coalesce(sum(cantidad), 0)::int as n from nuevas`,
    [lista.map((j) => j.sku), lista.map((j) => j.suc), lista.map((j) => j.n), origen, u?.nombre ?? "sistema", u?.id ?? null],
  );
  return { etiquetas: r.rows[0].n };
}

export type FilaLote = {
  sku: string; tipo: string; nombre: string; precio: number; precios: PrecioEtiqueta[];
  stock: number; impresas: number;
};

// Prendas de una sucursal para imprimir etiquetas por lote. "Sin etiquetar" = con stock y menos etiquetas impresas (para esa
// sucursal) que el stock actual, o nunca impresas. Devuelve hasta MAX_FILAS_LOTE filas y el total que cumple el filtro.
export async function paraEtiquetar(f: { sucursalId: string; tipo?: string; soloConStock: boolean; soloSinEtiquetar: boolean }, db: Db = pool) {
  if (!SUCURSALES.has(f.sucursalId)) throw new ErrorNegocio("Elegí una sucursal.");
  const params: unknown[] = [f.sucursalId];
  const cond = ["p.activo"];
  const tipo = (f.tipo ?? "").trim().toUpperCase();
  if (tipo) {
    if (!/^[A-Z0-9]{3}$/.test(tipo)) throw new ErrorNegocio("Categoría inválida.");
    params.push(tipo);
    cond.push(`p.tipo = $${params.length}`);
  }
  if (f.soloConStock || f.soloSinEtiquetar) cond.push("coalesce(s.cantidad, 0) > 0");
  if (f.soloSinEtiquetar) cond.push("coalesce(i.n, 0) < coalesce(s.cantidad, 0)");
  params.push(MAX_FILAS_LOTE);
  const r = await db.query<{ sku: string; tipo: string; nombre: string; precio: number; preciosMedio: PreciosMedio | null; stock: number; impresas: number; total: number }>(
    // Despues de un aumento, las etiquetas impresas antes no cuentan: la prenda vuelve a aparecer como "sin etiquetar".
    `with cambio as (${SQL_CAMBIO_PRECIO}),
     i as (select e.sku, sum(e.cantidad)::int as n from etiquetas_impresas e left join cambio c on c.sku = e.sku
           where e.sucursal_id = $1 and (c.t is null or e.creado_en >= c.t) group by e.sku)
     select p.sku, p.tipo, p.nombre, p.precio_lista as precio, p.precios_medio as "preciosMedio",
       coalesce(s.cantidad, 0)::int as stock, coalesce(i.n, 0)::int as impresas, count(*) over ()::int as total
     from productos p
     left join stock s on s.sku = p.sku and s.sucursal_id = $1
     left join i on i.sku = p.sku
     where ${cond.join(" and ")}
     order by p.tipo, p.nombre_norm, p.sku
     limit $${params.length}`,
    params,
  );
  const medios = await listarMediosPago();
  const filas: FilaLote[] = r.rows.map((x) => ({
    sku: x.sku, tipo: x.tipo, nombre: x.nombre, precio: x.precio, precios: preciosDe(x.precio, medios, x.preciosMedio),
    stock: x.stock, impresas: x.impresas,
  }));
  return { filas, total: r.rows[0]?.total ?? 0 };
}
