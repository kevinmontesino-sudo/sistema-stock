import type { PoolClient } from "pg";
import { pool, tx, type Db } from "./db";
import { ErrorNegocio } from "./repo";
import { auditar } from "./seguridad/auditoria";
import { usuarioEnCurso } from "./seguridad/contexto";
import type { PreciosMedio } from "./util";

// Cambios de precio (porcentaje, sumar pesos o precio a mano), de prendas elegidas o de toda la ropa. Se guarda como estaba cada prenda para poder
// deshacer, y cada sucursal sigue cobrando el precio de su etiqueta hasta que reetiqueta (precios_pendientes).
// No cambia ventas hechas, notas de credito, deudas de clientes ni promos de precio fijo.
const falla: (m: string) => never = (m) => { throw new ErrorNegocio(m); };
export const REDONDEOS = [1, 100, 500] as const;
export const MAX_SELECCION = 300;

export type Modo = "porcentaje" | "monto" | "precio";
export type Regla = { modo: Modo; valor: number; redondeo: number };
// Que prendas: una lista de codigos, o toda la ropa (con categoria y/o "cargada antes del"), que es solo de la oficina.
export type Seleccion = { skus?: string[] | null; todo?: boolean; tipo?: string | null; antesDe?: string | null };
export type Origen = "oficina" | "deposito" | "carga" | "buscar" | "api";
export type DatosAumento = { pct: number; tipo?: string | null; redondeo: number; antesDe?: string | null };
type Fila = { sku: string; tipo: string; nombre: string; nombre_norm: string; lista: number; medios: PreciosMedio | null; stock: number; entra: boolean };
export type Cambio = Fila & { nueva: number; mediosNuevos: PreciosMedio | null };
const FECHA = /^\d{4}-\d{2}-\d{2}$/;

function validar(sel: Seleccion, r: Regla) {
  if (r.modo !== "porcentaje" && r.modo !== "monto" && r.modo !== "precio") falla("Elegí cómo cambiar el precio.");
  if (r.modo === "porcentaje" && (!Number.isFinite(r.valor) || r.valor <= 0 || r.valor > 200)) falla("El porcentaje tiene que ser mayor a 0 y hasta 200.");
  if (r.modo !== "porcentaje" && (!Number.isInteger(r.valor) || r.valor <= 0 || r.valor > 10_000_000)) falla("Poné el monto en pesos, sin centavos.");
  if (!(REDONDEOS as readonly number[]).includes(r.redondeo)) falla("Redondeo inválido.");
  if (!sel.todo && !(sel.skus?.length)) falla("Elegí las prendas.");
  if (sel.antesDe && (!FECHA.test(sel.antesDe) || Number.isNaN(Date.parse(sel.antesDe)))) falla("Fecha inválida.");
}

// Calcula el precio nuevo. El porcentaje y la suma redondean al multiplo elegido; "precio" pone exactamente ese numero. La base no
// permite dos prendas normales activas con la misma categoria, nombre y precio: al subir, si quedan iguales, una sube un escalon mas.
async function calcular(db: Db, sel: Seleccion, regla: Regla, bloquear = false): Promise<Cambio[]> {
  validar(sel, regla);
  const skus = sel.todo ? null : [...new Set(sel.skus!.map((x) => String(x).trim().toUpperCase()))];
  const tipo = sel.todo ? (sel.tipo ?? "").trim().toUpperCase() || null : null;
  const antes = sel.todo ? sel.antesDe || null : null;
  const elegida = `($1::text[] is null or p.sku = any($1)) and ($2::text is null or p.tipo = $2) and ($3::date is null or p.creado_en < ($3::date)::timestamp at time zone 'America/Argentina/Buenos_Aires')`;
  const r = await db.query<Fila>(
    `select p.sku, p.tipo, p.nombre, p.nombre_norm, p.precio_lista as lista, p.precios_medio as medios,
       coalesce((select sum(s.cantidad) from stock s where s.sku = p.sku), 0)::int as stock, (${elegida}) as entra
     from productos p
     where p.activo and (p.tipo, p.nombre_norm) in (select p.tipo, p.nombre_norm from productos p where p.activo and ${elegida})
     order by p.tipo, p.nombre_norm, p.precio_lista, p.sku ${bloquear ? "for update of p" : ""}`, [skus, tipo, antes]);
  if (skus) {
    const hay = new Set(r.rows.filter((x) => x.entra).map((x) => x.sku));
    const faltan = skus.filter((x) => !hay.has(x));
    if (faltan.length) falla(`No existe o está dada de baja: ${faltan.slice(0, 5).join(", ")}`);
  }
  const redondear = (n: number) => Math.round(n / regla.redondeo) * regla.redondeo;
  const mover = (v: number, lista: number) => regla.modo === "porcentaje" ? Math.max(v, redondear((v * (100 + regla.valor)) / 100))
    : regla.modo === "monto" ? Math.max(v, redondear(v + regla.valor))
    : v === lista ? regla.valor : Math.round((v * regla.valor) / lista);
  const k = (x: Fila) => `${x.tipo}|${x.nombre_norm}`;
  const fijos = new Set(r.rows.filter((x) => !x.medios && !x.entra).map((x) => `${k(x)}|${x.lista}`));
  const ultimo = new Map<string, number>();
  return r.rows.filter((x) => x.entra).map((x) => {
    let nueva = mover(x.lista, x.lista);
    if (!x.medios) {
      const previo = ultimo.get(k(x));
      if (regla.modo === "precio") {
        if (previo === nueva || fijos.has(`${k(x)}|${nueva}`)) falla(`Quedarían dos «${x.nombre}» con el mismo precio. Usá otro número o unificá las prendas.`);
      } else {
        const paso = regla.redondeo;
        while ((previo !== undefined && nueva <= previo) || fijos.has(`${k(x)}|${nueva}`)) nueva += paso;
      }
      ultimo.set(k(x), nueva);
    }
    const mediosNuevos = x.medios ? Object.fromEntries(Object.entries(x.medios).map(([m, v]) => [m, v === x.lista ? nueva : Math.min(nueva, mover(v as number, x.lista))])) as PreciosMedio : null;
    return { ...x, nueva, mediosNuevos };
  });
}
const cambia = (x: Cambio) => x.nueva !== x.lista || JSON.stringify(x.mediosNuevos) !== JSON.stringify(x.medios);

export async function vistaCambio(sel: Seleccion, regla: Regla) {
  const c = (await calcular(pool, sel, regla)).filter(cambia);
  const conStock = c.filter((x) => x.stock > 0);
  return {
    prendas: c.length, conStock: conStock.length, unidades: conStock.reduce((s, x) => s + x.stock, 0),
    ejemplos: [...c].sort((a, b) => b.stock - a.stock).slice(0, 40).map((x) => ({ sku: x.sku, nombre: x.nombre, antes: x.lista, despues: x.nueva, efectivoAntes: x.medios?.efectivo ?? null, efectivoDespues: x.mediosNuevos?.efectivo ?? null })),
  };
}

const poner = (c: PoolClient, sku: string, lista: number, medios: PreciosMedio | null) =>
  c.query("update productos set precio_lista = $2, precios_medio = $3 where sku = $1", [sku, lista, medios ? JSON.stringify(medios) : null]);

type Item = { sku: string; lista: number; medios: PreciosMedio | null; nueva: number; mediosNuevos: PreciosMedio | null };
// El corazon: cambia los precios y deja pendiente de reetiquetar cada sucursal que tiene la prenda (o la tiene en camino). `con` permite
// decir donde habia mercaderia ANTES de una carga (a quien recibe mercaderia nueva ya etiquetada no se le deja pendiente).
export async function registrarCambio(c: PoolClient, items: Item[], meta: { modo: Modo; valor: number; redondeo: number; tipo?: string | null; antesDe?: string | null; origen: Origen; quien?: string }, con?: { sku: string; suc: string }[]) {
  const u = usuarioEnCurso();
  await c.query("select pg_advisory_xact_lock(hashtext('cambio-precios'))");
  const id = (await c.query<{ id: number }>(
    `insert into cambios_precio (modo, pct, monto, tipo, redondeo, productos, hecho_por, usuario_id, antes_de, origen) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id::int as id`,
    [meta.modo, meta.modo === "porcentaje" ? meta.valor : null, meta.modo === "porcentaje" ? null : meta.valor, meta.tipo || null, meta.redondeo, items.length, meta.quien ?? u?.nombre ?? "sistema", u?.id ?? null, meta.antesDe || null, meta.origen])).rows[0].id;
  const donde = con ?? (await c.query<{ sku: string; suc: string }>(
    `select sku, sucursal_id as suc from stock where cantidad > 0 and sku = any($1)
     union select sku, hasta from traslados where estado = 'en_camino' and sku = any($1)`, [items.map((x) => x.sku)])).rows;
  // Al subir: de la mas cara a la mas barata (y al bajar al reves), para que ninguna choque con otra que todavia no se actualizo.
  const orden = [...items.filter((x) => x.nueva >= x.lista).sort((a, b) => b.lista - a.lista), ...items.filter((x) => x.nueva < x.lista).sort((a, b) => a.lista - b.lista)];
  for (const x of orden) {
    try { await poner(c, x.sku, x.nueva, x.mediosNuevos); }
    catch (e) { if ((e as { code?: string }).code === "23505") return falla(`Ya hay otra prenda igual (${x.sku}) con ese precio.`); throw e; }
    await c.query("insert into cambio_precio_items (cambio_id, sku, lista_antes, lista_despues, medios_antes, medios_despues) values ($1, $2, $3, $4, $5, $6)",
      [id, x.sku, x.lista, x.nueva, x.medios ? JSON.stringify(x.medios) : null, x.mediosNuevos ? JSON.stringify(x.mediosNuevos) : null]);
    const sucs = donde.filter((d) => d.sku === x.sku).map((d) => d.suc);
    // Si la sucursal ya tenia un pendiente, se queda con ESE precio viejo (es el de la etiqueta que sigue puesta). Salvo que venga de
    // una correccion (cobra_nuevo): ahi la caja ya cobraba el corregido, y ese es el que sigue cobrando hasta que reetiquete.
    if (sucs.length) await c.query(
      `insert into precios_pendientes (cambio_id, sku, sucursal_id, lista_vieja, medios_viejos) select $1, $2, unnest($3::text[]), $4, $5
       on conflict (sku, sucursal_id) where cerrado_en is null do update
       set cambio_id = excluded.cambio_id, lista_vieja = excluded.lista_vieja, medios_viejos = excluded.medios_viejos, cobra_nuevo = false
       where precios_pendientes.cobra_nuevo`, [id, x.sku, sucs, x.lista, x.medios ? JSON.stringify(x.medios) : null]);
  }
  await cerrarLosQueCoinciden(c, items.map((x) => x.sku));
  await auditar("cambio_precios", { id, modo: meta.modo, valor: meta.valor, origen: meta.origen, prendas: items.length, items: items.slice(0, 100).map((x) => ({ sku: x.sku, antes: x.lista, despues: x.nueva })) }, { db: c });
  return { id, prendas: items.length };
}
// Si el precio volvio al de la etiqueta puesta, no hay nada que reetiquetar.
const cerrarLosQueCoinciden = (c: PoolClient, skus: string[]) => c.query(
  `update precios_pendientes pp set cerrado_en = now(), cerrado_por = 'sistema', motivo = 'deshecho' from productos p
   where p.sku = pp.sku and pp.cerrado_en is null and pp.sku = any($1) and p.precio_lista = pp.lista_vieja and p.precios_medio is not distinct from pp.medios_viejos`, [skus]);

// `esperadas` = las prendas que mostro la vista previa: si en el medio cambio algo, no se aplica.
export async function aplicarCambio(sel: Seleccion, regla: Regla, esperadas: number, origen: Origen, quien?: string) {
  return tx(async (c) => {
    await c.query("select pg_advisory_xact_lock(hashtext('cambio-precios'))");
    if (sel.todo && (await c.query("select 1 from cambios_precio where creado_en > now() - interval '2 minutes' and deshecho_en is null and productos > 1 and origen = 'oficina'")).rowCount) {
      return falla("Recién se aplicó un aumento. Esperá dos minutos y revisalo antes de aplicar otro.");
    }
    const cambios = (await calcular(c, sel, regla, true)).filter(cambia);
    if (!cambios.length) return falla("No hay ninguna prenda para cambiar.");
    if (cambios.length !== esperadas) return falla("Cambió la lista de prendas desde la vista previa. Mirala de nuevo antes de aplicar.");
    return registrarCambio(c, cambios, { ...regla, tipo: sel.todo ? (sel.tipo ?? "").trim().toUpperCase() : null, antesDe: sel.todo ? sel.antesDe : null, origen, quien });
  });
}

// Atajos del aumento general de la oficina (porcentaje a toda la ropa).
const general = (d: DatosAumento): [Seleccion, Regla] => [{ todo: true, tipo: d.tipo, antesDe: d.antesDe }, { modo: "porcentaje", valor: d.pct, redondeo: d.redondeo }];
export const vistaAumento = async (d: DatosAumento) => vistaCambio(...general(d));
export const aplicarAumento = async (d: DatosAumento, esperadas: number) => aplicarCambio(...general(d), esperadas, "oficina");

// Deshacer un cambio. Las prendas a las que despues se les volvio a cambiar el precio se dejan como estan.
export async function deshacerAumento(id: number) {
  return tx(async (c) => {
    await c.query("select pg_advisory_xact_lock(hashtext('cambio-precios'))");
    if (!(await c.query("select 1 from cambios_precio where id = $1 and deshecho_en is null", [id])).rowCount) return falla("Ese cambio no existe o ya se deshizo.");
    const items = (await c.query<{ sku: string; antes: number; despues: number; medios: PreciosMedio | null }>(
      "select sku, lista_antes as antes, lista_despues as despues, medios_antes as medios from cambio_precio_items where cambio_id = $1 order by lista_antes, sku", [id])).rows;
    let vueltas = 0;
    const sinTocar: string[] = [];
    for (const x of items) {
      const hoy = (await c.query<{ lista: number }>("select precio_lista as lista from productos where sku = $1 for update", [x.sku])).rows[0];
      const posterior = (await c.query("select 1 from cambio_precio_items i join cambios_precio k on k.id = i.cambio_id where i.sku = $1 and i.cambio_id > $2 and k.deshecho_en is null", [x.sku, id])).rowCount;
      if (!hoy || hoy.lista !== x.despues || posterior) { sinTocar.push(x.sku); continue; }
      await c.query("savepoint una");
      try { await poner(c, x.sku, x.antes, x.medios); vueltas++; }
      catch { await c.query("rollback to savepoint una"); sinTocar.push(x.sku); }
    }
    await cerrarLosQueCoinciden(c, items.map((x) => x.sku));
    await c.query("update cambios_precio set deshecho_en = now(), deshecho_por = $2 where id = $1", [id, usuarioEnCurso()?.nombre ?? "sistema"]);
    await auditar("aumento_deshecho", { id, prendas: vueltas, sinTocar: sinTocar.length }, { db: c });
    return { prendas: vueltas, sinTocar };
  });
}

// Busqueda para elegir prendas (nombre, codigo o categoria).
export async function buscarParaPrecio(q: string, tipo: string) {
  const palabras = String(q).trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[%_\\]/g, "").split(/\s+/).filter(Boolean).slice(0, 8);
  const t = String(tipo).trim().toUpperCase();
  if (!palabras.length && !t) return [];
  const r = await pool.query<{ sku: string; nombre: string; precio: number; efectivo: number | null; stock: number; pendiente: boolean }>(
    `select p.sku, p.nombre, p.precio_lista as precio, (p.precios_medio->>'efectivo')::int as efectivo,
       coalesce((select sum(s.cantidad) from stock s where s.sku = p.sku), 0)::int as stock,
       exists (select 1 from precios_pendientes pp where pp.sku = p.sku and pp.cerrado_en is null) as pendiente
     from productos p where p.activo and ($2 = '' or p.tipo = $2)
       and not exists (select 1 from unnest($1::text[]) w where p.nombre_norm not like '%' || w || '%' and lower(p.sku) not like '%' || w || '%')
     order by p.nombre_norm, p.precio_lista, p.sku limit ${MAX_SELECCION}`, [palabras, t]);
  return r.rows;
}

// Cuanto falta reetiquetar en cada sucursal (para la oficina y el Deposito).
export async function pendientesPorSucursal() {
  const r = await pool.query<{ sucursal: string; faltan: number; dias: number; urgentes: number }>(
    `select sucursal_id as sucursal, count(*)::int as faltan, floor(extract(epoch from now() - min(creado_en)) / 86400)::int as dias,
       count(*) filter (where cobra_nuevo)::int as urgentes
     from precios_pendientes where cerrado_en is null group by 1 order by 1`);
  return r.rows;
}

export async function historialAumentos() {
  const r = await pool.query<{ id: number; creado: Date; pct: number | null; modo: Modo; monto: number | null; origen: string; categoria: string | null; redondeo: number; productos: number; por: string; deshecho: Date | null; antes_de: string | null; primera: string | null }>(
    `select c.id::int as id, c.creado_en as creado, c.pct::float8 as pct, c.modo, c.monto, c.origen,
       (select p.nombre from cambio_precio_items i join productos p on p.sku = i.sku where i.cambio_id = c.id order by p.nombre limit 1) as primera, t.nombre as categoria, c.redondeo, c.productos, c.hecho_por as por, c.deshecho_en as deshecho,
       c.antes_de::text as antes_de
     from cambios_precio c left join tipos t on t.codigo = c.tipo order by c.id desc limit 30`);
  return r.rows.map((x) => ({ ...x, creado: x.creado.toISOString(), deshecho: x.deshecho?.toISOString() ?? null }));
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
