import { pool, tx } from "./db";
import { empresa } from "./empresa.config";
import { SQL_CAMBIO_PRECIO } from "./etiquetasPendientes";
import { activarPrecios } from "./precios";
import { ajustarStock, ErrorNegocio, listarMediosPago, productoPorSku } from "./repo";
import { auditar } from "./seguridad/auditoria";
import { usuarioEnCurso } from "./seguridad/contexto";
import { preciosDe, type PreciosMedio } from "./util";
import type { PrecioEtiqueta } from "@/components/Etiqueta";

// Control de stock de un local: se pickea (o se escribe) lo que hay, se compara con el sistema, se corrige y se reetiqueta.
// El local corrige su propio stock; cada correccion queda como movimiento de ajuste y en la auditoria.
const falla: (m: string) => never = (m) => { throw new ErrorNegocio(m); };
const sucOk = (s: string) => { if (!empresa.sucursales.some((x) => x.id === s)) falla("Elegí una sucursal."); };
const quien = () => usuarioEnCurso()?.nombre ?? "sistema";

export type FilaControl = {
  sku: string; tipo: string; categoria: string; nombre: string; precio: number; precios: PrecioEtiqueta[];
  stock: number; contado: number | null; diferencia: number | null; corregido: boolean;
  precioNuevo: boolean; // cambio el precio y todavia no se reetiqueto todo
  faltanEtiquetas: number; // cuantas faltan imprimir despues del cambio de precio
  cobraViejo: number | null; // precio que ESTA sucursal sigue cobrando hasta confirmar que pego las etiquetas nuevas
  preciosActuales: PrecioEtiqueta[]; // los de la etiqueta que corresponde HOY en esta sucursal (para reponer una perdida)
  diasPendiente: number;
  pendiente: boolean; // cambio el precio y falta "Ya las pegue"
  atrasada: boolean;  // hubo un control anterior y esta prenda no entro: quedo sin controlar el ciclo pasado
  urgente: boolean;   // fue una correccion: la caja YA cobra el precio nuevo y la etiqueta puesta esta mal
};

const TZ = "America/Argentina/Buenos_Aires";
// Inicio del ciclo actual (lunes 00:00 hora argentina, o dia 1 del mes). Un control abierto antes de eso ya es del ciclo pasado.
const INICIO_CICLO = `(date_trunc('${empresa.controlCiclo === "mes" ? "month" : "week"}', now() at time zone '${TZ}') at time zone '${TZ}')`;

// Cierra solo el control que quedo abierto de un ciclo anterior: arranca uno limpio y lo que no se controlo pasa a "atrasada".
async function renovarSiVencio(sucursal: string) {
  const cerrados = (await pool.query<{ id: number }>(
    `update conteos set cerrado_en = now(), cerrado_por = 'Cierre automático'
     where sucursal_id = $1 and cerrado_en is null and creado_en < ${INICIO_CICLO} returning id::int as id`, [sucursal])).rows;
  for (const { id } of cerrados) {
    const x = (await pool.query<{ prendas: number; sin_corregir: number }>(
      "select count(*)::int as prendas, count(*) filter (where corregido_en is null and contado <> sistema)::int as sin_corregir from conteo_items where conteo_id = $1", [id])).rows[0];
    await auditar("control_stock_terminado", { sucursal, conteo: id, prendas: x.prendas, sinCorregir: x.sin_corregir, automatico: true });
  }
}

export async function listarControl(sucursal: string) {
  sucOk(sucursal);
  await renovarSiVencio(sucursal);
  const abierto = (await pool.query<{ id: number; creado_en: Date; creado_por: string }>(
    "select id::int as id, creado_en, creado_por from conteos where sucursal_id = $1 and cerrado_en is null", [sucursal])).rows[0];
  const r = await pool.query<{ sku: string; tipo: string; categoria: string; nombre: string; precio: number; medios: PreciosMedio | null; stock: number; contado: number | null; sistema: number | null; corregido: boolean; cambio: boolean; impresas: number; viejo: number | null; mediosViejos: PreciosMedio | null; dias: number | null; urgente: boolean | null; atrasada: boolean }>(
    `with cambio as (${SQL_CAMBIO_PRECIO}),
     imp as (select e.sku, sum(e.cantidad)::int as n from etiquetas_impresas e join cambio c on c.sku = e.sku and e.creado_en >= c.t where e.sucursal_id = $1 group by e.sku)
     select p.sku, p.tipo, t.nombre as categoria, p.nombre, p.precio_lista as precio, p.precios_medio as medios,
       coalesce(s.cantidad, 0)::int as stock, ci.contado, ci.sistema, ci.corregido_en is not null as corregido,
       cambio.sku is not null as cambio, coalesce(imp.n, 0)::int as impresas,
       case when pp.cobra_nuevo then null else pp.lista_vieja end as viejo, pp.medios_viejos as "mediosViejos", pp.cobra_nuevo as urgente, (prev.id is not null and not exists (select 1 from conteo_items pi where pi.conteo_id = prev.id and pi.sku = p.sku)) as atrasada, floor(extract(epoch from now() - pp.creado_en) / 86400)::int as dias
     from productos p
     join tipos t on t.codigo = p.tipo
     left join stock s on s.sku = p.sku and s.sucursal_id = $1
     left join conteo_items ci on ci.sku = p.sku and ci.conteo_id = $2
     left join cambio on cambio.sku = p.sku
     left join imp on imp.sku = p.sku
     left join precios_pendientes pp on pp.sku = p.sku and pp.sucursal_id = $1 and pp.cerrado_en is null
     left join (select id from conteos where sucursal_id = $1 and cerrado_en is not null order by id desc limit 1) prev on true
     where p.activo and (coalesce(s.cantidad, 0) > 0 or ci.sku is not null or pp.sku is not null)
     order by lower(t.nombre), p.nombre_norm, p.sku`, [sucursal, abierto?.id ?? 0]);
  const medios = await listarMediosPago();
  const filas: FilaControl[] = r.rows.map((x) => {
    const hay = x.contado ?? x.stock;
    const faltan = x.cambio ? Math.max(0, hay - x.impresas) : 0;
    return {
      sku: x.sku, tipo: x.tipo, categoria: x.categoria, nombre: x.nombre, precio: x.precio, precios: preciosDe(x.precio, medios, x.medios),
      stock: x.stock, contado: x.contado, diferencia: x.contado === null ? null : x.corregido ? 0 : x.contado - (x.sistema ?? x.stock), corregido: x.corregido,
      precioNuevo: faltan > 0, faltanEtiquetas: faltan, cobraViejo: x.viejo, diasPendiente: x.dias ?? 0, pendiente: x.urgente !== null, urgente: x.urgente === true, atrasada: x.atrasada,
      preciosActuales: x.viejo === null ? preciosDe(x.precio, medios, x.medios) : preciosDe(x.viejo, medios, x.mediosViejos),
    };
  });
  const historial = (await pool.query<{ id: number; creado: Date; cerrado: Date; cerrado_por: string; prendas: number; corregidas: number }>(
    `select c.id::int as id, c.creado_en as creado, c.cerrado_en as cerrado, c.cerrado_por, count(i.sku)::int as prendas, count(i.corregido_en)::int as corregidas
     from conteos c left join conteo_items i on i.conteo_id = c.id where c.sucursal_id = $1 and c.cerrado_en is not null group by c.id order by c.id desc limit 10`, [sucursal])).rows;
  return {
    abierto: abierto ? { id: abierto.id, desde: abierto.creado_en.toISOString(), por: abierto.creado_por } : null,
    filas,
    historial: historial.map((h) => ({ id: h.id, desde: h.creado.toISOString(), hasta: h.cerrado.toISOString(), por: h.cerrado_por, prendas: h.prendas, corregidas: h.corregidas })),
  };
}

async function abrir(sucursal: string) {
  await renovarSiVencio(sucursal);
  await pool.query("insert into conteos (sucursal_id, creado_por) values ($1, $2) on conflict (sucursal_id) where cerrado_en is null do nothing", [sucursal, quien()]);
  return (await pool.query<{ id: number }>("select id::int as id from conteos where sucursal_id = $1 and cerrado_en is null", [sucursal])).rows[0].id;
}

// Pickear suma (`sumar`); escribir la cantidad la fija (`fijar`); fijar = null la saca del conteo.
export async function contar(sucursal: string, skuPedido: string, d: { sumar?: number; fijar?: number | null }) {
  sucOk(sucursal);
  const p = await productoPorSku(String(skuPedido).trim().toUpperCase());
  if (!p) return falla(`No existe la prenda ${String(skuPedido).trim().toUpperCase()}`);
  const id = await abrir(sucursal);
  if (d.fijar === null) {
    await pool.query("delete from conteo_items where conteo_id = $1 and sku = $2 and corregido_en is null", [id, p.sku]);
    return { sku: p.sku, nombre: p.nombre, contado: null, stock: p.stock[sucursal] ?? 0 };
  }
  const n = d.fijar ?? d.sumar ?? 1;
  if (!Number.isInteger(n) || n < 0 || n > 100000) falla("La cantidad tiene que ser un número entero (0 o más).");
  const stock = p.stock[sucursal] ?? 0;
  // Si la prenda ya se habia corregido en este control, se vuelve a empezar a contar.
  const r = await pool.query<{ contado: number }>(
    `insert into conteo_items (conteo_id, sku, contado, sistema, contado_por) values ($1, $2, $3, $4, $5)
     on conflict (conteo_id, sku) do update set
       contado = case when $6 then least(100000, case when conteo_items.corregido_en is null then conteo_items.contado else 0 end + excluded.contado) else excluded.contado end,
       sistema = excluded.sistema, contado_en = now(), contado_por = excluded.contado_por, corregido_en = null, corregido_por = null
     returning contado`, [id, p.sku, n, stock, quien(), d.fijar === undefined]);
  return { sku: p.sku, nombre: p.nombre, contado: r.rows[0].contado, stock };
}

// Pasa al stock las diferencias de las prendas contadas (todas, o las que se pidan). Se aplica la DIFERENCIA vista al contar,
// asi una venta hecha despues de contar no se pierde. Lo que no se conto no se toca.
export async function corregir(sucursal: string, skus?: string[] | null) {
  sucOk(sucursal);
  const pedidos = skus?.map((s) => s.trim().toUpperCase()) ?? null;
  const items = (await pool.query<{ conteo: number; sku: string; contado: number; sistema: number }>(
    `select i.conteo_id::int as conteo, i.sku, i.contado, i.sistema from conteo_items i join conteos c on c.id = i.conteo_id
     where c.sucursal_id = $1 and c.cerrado_en is null and i.corregido_en is null and ($2::text[] is null or i.sku = any($2)) order by i.sku`, [sucursal, pedidos])).rows;
  let corregidas = 0, sobran = 0, faltan = 0;
  const fallas: string[] = [];
  for (const i of items) {
    const delta = i.contado - i.sistema;
    // Primero se marca (candado contra dos correcciones a la vez); si el ajuste falla, se desmarca.
    const marca = await pool.query("update conteo_items set corregido_en = now(), corregido_por = $3 where conteo_id = $1 and sku = $2 and corregido_en is null and contado = $4 and sistema = $5", [i.conteo, i.sku, quien(), i.contado, i.sistema]);
    if (!marca.rowCount) continue;
    if (delta === 0) continue;
    try {
      const actual = (await pool.query<{ n: number }>("select coalesce(sum(cantidad), 0)::int as n from stock where sku = $1 and sucursal_id = $2", [i.sku, sucursal])).rows[0].n;
      const nueva = Math.max(0, actual + delta);
      if (nueva !== actual) await ajustarStock(i.sku, sucursal, nueva, `Control de stock: contado ${i.contado}, el sistema decía ${i.sistema}`);
      corregidas++;
      if (delta > 0) sobran += delta; else faltan += -delta;
    } catch (e) {
      await pool.query("update conteo_items set corregido_en = null, corregido_por = null where conteo_id = $1 and sku = $2", [i.conteo, i.sku]);
      fallas.push(`${i.sku}: ${e instanceof Error ? e.message : "no se pudo"}`);
    }
  }
  if (corregidas) await auditar("control_stock_corregido", { sucursal, prendas: corregidas, sobran, faltan });
  return { corregidas, sobran, faltan, fallas };
}

export async function terminar(sucursal: string) {
  sucOk(sucursal);
  return tx(async (c) => {
    const r = await c.query<{ id: number }>("update conteos set cerrado_en = now(), cerrado_por = $2 where sucursal_id = $1 and cerrado_en is null returning id::int as id", [sucursal, quien()]);
    if (!r.rows[0]) return falla("No hay un control abierto.");
    const x = (await c.query<{ prendas: number; sin_corregir: number }>(
      "select count(*)::int as prendas, count(*) filter (where corregido_en is null and contado <> sistema)::int as sin_corregir from conteo_items where conteo_id = $1", [r.rows[0].id])).rows[0];
    await auditar("control_stock_terminado", { sucursal, conteo: r.rows[0].id, prendas: x.prendas, sinCorregir: x.sin_corregir }, { db: c });
    return { prendas: x.prendas, sinCorregir: x.sin_corregir };
  });
}

// "Ya las pegue": empieza a correr el precio nuevo en esta sucursal, solo para prendas con todas sus etiquetas ya impresas.
export async function activar(sucursal: string, skus: string[]) {
  const pedidos = new Set(skus.map((s) => s.trim().toUpperCase()));
  const { filas } = await listarControl(sucursal);
  const elegidas = filas.filter((f) => pedidos.has(f.sku) && f.pendiente);
  if (!elegidas.length) return falla("Esas prendas no tienen un precio nuevo para activar.");
  const sinImprimir = elegidas.filter((f) => f.faltanEtiquetas > 0);
  if (sinImprimir.length) return falla(`Faltan imprimir etiquetas de: ${sinImprimir.slice(0, 5).map((f) => f.nombre).join(", ")}${sinImprimir.length > 5 ? "…" : ""}`);
  return activarPrecios(sucursal, elegidas.map((f) => f.sku), false);
}
