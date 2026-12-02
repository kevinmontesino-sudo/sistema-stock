import type { PoolClient } from "pg";
import { pool, tx, type Db } from "./db";
import { ErrorNegocio } from "./repo";
import { auditar } from "./seguridad/auditoria";
import { usuarioEnCurso } from "./seguridad/contexto";
import type { PreciosMedio } from "./util";

// Aumento de precios por porcentaje (toda la ropa o una categoria). Se guarda como estaba cada prenda para poder deshacer.
// No cambia ventas hechas, notas de credito, deudas de clientes ni promos de precio fijo.
const falla: (m: string) => never = (m) => { throw new ErrorNegocio(m); };
export const REDONDEOS = [1, 100, 500] as const;

export type DatosAumento = { pct: number; tipo?: string | null; redondeo: number; antesDe?: string | null };
type Fila = { sku: string; tipo: string; nombre: string; nombre_norm: string; lista: number; medios: PreciosMedio | null; stock: number; entra: boolean; pendiente: boolean };
const FECHA = /^\d{4}-\d{2}-\d{2}$/;
export type Cambio = Fila & { nueva: number; mediosNuevos: PreciosMedio | null };

function validar(d: DatosAumento) {
  if (!Number.isFinite(d.pct) || d.pct <= 0 || d.pct > 200) falla("El porcentaje tiene que ser mayor a 0 y hasta 200.");
  if (!(REDONDEOS as readonly number[]).includes(d.redondeo)) falla("Redondeo inválido.");
  if (d.antesDe && (!FECHA.test(d.antesDe) || Number.isNaN(Date.parse(d.antesDe)))) falla("Fecha inválida.");
}

// Calcula el precio nuevo de cada prenda. Redondea al multiplo elegido, nunca por debajo del precio de antes. La base no permite dos
// prendas normales activas con la misma categoria, nombre y precio: si el redondeo las junta, la mas cara sube un escalon mas.
async function calcular(db: Db, d: DatosAumento, bloquear = false): Promise<Cambio[]> {
  validar(d);
  const tipo = (d.tipo ?? "").trim().toUpperCase() || null;
  const r = await db.query<Fila>(
    `select p.sku, p.tipo, p.nombre, p.nombre_norm, p.precio_lista as lista, p.precios_medio as medios,
       coalesce((select sum(s.cantidad) from stock s where s.sku = p.sku), 0)::int as stock,
       ($2::date is null or p.creado_en < ($2::date)::timestamp at time zone 'America/Argentina/Buenos_Aires') as entra,
       exists (select 1 from precios_pendientes pp where pp.sku = p.sku and pp.cerrado_en is null) as pendiente
     from productos p where p.activo and ($1::text is null or p.tipo = $1)
     order by p.tipo, p.nombre_norm, p.precio_lista, p.sku ${bloquear ? "for update of p" : ""}`, [tipo, d.antesDe || null]);
  const subir = (n: number) => Math.max(n, Math.round((n * (100 + d.pct)) / 100 / d.redondeo) * d.redondeo);
  const ultimo = new Map<string, number>();
  // Precios de las que quedan igual: una que sube no puede caer justo en uno de ellos (misma categoria y nombre).
  const fijos = new Set(r.rows.filter((x) => !x.medios && !(x.entra && !x.pendiente)).map((x) => `${x.tipo}|${x.nombre_norm}|${x.lista}`));
  return r.rows.map((x) => {
    // Quedan igual: las cargadas despues de la fecha elegida y las que todavia tienen un aumento sin reetiquetar.
    const sube = x.entra && !x.pendiente;
    let nueva = sube ? subir(x.lista) : x.lista;
    if (!x.medios) {
      const k = `${x.tipo}|${x.nombre_norm}`;
      const previo = ultimo.get(k);
      if (sube && previo !== undefined && nueva <= previo) nueva = previo + d.redondeo;
      while (sube && fijos.has(`${k}|${nueva}`)) nueva += d.redondeo;
      if (sube) ultimo.set(k, nueva);
    }
    const mediosNuevos = x.medios && sube ? Object.fromEntries(Object.entries(x.medios).map(([m, v]) => [m, v === x.lista ? nueva : Math.min(nueva, subir(v as number))])) as PreciosMedio : x.medios;
    return { ...x, nueva, mediosNuevos };
  });
}

export async function vistaAumento(d: DatosAumento) {
  const todas = await calcular(pool, d);
  const c = todas.filter((x) => x.nueva !== x.lista);
  const conStock = c.filter((x) => x.stock > 0);
  return {
    prendas: c.length, sinActivar: todas.filter((x) => x.entra && x.pendiente).length, conStock: conStock.length, unidades: conStock.reduce((s, x) => s + x.stock, 0),
    ejemplos: [...conStock].sort((a, b) => b.stock - a.stock).slice(0, 12).map((x) => ({ sku: x.sku, nombre: x.nombre, antes: x.lista, despues: x.nueva, efectivoAntes: x.medios?.efectivo ?? null, efectivoDespues: x.mediosNuevos?.efectivo ?? null })),
  };
}

const poner = (c: PoolClient, sku: string, lista: number, medios: PreciosMedio | null) =>
  c.query("update productos set precio_lista = $2, precios_medio = $3 where sku = $1", [sku, lista, medios ? JSON.stringify(medios) : null]);

// `esperadas` = las prendas que mostro la vista previa: si en el medio cambio algo, no se aplica.
export async function aplicarAumento(d: DatosAumento, esperadas: number) {
  return tx(async (c) => {
    await c.query("select pg_advisory_xact_lock(hashtext('cambio-precios'))");
    if ((await c.query("select 1 from cambios_precio where creado_en > now() - interval '2 minutes' and deshecho_en is null")).rowCount) {
      return falla("Recién se aplicó un aumento. Esperá dos minutos y revisalo antes de aplicar otro.");
    }
    const cambios = (await calcular(c, d, true)).filter((x) => x.nueva !== x.lista);
    if (!cambios.length) return falla("No hay ninguna prenda para aumentar.");
    if (cambios.length !== esperadas) return falla("Cambió la lista de prendas desde la vista previa. Mirala de nuevo antes de aplicar.");
    const u = usuarioEnCurso();
    const id = (await c.query<{ id: number }>(
      "insert into cambios_precio (pct, tipo, redondeo, productos, hecho_por, usuario_id, antes_de) values ($1, $2, $3, $4, $5, $6, $7) returning id::int as id",
      [d.pct, (d.tipo ?? "").trim().toUpperCase() || null, d.redondeo, cambios.length, u?.nombre ?? "sistema", u?.id ?? null, d.antesDe || null])).rows[0].id;
    // De la mas cara a la mas barata: asi ninguna choca con otra que todavia no se actualizo.
    for (const x of [...cambios].sort((a, b) => b.lista - a.lista)) {
      await poner(c, x.sku, x.nueva, x.mediosNuevos);
      await c.query("insert into cambio_precio_items (cambio_id, sku, lista_antes, lista_despues, medios_antes, medios_despues) values ($1, $2, $3, $4, $5, $6)",
        [id, x.sku, x.lista, x.nueva, x.medios ? JSON.stringify(x.medios) : null, x.mediosNuevos ? JSON.stringify(x.mediosNuevos) : null]);
    }
    // Cada sucursal que tiene la prenda (o la tiene en camino) sigue cobrando el precio viejo hasta que reetiqueta.
    await c.query(
      `insert into precios_pendientes (cambio_id, sku, sucursal_id, lista_vieja, medios_viejos)
       select $1, i.sku, d.suc, i.lista_antes, i.medios_antes from cambio_precio_items i
       join (select sku, sucursal_id as suc from stock where cantidad > 0
             union select sku, hasta from traslados where estado = 'en_camino') d on d.sku = i.sku
       where i.cambio_id = $1`, [id]);
    await auditar("aumento_precios", { id, pct: d.pct, tipo: d.tipo || "toda la ropa", antesDe: d.antesDe || null, redondeo: d.redondeo, prendas: cambios.length }, { db: c });
    return { id, prendas: cambios.length };
  });
}

// Solo se deshace el ultimo aumento vigente. Las prendas a las que despues se les cambio el precio a mano se dejan como estan.
export async function deshacerAumento(id: number) {
  return tx(async (c) => {
    await c.query("select pg_advisory_xact_lock(hashtext('cambio-precios'))");
    const ultimo = (await c.query<{ id: number }>("select id::int as id from cambios_precio where deshecho_en is null order by id desc limit 1")).rows[0];
    if (!ultimo || ultimo.id !== id) return falla("Solo se puede deshacer el último aumento.");
    const items = (await c.query<{ sku: string; antes: number; despues: number; medios: PreciosMedio | null }>(
      "select sku, lista_antes as antes, lista_despues as despues, medios_antes as medios from cambio_precio_items where cambio_id = $1 order by lista_antes, sku", [id])).rows;
    let vueltas = 0;
    const sinTocar: string[] = [];
    for (const x of items) {
      const hoy = (await c.query<{ lista: number }>("select precio_lista as lista from productos where sku = $1 for update", [x.sku])).rows[0];
      if (!hoy || hoy.lista !== x.despues) { sinTocar.push(x.sku); continue; }
      await c.query("savepoint una");
      try { await poner(c, x.sku, x.antes, x.medios); vueltas++; }
      catch { await c.query("rollback to savepoint una"); sinTocar.push(x.sku); }
    }
    await c.query("update precios_pendientes set cerrado_en = now(), cerrado_por = $2, motivo = 'deshecho' where cambio_id = $1 and cerrado_en is null", [id, usuarioEnCurso()?.nombre ?? "sistema"]);
    await c.query("update cambios_precio set deshecho_en = now(), deshecho_por = $2 where id = $1", [id, usuarioEnCurso()?.nombre ?? "sistema"]);
    await auditar("aumento_deshecho", { id, prendas: vueltas, sinTocar: sinTocar.length }, { db: c });
    return { prendas: vueltas, sinTocar };
  });
}

export async function historialAumentos() {
  const r = await pool.query<{ id: number; creado: Date; pct: number; categoria: string | null; redondeo: number; productos: number; por: string; deshecho: Date | null; antes_de: string | null; dias: number }>(
    `select c.id::int as id, c.creado_en as creado, c.pct::float8 as pct, t.nombre as categoria, c.redondeo, c.productos, c.hecho_por as por, c.deshecho_en as deshecho,
       c.antes_de::text as antes_de, floor(extract(epoch from now() - c.creado_en) / 86400)::int as dias
     from cambios_precio c left join tipos t on t.codigo = c.tipo order by c.id desc limit 20`);
  const av = await pool.query<{ cambio: number; sucursal: string; total: number; faltan: number }>(
    `select cambio_id::int as cambio, sucursal_id as sucursal, count(*)::int as total, count(*) filter (where cerrado_en is null)::int as faltan
     from precios_pendientes group by 1, 2 order by 2`);
  return r.rows.map((x) => ({
    ...x, creado: x.creado.toISOString(), deshecho: x.deshecho?.toISOString() ?? null,
    avance: av.rows.filter((a) => a.cambio === x.id).map((a) => ({ sucursal: a.sucursal, total: a.total, faltan: a.faltan })),
  }));
}

// Activa el precio nuevo en una sucursal. Sin `forzado` solo para las prendas que se pasan (el control de stock comprueba que ya esten
// impresas las etiquetas); `forzado` es la oficina activando todo lo que falta de esa sucursal.
export async function activarPrecios(sucursal: string, skus: string[] | null, forzado: boolean) {
  if (!skus && !forzado) return falla("Elegí las prendas.");
  const r = await pool.query<{ sku: string }>(
    `update precios_pendientes set cerrado_en = now(), cerrado_por = $3, motivo = $4
     where sucursal_id = $1 and cerrado_en is null and ($2::text[] is null or sku = any($2)) returning sku`,
    [sucursal, skus, usuarioEnCurso()?.nombre ?? "sistema", forzado ? "forzado" : "reetiquetado"]);
  if (r.rowCount) await auditar(forzado ? "precio_nuevo_forzado" : "precio_nuevo_activado", { sucursal, prendas: r.rowCount, skus: r.rows.slice(0, 50).map((x) => x.sku) });
  return { prendas: r.rowCount ?? 0 };
}
