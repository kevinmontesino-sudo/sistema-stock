import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { DEPOSITO, empresa } from "./empresa.config";
import { type Db, pool, tx } from "./db";
import { usuarioEnCurso } from "./seguridad/contexto";
import { aplicaManual, descuentoEspecial, esManualNxm, mediosParaPromo, mejorPromoConManuales, precioConManual, promosParaMedios, TOPE_PCT, valeConMedios, type Promo } from "./promos";
import { auditar } from "./seguridad/auditoria";
import { registrarCambio } from "./precios";
import { anotarAnulacion, anotarVentaACuenta, cobrosCuentasDelDia, prepararVentaACuenta } from "./cuentas";
import { cobrosGiftCards } from "./giftcards";
import { docenasAAbrir, esDelPackSolo, esItemPack, FACTOR_PACK, MAX_PACKS, MOTIVO_DOCENA, PACK, PREFIJO_PACK, repartirPack, sumarPacks } from "./pack";
import {
  capitalizar, nombreSucursal, normalizar, tipoDesdeNombre, totalReparto,
  calcularPagos, precioEn, mediosDelCarrito, NO_ANULADA, precioDeMedio, DIAS_DEVOLUCION, DIAS_DEVOLUCION_REGALO, enPlazoDeCambio, nombreVale, ES_CODIGO_VENTA, type MedioPago, type NotaCredito, type VentaDevolvible, type VentaListada, type PagoEntrada, type Producto, type Reparto, type Tipo, type Traslado,
} from "./util";

// Error esperado: se le muestra el mensaje al usuario.
export class ErrorNegocio extends Error {}
const falla = (m: string): never => {
  throw new ErrorNegocio(m);
};

const STOCK_FERIA = 9999;
const esFeria = (sku: string) => sku === empresa.feria.sku;

const SELECT_PRODUCTO = `
  select p.sku, p.tipo, p.nombre, p.precio_lista as precio, p.precios_medio as "preciosMedio", p.foto_url as foto, p.creado_en as creado,
    (select max(c.creado_en) from cargas c where c.sku = p.sku) as "ultimoIngreso",
    coalesce((select jsonb_object_agg(x.hasta, x.n) from (
      select t.hasta, sum(t.cantidad - t.cantidad_recibida)::int as n from traslados t
      where t.sku = p.sku and t.estado = 'en_camino' group by t.hasta) x), '{}'::jsonb) as "enCamino",
    coalesce(jsonb_object_agg(s.sucursal_id, s.cantidad) filter (where s.sucursal_id is not null), '{}'::jsonb) as stock,
    coalesce((select jsonb_object_agg(pp.sucursal_id, jsonb_build_object('precio', pp.lista_vieja, 'preciosMedio', pp.medios_viejos))
      from precios_pendientes pp where pp.sku = p.sku and pp.cerrado_en is null and not pp.cobra_nuevo), '{}'::jsonb) as viejos
  from productos p left join stock s on s.sku = p.sku`;

type Fila = Omit<Producto, "creado" | "ultimoIngreso"> & { creado: Date; ultimoIngreso: Date | null };
const aProducto = (f: Fila): Producto => ({
  ...f,
  // El producto de feria no tiene stock: la caja lo ve siempre disponible en los locales.
  stock: f.sku === empresa.feria.sku ? Object.fromEntries(empresa.sucursales.map((s) => [s.id, STOCK_FERIA])) : f.stock,
  creado: new Date(f.creado).toISOString(),
  ultimoIngreso: new Date(f.ultimoIngreso ?? f.creado).toISOString(),
});

export async function listar(
  f: { q?: string; sucursalConStock?: string; sku?: string; limite?: number } = {},
  db: Db = pool,
): Promise<Producto[]> {
  const params: unknown[] = [];
  const cond = ["p.activo"];
  if (f.sku) {
    params.push(f.sku.trim().toUpperCase());
    cond.push(`p.sku = $${params.length}`);
  }
  for (const t of normalizar(f.q ?? "").replace(/[%_\\]/g, "").split(" ").filter(Boolean)) {
    params.push(`%${t}%`);
    // Un numero de 4 o mas cifras tambien busca por precio de lista ("17500" encuentra las prendas de $17.500).
    const precio = /^\d{4,8}$/.test(t) ? ` or p.precio_lista = ${Number(t)}` : "";
    cond.push(`(p.nombre_norm like $${params.length} or lower(p.sku) like $${params.length}${precio})`);
  }
  if (f.sucursalConStock) {
    // Puede ser una sola sucursal o varias separadas por coma (el deposito vende tambien con el stock de San Lorenzo).
    params.push(f.sucursalConStock.split(",").map((x) => x.trim()).filter(Boolean));
    params.push(empresa.feria.sku);
    cond.push(`(p.sku = $${params.length} or exists (select 1 from stock x where x.sku = p.sku and x.sucursal_id = any($${params.length - 1}::text[]) and x.cantidad > 0))`);
  }
  params.push(f.limite ?? 100);
  const r = await db.query<Fila>(
    `${SELECT_PRODUCTO} where ${cond.join(" and ")} group by p.sku order by p.creado_en desc limit $${params.length}`,
    params,
  );
  return r.rows.map(aProducto);
}

export async function productoPorSku(sku: string, db: Db = pool) {
  return (await listar({ sku, limite: 1 }, db))[0];
}

export async function listarTipos(db: Db = pool): Promise<Tipo[]> {
  const r = await db.query<Tipo>(
    `select t.codigo, t.nombre, t.alias, count(p.sku) filter (where p.activo)::int as usos
     from tipos t left join productos p on p.tipo = t.codigo
     group by t.codigo, t.nombre, t.alias order by usos desc, t.nombre`,
  );
  return r.rows;
}

// Codigo de 3 letras para una categoria nueva: GAB para "Gabardina". Si ya esta usado, prueba otras combinaciones.
function proponerCodigo(usados: Set<string>, normalizado: string) {
  const letras = normalizado.replace(/[^a-z]/g, "").toUpperCase().slice(0, 8).padEnd(3, "X");
  for (let a = 0; a < letras.length; a++)
    for (let b = a + 1; b < letras.length; b++)
      for (let c = b + 1; c < letras.length; c++) {
        const cod = letras[a] + letras[b] + letras[c];
        if (!usados.has(cod)) return cod;
      }
  for (let n = 1; n < 100; n++) {
    const cod = letras.slice(0, 2) + String.fromCharCode(64 + (n % 26 || 26));
    if (!usados.has(cod)) return cod;
  }
  return falla("No se pudo generar un código para esa categoría. Probá con otro nombre.");
}

// Busca la categoria por nombre o alias; si no existe, la crea (o solo la propone, para la vista previa).
async function resolverTipo(db: Db, categoria: string, crear: boolean) {
  const k = normalizar(categoria);
  if (!k) return { codigo: "OTR", nombre: "Otro", nuevo: false };
  if (k.length > 40) falla("El nombre de la categoría es demasiado largo");
  if (k.replace(/[^a-z]/g, "").length < 2) falla("La categoría tiene que tener al menos 2 letras");
  const r = await db.query<{ codigo: string; nombre: string; alias: string[] }>("select codigo, nombre, alias from tipos");
  const sing = k.replace(/(es|s)$/, "");
  const hit = r.rows.find((t) => normalizar(t.nombre) === k || t.alias.includes(k) || t.alias.includes(sing));
  if (hit) return { codigo: hit.codigo, nombre: hit.nombre, nuevo: false };
  const codigo = proponerCodigo(new Set(r.rows.map((t) => t.codigo)), k);
  const nombre = capitalizar(categoria);
  if (crear) {
    const alias = k.includes(" ") ? [k] : [k, k + "s"];
    await db.query("insert into tipos (codigo, nombre, alias) values ($1, $2, $3)", [codigo, nombre, alias]);
    await db.query("insert into contadores_sku (tipo) values ($1)", [codigo]);
  }
  return { codigo, nombre, nuevo: true };
}

export async function vistaPrevia(a: { categoria: string; nombre: string; precio: number; unico?: boolean; efectivoUnico?: number }) {
  const t = await resolverTipo(pool, a.categoria, false);
  // Misma regla que cargar(): una prenda unica solo se reconoce si coincide tambien el precio de efectivo escrito a mano (sin efectivo todavia, no se compara).
  const k = normalizar(a.nombre);
  const buscaUnico = a.unico === true;
  const ex = buscaUnico && !(Number.isInteger(a.efectivoUnico) && (a.efectivoUnico ?? 0) > 0)
    ? { rows: [] as { sku: string; total: number; ultimo: Date | null }[] }
    : await pool.query<{ sku: string; total: number; ultimo: Date | null }>(
      `select p.sku, coalesce(sum(s.cantidad), 0)::int as total, (select max(c.creado_en) from cargas c where c.sku = p.sku) as ultimo
       from productos p left join stock s on s.sku = p.sku
       where p.activo and p.tipo = $1 and p.nombre_norm = $2 and p.precio_lista = $3
         and ${buscaUnico ? "p.precios_medio is not null and (p.precios_medio->>'efectivo')::int = $4" : "p.precios_medio is null and $4::int is null"}
       group by p.sku order by p.sku limit 1`,
      [t.codigo, k, a.precio, buscaUnico ? a.efectivoUnico : null],
    );
  const c = await pool.query<{ siguiente: number }>("select ultimo + 1 as siguiente from contadores_sku where tipo = $1", [t.codigo]);
  const otros = !buscaUnico && k && a.precio > 0
    ? await pool.query<{ precio: number; sku: string; stock: number }>(
        `select p.precio_lista as precio, p.sku, coalesce((select sum(s.cantidad) from stock s where s.sku = p.sku), 0)::int as stock
         from productos p where p.activo and p.precios_medio is null and p.tipo = $1 and p.nombre_norm = $2 and p.precio_lista <> $3 order by p.precio_lista`,
        [t.codigo, k, a.precio],
      )
    : { rows: [] as { precio: number; sku: string; stock: number }[] };
  return {
    sku: ex.rows[0]?.sku ?? t.codigo + String(c.rows[0]?.siguiente ?? 1).padStart(empresa.skuDigitos, "0"),
    existe: ex.rows.length > 0,
    existente: ex.rows[0]
      ? { stockTotal: ex.rows[0].total, ultimoIngreso: ex.rows[0].ultimo ? new Date(ex.rows[0].ultimo).toISOString() : null }
      : null,
    otrosPrecios: otros.rows.map((x) => x.precio),
    otros: otros.rows,
    tipo: t,
  };
}

async function sumarStock(c: PoolClient, sku: string, sucursal: string, delta: number) {
  if (esFeria(sku)) return; // sin stock
  await c.query(
    `insert into stock (sku, sucursal_id, cantidad) values ($1, $2, $3)
     on conflict (sku, sucursal_id) do update set cantidad = stock.cantidad + excluded.cantidad`,
    [sku, sucursal, delta],
  );
}

async function stockActual(c: PoolClient, sku: string, sucursal: string) {
  if (esFeria(sku)) return STOCK_FERIA * 1000;
  const r = await c.query<{ cantidad: number }>(
    "select cantidad from stock where sku = $1 and sucursal_id = $2 for update",
    [sku, sucursal],
  );
  return r.rows[0]?.cantidad ?? 0;
}

async function mov(
  c: PoolClient, sku: string, cantidad: number, desde: string | null, hasta: string | null,
  tipo: string, extra: { motivo?: string; ventaId?: number } = {},
) {
  if (esFeria(sku)) return; // sin stock: no hay movimientos
  await c.query(
    "insert into movimientos (sku, cantidad, desde, hasta, tipo, motivo, venta_id, usuario_id) values ($1, $2, $3, $4, $5, $6, $7, $8)",
    [sku, cantidad, desde, hasta, tipo, extra.motivo ?? null, extra.ventaId ?? null, usuarioEnCurso()?.id ?? null],
  );
}

const esSucursal = (id: string) => empresa.sucursales.some((s) => s.id === id);
const esLocal = (id: string) => esSucursal(id) && id !== DEPOSITO;

// Pasa stock de una sucursal a otras. Desde el deposito es "envio"; el resto es "traslado".
// Envia stock de una sucursal a otras. El stock sale del origen y queda "en camino": recien suma en el
// destino cuando el local lo recibe. Desde el deposito se registra como "envio"; entre sucursales, "traslado".
async function repartir(c: PoolClient, sku: string, desde: string, reparto: Reparto) {
  for (const [destino, n] of Object.entries(reparto)) {
    if (!n || n <= 0 || destino === desde) continue;
    await sumarStock(c, sku, desde, -n);
    await c.query("insert into traslados (sku, cantidad, desde, hasta) values ($1, $2, $3, $4)", [sku, n, desde, destino]);
    await mov(c, sku, n, desde, destino, desde === DEPOSITO ? "envio" : "traslado");
  }
}

function validarReparto(r: Reparto) {
  for (const [id, n] of Object.entries(r)) {
    if (!Number.isInteger(n) || n < 0) falla("Las cantidades tienen que ser números enteros, sin negativos");
    if (n > 0 && !esSucursal(id)) falla("Sucursal inexistente");
  }
}

export async function cargar(a: {
  categoria: string; nombre: string; precio: number; cantidad: number; foto?: string | null; reparto: Reparto;
  // Producto unico: precio de efectivo a mano. Transferencia, tarjeta y el resto de los medios quedan al precio de lista.
  efectivoUnico?: number | null;
  // Es una prenda que ya existe y vino con OTRO precio: suma el stock a ese codigo y actualiza su precio (los locales reetiquetan).
  actualizarSku?: string | null;
}) {
  const nombre = capitalizar(a.nombre);
  if (!nombre) falla("Escribí el nombre de la prenda");
  if (nombre.length > 120) falla("El nombre es demasiado largo");
  if (!Number.isInteger(a.precio) || a.precio <= 0 || a.precio > 10_000_000) falla("Ingresá un precio de lista válido");
  if (!Number.isInteger(a.cantidad) || a.cantidad < 1 || a.cantidad > 5000) falla("La cantidad tiene que estar entre 1 y 5000");
  validarReparto(a.reparto);
  if (Object.keys(a.reparto).some((k) => a.reparto[k] > 0 && !esLocal(k))) falla("El reparto es solo para los locales");
  if (totalReparto(a.reparto) > a.cantidad) falla(`Estás enviando ${totalReparto(a.reparto)} prendas pero cargaste ${a.cantidad}`);
  const unico = a.efectivoUnico != null;
  if (unico && (!Number.isInteger(a.efectivoUnico) || a.efectivoUnico! <= 0 || a.efectivoUnico! > a.precio)) falla("El precio de efectivo tiene que ser mayor a 0 y no más que el de lista");

  return tx(async (c) => {
    const k = normalizar(nombre);
    const tipo = (await resolverTipo(c, a.categoria, true)).codigo;
    // Una prenda normal se reconoce por categoria + nombre + precio de lista. Un "producto unico" tambien, pero ademas tiene que coincidir el precio de
    // efectivo cargado a mano: asi, volver a cargar la MISMA prenda unica suma stock a su codigo en vez de crear uno nuevo cada vez.
    const ex = unico
      ? await c.query<{ sku: string }>(
        "select sku from productos where activo and precios_medio is not null and tipo = $1 and nombre_norm = $2 and precio_lista = $3 and (precios_medio->>'efectivo')::int = $4 order by sku limit 1 for update",
        [tipo, k, a.precio, a.efectivoUnico],
      )
      : await c.query<{ sku: string }>(
        "select sku from productos where activo and precios_medio is null and tipo = $1 and nombre_norm = $2 and precio_lista = $3 for update",
        [tipo, k, a.precio],
      );
    let sku = ex.rows[0]?.sku;
    // Recarga con precio nuevo: se guarda donde habia mercaderia ANTES (esas siguen con su etiqueta vieja hasta reetiquetar).
    let actualiza: { antes: Producto; donde: { sku: string; suc: string }[] } | null = null;
    if (!sku && a.actualizarSku) {
      const antes = await productoPorSku(a.actualizarSku, c);
      if (!antes || antes.tipo !== tipo || normalizar(antes.nombre) !== k) return falla("Esa prenda no coincide con la categoría y el nombre que estás cargando.");
      const donde = (await c.query<{ sku: string; suc: string }>(
        "select sku, sucursal_id as suc from stock where cantidad > 0 and sku = $1 union select sku, hasta from traslados where estado = 'en_camino' and sku = $1", [antes.sku])).rows;
      sku = antes.sku;
      actualiza = { antes, donde };
      if (a.foto) await c.query("update productos set foto_url = coalesce(foto_url, $2) where sku = $1", [sku, a.foto]);
    }
    if (!sku) {
      let fijos: Record<string, number> | null = null;
      if (unico) {
        const mr = await c.query<{ id: string }>("select id from medios_pago where activo");
        fijos = Object.fromEntries(mr.rows.map((m) => [m.id, m.id === "efectivo" ? a.efectivoUnico! : a.precio]));
        if (!("efectivo" in fijos)) falla("No está el medio de pago Efectivo");
      }
      const n = await c.query<{ ultimo: number }>("update contadores_sku set ultimo = ultimo + 1 where tipo = $1 returning ultimo", [tipo]);
      sku = tipo + String(n.rows[0].ultimo).padStart(empresa.skuDigitos, "0");
      await c.query(
        "insert into productos (sku, tipo, nombre, nombre_norm, precio_lista, foto_url, precios_medio) values ($1, $2, $3, $4, $5, $6, $7)",
        [sku, tipo, nombre, k, a.precio, a.foto ?? null, fijos ? JSON.stringify(fijos) : null],
      );
    } else if (a.foto) {
      await c.query("update productos set foto_url = coalesce(foto_url, $2) where sku = $1", [sku, a.foto]);
    }
    await sumarStock(c, sku, DEPOSITO, a.cantidad);
    await c.query("insert into cargas (sku, cantidad, usuario_id) values ($1, $2, $3)", [sku, a.cantidad, usuarioEnCurso()?.id ?? null]);
    await mov(c, sku, a.cantidad, null, DEPOSITO, "carga");
    await repartir(c, sku, DEPOSITO, a.reparto);
    if (actualiza) {
      const p = actualiza.antes;
      const mediosNuevos = p.preciosMedio ? Object.fromEntries(Object.keys(p.preciosMedio).map((m) => [m, m === "efectivo" && a.efectivoUnico ? a.efectivoUnico : a.precio])) : null;
      await registrarCambio(c, [{ sku, lista: p.precio, medios: p.preciosMedio, nueva: a.precio, mediosNuevos }], { modo: "precio", valor: a.precio, redondeo: 1, origen: "carga" }, actualiza.donde);
    }
    return (await productoPorSku(sku, c))!;
  });
}

// Cortesia empresarial: prendas que salen del stock SIN cobrar porque la empresa decide darlas (a un cliente, una clienta
// mayorista, un canje...). No es una venta (no toca la caja ni los informes de ventas): es una inversion. Queda como movimiento de
// stock con el motivo (empieza con PREFIJO_RETIRO) y la oficina lo ve en Oficina > Promos con lo que vale a precio de lista.
// "Regalo de la empresa: " es el nombre viejo (se sigue leyendo).
export const PREFIJO_RETIRO = "Cortesía empresarial: ";
const SQL_ES_CORTESIA = "(m.motivo like 'Cortesía empresarial: %' or m.motivo like 'Regalo de la empresa: %')";
// De que stock puede salir un renglon. `permitidos` viene de la cuenta (ver origenesStock); si no, la regla de siempre.
const origenOk = (sucursal: string, origen: string, permitidos?: string[] | null) =>
  permitidos?.length ? permitidos.includes(origen) : origen === sucursal || (sucursal === DEPOSITO && ORIGENES_DEPOSITO.includes(origen));
export async function retiroEmpresa(sucursal: string, itemsPedidos: { sku: string; cant: number; origen?: string }[], motivoPedido: string, permitidos?: string[] | null) {
  if (!esSucursal(sucursal)) falla("Sucursal inexistente");
  const motivo = motivoPedido.trim().replace(/\s+/g, " ");
  if (motivo.length < 3 || motivo.length > 200) falla("Escribí para quién es la cortesía");
  if (itemsPedidos.length === 0) falla("No hay prendas");
  for (const i of itemsPedidos) {
    if (!Number.isInteger(i.cant) || i.cant < 1) falla("Cantidad inválida");
    if (!origenOk(sucursal, i.origen || permitidos?.[0] || sucursal, permitidos)) falla("Esta cuenta no puede sacar stock de otra sucursal");
  }
  const items = itemsPedidos.map((i) => ({ ...i, origen: i.origen || permitidos?.[0] || sucursal })).sort((a, b) => a.sku.localeCompare(b.sku) || a.origen.localeCompare(b.origen));
  if (new Set(items.map((i) => `${i.sku}|${i.origen}`)).size !== items.length) falla("Hay una prenda repetida");
  return tx(async (c) => {
    let unidades = 0, valorLista = 0;
    const detalle: { sku: string; nombre: string; cant: number; precio: number; sucursal: string }[] = [];
    for (const i of items) {
      const p0 = await productoPorSku(i.sku, c);
      if (!p0) return falla(`La prenda ${i.sku} ya no existe o fue dada de baja`);
      const p = precioEn(p0, i.origen || sucursal);
      const hay = await stockActual(c, p.sku, i.origen);
      if (hay < i.cant) falla(hay <= 0 ? `${p.nombre} no tiene stock en ${nombreSucursal(i.origen)}` : `De ${p.nombre} solo hay ${hay} en ${nombreSucursal(i.origen)}`);
      await sumarStock(c, p.sku, i.origen, -i.cant);
      await mov(c, p.sku, i.cant, i.origen, null, "ajuste", { motivo: PREFIJO_RETIRO + motivo });
      unidades += i.cant;
      valorLista += p.precio * i.cant;
      detalle.push({ sku: p.sku, nombre: p.nombre, cant: i.cant, precio: p.precio, sucursal: i.origen });
    }
    await auditar("retiro_empresa", { sucursal, motivo, unidades, valorLista, items: detalle }, { db: c });
    const ahora = await c.query<{ t: Date }>("select now() as t");
    return { unidades, valorLista, fecha: ahora.rows[0].t.toISOString(), sucursal, para: motivo, items: detalle.map((d) => ({ sku: d.sku, nombre: d.nombre, cant: d.cant })) };
  });
}

// Compra de un empleado: las prendas salen del stock y quedan en la cola para cargarse a su cuenta corriente en la ficha (ver lib/ficha.ts).
// El monto es el precio de EFECTIVO de cada prenda (lista -20%, o el efectivo a mano de un producto unico), calculado aca: no lo manda la pantalla.
// El empleado ya viene validado contra la lista de activos de la ficha.
export async function compraEmpleado(sucursal: string, empleado: { id: number; nombre: string }, itemsPedidos: { sku: string; cant: number; origen?: string }[], permitidos: string[] | null | undefined, usuarioId: number | null) {
  if (!esSucursal(sucursal)) falla("Sucursal inexistente");
  if (!Number.isInteger(empleado.id) || empleado.id <= 0 || !empleado.nombre.trim()) falla("Elegí el empleado");
  if (itemsPedidos.length === 0) falla("No hay prendas");
  for (const i of itemsPedidos) {
    if (!Number.isInteger(i.cant) || i.cant < 1 || i.cant > 200) falla("Cantidad inválida");
    if (!origenOk(sucursal, i.origen || permitidos?.[0] || sucursal, permitidos)) falla("Esta cuenta no puede sacar stock de otra sucursal");
  }
  const items = itemsPedidos.map((i) => ({ ...i, origen: i.origen || permitidos?.[0] || sucursal })).sort((a, b) => a.sku.localeCompare(b.sku) || a.origen.localeCompare(b.origen));
  if (new Set(items.map((i) => `${i.sku}|${i.origen}`)).size !== items.length) falla("Hay una prenda repetida");
  return tx(async (c) => {
    const efvo = (await c.query<MedioPago>("select id, nombre, ajuste_pct::float8 as \"ajustePct\" from medios_pago where id = 'efectivo'")).rows[0];
    if (!efvo) return falla("No está configurado el medio de pago efectivo");
    const codigo = "CE" + randomBytes(5).toString("hex").toUpperCase();
    const lineas: { sku: string; nombre: string; cant: number; monto: number }[] = [];
    let n = 0;
    for (const i of items) {
      const p0 = await productoPorSku(i.sku, c);
      if (!p0) return falla(`La prenda ${i.sku} ya no existe o fue dada de baja`);
      const p = precioEn(p0, i.origen || sucursal);
      const hay = await stockActual(c, p.sku, i.origen);
      if (hay < i.cant) falla(hay <= 0 ? `${p.nombre} no tiene stock en ${nombreSucursal(i.origen)}` : `De ${p.nombre} solo hay ${hay} en ${nombreSucursal(i.origen)}`);
      // Precio de empleado = Curva Plus (como una venta de Depósito con Curva Plus pagada en efectivo): lista -25%, y encima el precio de efectivo.
      const monto = Math.round(precioDeMedio({ precio: p.precio, preciosMedio: p.preciosMedio }, efvo) * i.cant * (1 - empresa.curvaPlus.pct / 100));
      if (!(monto > 0)) falla(`${p.nombre} no tiene precio: no se puede cargar a la cuenta`);
      await sumarStock(c, p.sku, i.origen, -i.cant);
      await mov(c, p.sku, i.cant, i.origen, null, "ajuste", { motivo: `Compra de empleado: ${empleado.nombre} (ficha #${empleado.id}) ${codigo}` });
      n++;
      const detalle = `Picking Stock - ${i.cant > 1 ? `${i.cant} x ` : ""}${p.nombre} (${p.sku})`.slice(0, 190);
      await c.query(
        `insert into consumos_empleado (codigo, referencia, empleado_id, empleado_nombre, sku, cantidad, sucursal_id, monto, detalle, usuario_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [codigo, `${codigo}-${n}`, empleado.id, empleado.nombre.slice(0, 80), p.sku, i.cant, i.origen, monto, detalle, usuarioId]);
      lineas.push({ sku: p.sku, nombre: p.nombre, cant: i.cant, monto });
    }
    const total = lineas.reduce((s, l) => s + l.monto, 0);
    await auditar("compra_empleado", { codigo, empleado: empleado.nombre, empleadoId: empleado.id, sucursal, total, items: lineas }, { db: c });
    return { codigo, empleado: empleado.nombre, total, unidades: lineas.reduce((s, l) => s + l.cant, 0), items: lineas };
  });
}

// Cortesias empresariales (para la oficina): cada una con su valor a precio de lista de hoy.
export async function retirosEmpresa(limite = 100) {
  const r = await pool.query<{ fecha: Date; sucursal: string; usuario: string | null; sku: string; nombre: string; cantidad: number; valor: number; motivo: string }>(
    `select m.creado_en as fecha, m.desde as sucursal, u.nombre as usuario, m.sku, p.nombre, m.cantidad,
            (m.cantidad * p.precio_lista)::float8 as valor, regexp_replace(m.motivo, '^(Cortesía empresarial|Regalo de la empresa): ', '') as motivo
       from movimientos m join productos p on p.sku = m.sku left join usuarios u on u.id = m.usuario_id
      where m.tipo = 'ajuste' and ${SQL_ES_CORTESIA} order by m.creado_en desc, m.id desc limit $1`,
    [Math.min(Math.max(1, limite), 500)]);
  return r.rows.map((x) => ({ ...x, fecha: new Date(x.fecha).toISOString() }));
}

// Prenda que todavia no esta cargada en el sistema y se quiere vender ya: se crea el producto (SKU nuevo, categoria por el nombre)
// SIN stock; al venderla, la caja la manda como "sin_cargar" y el stock se corrige en la misma venta. Si ya existe una prenda
// comun con ese nombre y precio, se usa esa.
export async function productoSinCargar(a: { nombre: string; precio: number }) {
  const nombre = capitalizar(a.nombre);
  if (nombre.replace(/[^\p{L}]/gu, "").length < 3) falla("Escribí el nombre de la prenda");
  if (nombre.length > 120) falla("El nombre es demasiado largo");
  if (!Number.isInteger(a.precio) || a.precio <= 0 || a.precio > 10_000_000) falla("Ingresá el precio de lista");
  return tx(async (c) => {
    const k = normalizar(nombre);
    const detectada = tipoDesdeNombre(nombre, await listarTipos(c));
    const palabra = nombre.split(/\s+/)[0].replace(/[^\p{L}]/gu, "");
    const tipo = (await resolverTipo(c, detectada?.nombre ?? (palabra.length >= 3 ? palabra : ""), true)).codigo;
    const ex = await c.query<{ sku: string }>(
      "select sku from productos where activo and precios_medio is null and tipo = $1 and nombre_norm = $2 and precio_lista = $3 for update", [tipo, k, a.precio]);
    let sku = ex.rows[0]?.sku;
    if (!sku) {
      const n = await c.query<{ ultimo: number }>("update contadores_sku set ultimo = ultimo + 1 where tipo = $1 returning ultimo", [tipo]);
      sku = tipo + String(n.rows[0].ultimo).padStart(empresa.skuDigitos, "0");
      await c.query("insert into productos (sku, tipo, nombre, nombre_norm, precio_lista) values ($1, $2, $3, $4, $5)", [sku, tipo, nombre, k, a.precio]);
      await auditar("producto_sin_cargar", { sku, nombre, precio: a.precio }, { db: c });
    }
    return (await productoPorSku(sku, c))!;
  });
}

export async function mover(sku: string, desde: string, reparto: Reparto) {
  if (!esSucursal(desde)) falla("Sucursal de origen inexistente");
  validarReparto(reparto);
  if (reparto[desde]) falla("El origen y el destino no pueden ser la misma sucursal");
  const total = totalReparto(reparto);
  if (total <= 0) falla("Indicá cuántas prendas mover a cada sucursal");
  return tx(async (c) => {
    const p = await productoPorSku(sku, c);
    if (!p) return falla("No existe el producto");
    const hay = await stockActual(c, p.sku, desde);
    if (total > hay) falla(`Querés mover ${total} pero en ${nombreSucursal(desde)} hay ${hay}`);
    await repartir(c, p.sku, desde, reparto);
    return (await productoPorSku(p.sku, c))!;
  });
}

// ---- Traslados: aviso y recepcion ----
const SELECT_TRASLADO = `
  select t.id::int as id, t.sku, p.nombre, t.cantidad, t.cantidad_recibida as recibidas, t.desde, t.hasta, t.creado_en as fecha,
    t.faltante_por as "faltantePor", t.de_mas as "deMas"
  from traslados t join productos p on p.sku = t.sku`;
type FilaTraslado = Omit<Traslado, "fecha"> & { fecha: Date };
const aTraslado = (f: FilaTraslado): Traslado => ({ ...f, fecha: new Date(f.fecha).toISOString() });

// Traslados que todavia no se terminaron de recibir (de un destino, o de todos).
export async function listarPendientes(hasta?: string) {
  const r = await pool.query<FilaTraslado>(
    `${SELECT_TRASLADO} where t.estado = 'en_camino' ${hasta ? "and t.hasta = $1" : ""} order by t.creado_en, t.id`,
    hasta ? [hasta] : [],
  );
  return r.rows.map(aTraslado);
}

export async function contarPendientes(sucursal: string) {
  const r = await pool.query<{ traslados: number; unidades: number }>(
    `select count(*)::int as traslados, coalesce(sum(cantidad - cantidad_recibida), 0)::int as unidades
     from traslados where hasta = $1 and estado = 'en_camino'`,
    [sucursal],
  );
  return r.rows[0];
}

// Avisos para la cabecera: lo que le mandaron a esta sucursal (por origen) y lo que ella mando y el destino
// todavia no confirmo (por destino). "desde" es la hora del envio pendiente mas viejo.
export type AvisoEnvio = { sucursal: string; unidades: number; desde: string };
// Diferencias que aviso un destino al recibir lo que mando esta sucursal: faltan prendas (sigue pendiente) o llegaron de mas (hasta que se marque visto).
export type AvisoDiferencia = { id: number; destino: string; nombre: string; cantidad: number; recibidas: number; deMas: number; por: string | null };
export async function avisosDe(sucursal: string): Promise<{ entrantes: AvisoEnvio[]; salientes: AvisoEnvio[]; diferencias: AvisoDiferencia[] }> {
  const d = await pool.query<AvisoDiferencia>(
    `select t.id::int as id, t.hasta as destino, p.nombre, t.cantidad, t.cantidad_recibida as recibidas, t.de_mas as "deMas", t.faltante_por as por
     from traslados t join productos p on p.sku = t.sku
     where t.desde = $1 and ((t.estado = 'en_camino' and t.faltante_en is not null) or (t.de_mas > 0 and t.de_mas_visto_en is null))
     order by t.creado_en, t.id`, [sucursal]);
  const r = await pool.query<{ tipo: "entra" | "sale"; sucursal: string; unidades: number; desde: Date }>(
    `select case when hasta = $1 then 'entra' else 'sale' end as tipo,
            case when hasta = $1 then desde else hasta end as sucursal,
            sum(cantidad - cantidad_recibida)::int as unidades, min(creado_en) as desde
     from traslados where estado = 'en_camino' and (hasta = $1 or desde = $1)
     group by 1, 2 order by 4`,
    [sucursal],
  );
  const de = (t: "entra" | "sale") =>
    r.rows.filter((f) => f.tipo === t && f.unidades > 0).map((f) => ({ sucursal: f.sucursal, unidades: f.unidades, desde: new Date(f.desde).toISOString() }));
  return { entrantes: de("entra"), salientes: de("sale"), diferencias: d.rows };
}

// Recibe unidades en una sucursal contra los traslados pendientes (los mas viejos primero).
async function recibirUnidades(c: PoolClient, sucursal: string, sku: string, cantidad: number, trasladoId?: number) {
  const r = await c.query<{ id: string; cantidad: number; cantidad_recibida: number; desde: string }>(
    `select id, cantidad, cantidad_recibida, desde from traslados
     where estado = 'en_camino' and hasta = $1 and sku = $2 ${trasladoId ? "and id = $3" : ""}
     order by creado_en, id for update`,
    trasladoId ? [sucursal, sku, trasladoId] : [sucursal, sku],
  );
  let falta = cantidad;
  let recibidas = 0;
  let desde = DEPOSITO;
  for (const t of r.rows) {
    if (falta <= 0) break;
    const k = Math.min(t.cantidad - t.cantidad_recibida, falta);
    await c.query(
      `update traslados set cantidad_recibida = cantidad_recibida + $2,
         estado = case when cantidad_recibida + $2 >= cantidad then 'recibido' else estado end,
         recibido_en = case when cantidad_recibida + $2 >= cantidad then now() else recibido_en end
       where id = $1`,
      [t.id, k],
    );
    await sumarStock(c, sku, sucursal, k);
    await mov(c, sku, k, t.desde, sucursal, "recepcion");
    falta -= k;
    recibidas += k;
    desde = t.desde;
  }
  return { recibidas, desde };
}

// Ingreso en un local: se escanea una prenda y se recibe 1 unidad de un traslado pendiente.
export async function recibirPrenda(sucursal: string, sku: string) {
  if (!esLocal(sucursal)) falla("El ingreso es para los locales: elegí la sucursal arriba a la derecha");
  return tx(async (c) => {
    const p = await productoPorSku(sku, c);
    if (!p) return falla(`No existe la prenda ${sku.trim().toUpperCase()}`);
    const r = await recibirUnidades(c, sucursal, p.sku, 1);
    if (r.recibidas === 0) {
      falla(`No hay traslados pendientes de ${p.nombre} hacia este local. Si ya recibiste todo lo enviado, no hace falta escanearla.`);
    }
    return { producto: p, desde: r.desde };
  });
}

export async function recibirTraslado(id: number, sucursal: string) {
  return tx(async (c) => {
    const r = await c.query<{ sku: string; hasta: string; cantidad: number; cantidad_recibida: number; estado: string }>(
      "select sku, hasta, cantidad, cantidad_recibida, estado from traslados where id = $1 for update",
      [id],
    );
    const t = r.rows[0];
    if (!t) return falla("No existe el traslado");
    if (t.estado !== "en_camino") falla("Ese traslado ya estaba cerrado");
    if (t.hasta !== sucursal) falla(`Ese traslado va a ${nombreSucursal(t.hasta)}, no a este local`);
    const res = await recibirUnidades(c, t.hasta, t.sku, t.cantidad - t.cantidad_recibida, id);
    const p = (await productoPorSku(t.sku, c))!;
    return { producto: p, recibidas: res.recibidas };
  });
}

// Recibir con la cantidad que realmente llego (la que se cuenta al abrir la bolsa): se suma a lo ya recibido.
// Menos que lo que falta: se recibe eso y el resto sigue pendiente, marcado como "faltante" para que el deposito lo vea.
// Mas: se recibe todo y lo que sobra entra al stock del local como ajuste (llegaron de mas), anotado para el deposito.
export async function recibirCantidad(id: number, sucursal: string, cantidad: number) {
  if (!Number.isInteger(cantidad) || cantidad <= 0 || cantidad > 100_000) falla("Escribí cuántas prendas llegaron (un número mayor a 0).");
  return tx(async (c) => {
    const r = await c.query<{ sku: string; hasta: string; desde: string; cantidad: number; cantidad_recibida: number; estado: string }>(
      "select sku, hasta, desde, cantidad, cantidad_recibida, estado from traslados where id = $1 for update", [id]);
    const t = r.rows[0];
    if (!t) return falla("No existe el traslado");
    if (t.estado !== "en_camino") falla("Ese traslado ya estaba cerrado");
    if (t.hasta !== sucursal) falla(`Ese traslado va a ${nombreSucursal(t.hasta)}, no a este local`);
    const quedan = t.cantidad - t.cantidad_recibida;
    const normales = Math.min(cantidad, quedan);
    await recibirUnidades(c, t.hasta, t.sku, normales, id);
    const deMas = cantidad - normales;
    if (deMas > 0) {
      await sumarStock(c, t.sku, t.hasta, deMas);
      await mov(c, t.sku, deMas, null, t.hasta, "ajuste", { motivo: `Llegaron ${deMas} de más en el envío #${id} desde ${nombreSucursal(t.desde)}` });
      await c.query("update traslados set de_mas = de_mas + $2, de_mas_visto_en = null where id = $1", [id, deMas]);
    }
    const faltan = quedan - normales;
    if (faltan > 0) await c.query("update traslados set faltante_por = $2, faltante_en = now() where id = $1", [id, usuarioEnCurso()?.nombre ?? "el local"]);
    const p = (await productoPorSku(t.sku, c))!;
    return { producto: p, recibidas: normales, deMas, faltan, desde: t.desde };
  });
}

// El deposito vio que llegaron de mas: deja de aparecer en el frente.
export async function verDeMas(id: number) {
  await pool.query("update traslados set de_mas_visto_en = now() where id = $1 and de_mas > 0 and de_mas_visto_en is null", [id]);
}

// El destino rechaza o no recibe lo que falta: vuelve al origen.
export async function devolverTraslado(id: number) {
  return tx(async (c) => {
    const r = await c.query<{ sku: string; desde: string; hasta: string; cantidad: number; cantidad_recibida: number; estado: string }>(
      "select sku, desde, hasta, cantidad, cantidad_recibida, estado from traslados where id = $1 for update",
      [id],
    );
    const t = r.rows[0];
    if (!t) return falla("No existe el traslado");
    if (t.estado !== "en_camino") falla("Ese traslado ya estaba cerrado");
    const resto = t.cantidad - t.cantidad_recibida;
    await sumarStock(c, t.sku, t.desde, resto);
    await mov(c, t.sku, resto, t.hasta, t.desde, "deshacer", { motivo: `Traslado #${id} devuelto` });
    await c.query("update traslados set estado = 'devuelto', recibido_en = now() where id = $1", [id]);
    return { devueltas: resto, a: t.desde };
  });
}

// Deshace la ultima unidad recibida de esa prenda en este local (vuelve a quedar "en camino").
export async function deshacerRecepcion(sku: string, sucursal: string) {
  if (!esLocal(sucursal)) falla("Sucursal inexistente");
  return tx(async (c) => {
    const r = await c.query<{ id: string }>(
      `select id from traslados where hasta = $1 and sku = $2 and cantidad_recibida > 0 and estado in ('en_camino', 'recibido')
       order by id desc limit 1 for update`,
      [sucursal, sku],
    );
    if (!r.rows[0]) return falla("No hay recepciones para deshacer");
    const id = r.rows[0].id;
    await c.query(
      "update traslados set cantidad_recibida = cantidad_recibida - 1, estado = 'en_camino', recibido_en = null where id = $1",
      [id],
    );
    await sumarStock(c, sku, sucursal, -1);
    await mov(c, sku, 1, sucursal, null, "deshacer", { motivo: `Recepción deshecha (traslado #${id})` });
  });
}

export async function totalEnSucursal(sucursal: string) {
  const r = await pool.query<{ n: number }>(
    "select coalesce(sum(s.cantidad), 0)::int as n from stock s join productos p on p.sku = s.sku where p.activo and s.sucursal_id = $1",
    [sucursal],
  );
  return r.rows[0].n;
}

// El precio sale siempre de la base, nunca de lo que mande la pantalla.
// Precio y porcentajes salen siempre de la base, nunca de la pantalla. Solo se puede vender lo que hay en la sucursal.
// Pagos: cada medio lleva su porcentaje de la tabla medios_pago (se puede dividir entre varios medios, ver calcularPagos).
// Promos vigentes HOY (hora de Argentina) en un local.
const SELECT_PROMO = `select id::int as id, nombre, tipo, n, m, pct::float8 as pct, precio, tipos, sucursales, desde::text as desde, hasta::text as hasta,
  descuento_efectivo as "descuentoEfectivo", sin_cambio as "sinCambio", medios, skus, manual,
  (select coalesce(array_agg(t.nombre order by t.nombre), '{}') from tipos t where t.codigo = any(promos.tipos)) as categorias,
  (select coalesce(array_agg(pr.nombre order by pr.nombre), '{}') from productos pr where pr.sku = any(promos.skus)) as productos from promos`;
export async function promosVigentes(sucursal: string, db: Db = pool): Promise<Promo[]> {
  const r = await db.query<Promo>(
    `${SELECT_PROMO} where activa and (cardinality(sucursales) = 0 or $1 = any(sucursales))
       and (now() at time zone 'America/Argentina/Buenos_Aires')::date between desde and hasta order by id`,
    [sucursal],
  );
  return r.rows;
}

// Descuento especial (lo hace un encargado y lo tiene que haber consultado): porcentaje, motivo y quien lo autorizo.
// curvaPlus: el descuento mayorista de Deposito (porcentaje fijo de empresa.config; autorizo = el usuario que cobra).
export type Especial = { pct: number; motivo: string; autorizo: string; curvaPlus?: boolean };
function validarEspecial(e: Especial, sucursal: string): Especial {
  if (e.curvaPlus) {
    if (sucursal !== DEPOSITO) falla(`${empresa.curvaPlus.nombre} solo se aplica en ${nombreSucursal(DEPOSITO)}`);
    const quien = (e.autorizo ?? "").trim().replace(/\s+/g, " ").slice(0, 60);
    return { pct: empresa.curvaPlus.pct, motivo: empresa.curvaPlus.nombre, autorizo: quien.length >= 2 ? quien : nombreSucursal(DEPOSITO), curvaPlus: true };
  }
  if (!Number.isFinite(e.pct) || e.pct < 1 || e.pct > TOPE_PCT || Math.round(e.pct * 2) !== e.pct * 2) falla(`El descuento especial tiene que ser de 1% a ${TOPE_PCT}%`);
  const motivo = e.motivo.trim().replace(/\s+/g, " ");
  const autorizo = e.autorizo.trim().replace(/\s+/g, " ");
  if (motivo.length < 5 || motivo.length > 200) falla("Escribí el motivo del descuento especial");
  if (autorizo.length < 2 || autorizo.length > 60) falla("Escribí quién autorizó el descuento especial");
  return { pct: e.pct, motivo, autorizo };
}

// totalEsperado: lo que la caja le dijo al cliente. Si el servidor calcula otro total (cambiaron las promos), no se registra nada.
// origen: de que stock sale cada renglon. Solo el deposito puede vender con stock de San Lorenzo (estan en el mismo lugar); el resto sale siempre de su propio local.
export const ORIGENES_DEPOSITO = [DEPOSITO, "sanlorenzo"];
// La prenda esta fisicamente en el local pero el sistema no la tiene (no se cargo, o figura en otra sucursal). La caja pregunta y,
// en la misma venta, primero se corrige el stock (y queda registrado para la oficina) y despues se vende:
//   traer      = el sistema la tiene en otra sucursal: se pasa de alla a este local.
//   sin_cargar = no estaba cargada: se suma al stock de este local con un ajuste.
export type Faltante = { modo: "traer"; desde: string } | { modo: "sin_cargar" };
// ---- Vendedores (comisiones) ----
// Personas que cobran: una persona puede vender en cualquier sucursal; la comision se cuenta por la sucursal a la que pertenece.
export type Vendedor = { id: number; nombre: string; sucursalId: string; activo: boolean };
const limpiarNombre = (n: string) => n.trim().replace(/\s+/g, " ").slice(0, 80);

export async function vendedoresListado(soloActivos = true, db: Pick<typeof pool, "query"> = pool) {
  const r = await db.query<Vendedor>(
    `select id::int as id, nombre, sucursal_id as "sucursalId", activo from vendedores ${soloActivos ? "where activo" : ""} order by activo desc, sucursal_id, nombre`);
  return r.rows;
}

// Los de la sucursal donde se esta cobrando van primero; los demas siguen disponibles (se puede cargar la venta a cualquiera).
export async function vendedoresParaCaja(sucursal: string) {
  const todos = await vendedoresListado(true);
  const propios = todos.filter((v) => v.sucursalId === sucursal);
  return { vendedores: [...propios, ...todos.filter((v) => v.sucursalId !== sucursal)] };
}

// El vendedor es opcional (a veces el cliente se atiende solo): sin vendedor, la venta no suma comision a nadie.
async function vendedorDeVenta(c: Pick<typeof pool, "query">, vendedorId: number | null | undefined) {
  if (vendedorId === null || vendedorId === undefined) return null;
  const r = await c.query<{ id: number; nombre: string; sucursalId: string }>(
    `select id::int as id, nombre, sucursal_id as "sucursalId" from vendedores where id = $1 and activo`, [vendedorId]);
  if (!r.rows[0]) falla("Ese vendedor ya no está activo. Elegí otro.");
  return r.rows[0];
}

export async function vendedoresCargar(sucursalId: string, nombres: string[]) {
  if (!esSucursal(sucursalId)) falla("Sucursal inexistente");
  const limpios = [...new Set(nombres.map(limpiarNombre).filter((n) => n.length >= 2))].slice(0, 100);
  if (!limpios.length) falla("Escribí al menos un nombre");
  let nuevos = 0;
  for (const n of limpios) {
    const r = await pool.query(
      "insert into vendedores (nombre, sucursal_id) values ($1, $2) on conflict (lower(btrim(nombre)), sucursal_id) do update set activo = true returning (xmax = 0) as nuevo", [n, sucursalId]);
    if (r.rows[0]?.nuevo) nuevos++;
  }
  return { nuevos, total: limpios.length };
}

// Importa empleados de la ficha {id, nombre, sucursal}. Reconoce a la misma persona por su id de la ficha (si cambio de sucursal se la mueve,
// no se duplica) y, si no, por nombre + sucursal. Nunca reactiva a alguien que la oficina dio de baja. La sucursal de la ficha se asocia por nombre.
const sinTildes = (t: string) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
const SUCURSAL_DE_FICHA: Record<string, string> = { "ingeniero white": "white" };
export function sucursalDeFicha(nombre: string): string | null {
  const n = sinTildes(nombre);
  if (SUCURSAL_DE_FICHA[n]) return SUCURSAL_DE_FICHA[n];
  return empresa.sucursales.find((s) => sinTildes(s.nombre) === n || s.id === n)?.id ?? null;
}
export const sinComision = (nombre: string) => {
  const palabras = sinTildes(nombre).split(" ");
  return empresa.comision.sinComision.some((req) => req.every((w) => palabras.includes(w)));
};
export async function vendedoresImportar(lista: { id: number; nombre: string; sucursal: string }[]) {
  const r = { nuevos: 0, actualizados: 0, sinSucursal: [] as string[], excluidos: [] as string[] };
  for (const e of lista) {
    if (sinComision(e.nombre)) {
      r.excluidos.push(limpiarNombre(e.nombre));
      await pool.query("update vendedores set activo = false where ficha_id = $1", [e.id]);
      continue;
    }
    const suc = sucursalDeFicha(e.sucursal);
    const nombre = limpiarNombre(e.nombre);
    if (!suc || nombre.length < 2) { r.sinSucursal.push(`${nombre || e.id} (${e.sucursal || "sin sucursal"})`); continue; }
    const porFicha = await pool.query("update vendedores set nombre = $2, sucursal_id = $3 where ficha_id = $1 returning id", [e.id, nombre, suc])
      .catch((x: { code?: string }) => { if (x.code === "23505") return null; throw x; });
    if (porFicha === null) { r.sinSucursal.push(`${nombre} (ya hay otra persona con ese nombre en esa sucursal)`); continue; }
    if (porFicha.rowCount) { r.actualizados++; continue; }
    const porNombre = await pool.query("update vendedores set ficha_id = $3 where lower(btrim(nombre)) = lower($1) and sucursal_id = $2 and ficha_id is null returning id", [nombre, suc, e.id]);
    if (porNombre.rowCount) { r.actualizados++; continue; }
    await pool.query("insert into vendedores (nombre, sucursal_id, ficha_id) values ($1, $2, $3)", [nombre, suc, e.id]);
    r.nuevos++;
  }
  return r;
}

export async function vendedorActualizar(id: number, datos: { nombre: string; sucursalId: string; activo: boolean }) {
  const nombre = limpiarNombre(datos.nombre);
  if (nombre.length < 2) falla("El nombre es muy corto");
  if (!esSucursal(datos.sucursalId)) falla("Sucursal inexistente");
  const r = await pool.query("update vendedores set nombre = $2, sucursal_id = $3, activo = $4 where id = $1", [id, nombre, datos.sucursalId, !!datos.activo])
    .catch((e: { code?: string }) => { if (e.code === "23505") falla("Ya hay un vendedor con ese nombre en esa sucursal"); throw e; });
  if (!r.rowCount) falla("Ese vendedor no existe");
}

// regalosPedidos: prendas que la empresa le regala al cliente CON esta compra (salen sin cobrar, como retiro de la empresa ligado a la
// venta; salen en el ticket como REGALO). Tiene que haber al menos una prenda paga: no se puede regalar todo.
export async function registrarVenta(sucursal: string, itemsPedidos: { sku: string; cant: number; origen?: string; faltante?: Faltante | null; promoManualId?: number | null }[], pagos: PagoEntrada[], clave?: string, especialPedido?: Especial, totalEsperado?: number,
  regalosPedidos: { sku: string; cant: number; origen?: string }[] = [], permitidos?: string[] | null, vendedorId?: number | null,
  cuenta?: { clienteId: number; medio: string; autorizo?: string } | null, compartidoId?: number | null, packs = 0) {
  if (!esSucursal(sucursal)) falla("Sucursal inexistente");
  // Pack Regalo: precio fijo, solo en efectivo, sin promos ni descuentos, y sale del stock del local.
  const origenPack = permitidos?.[0] || sucursal;
  if (packs) {
    if (!Number.isInteger(packs) || packs < 0 || packs > MAX_PACKS) falla("Cantidad de packs inválida");
    if (!PACK.locales.includes(origenPack) || !origenOk(sucursal, origenPack, permitidos)) falla(`El ${PACK.nombre} se vende solo en los locales`);
    if (cuenta || pagos.length !== 1 || pagos[0].medioId !== "efectivo" || pagos[0].monto !== null) falla(`El ${PACK.nombre} se paga SOLO en efectivo (toda la compra). Si quiere pagar lo demás de otra forma, hacé dos ventas.`);
  }
  // Producto de feria: solo en los locales que dice la config (White) y solo en efectivo (toda la compra).
  if (itemsPedidos.some((i) => esFeria(i.sku))) {
    if (!empresa.feria.locales.includes(sucursal)) falla(`El ${empresa.feria.nombre} se vende solo en ${empresa.feria.locales.map(nombreSucursal).join(" o ")}`);
    if (cuenta || pagos.length !== 1 || pagos[0].medioId !== "efectivo" || pagos[0].monto !== null) falla(`El ${empresa.feria.nombre} se paga SOLO en efectivo (toda la compra). Si quiere pagar lo demás de otra forma, hacé dos ventas.`);
  }
  if ([...itemsPedidos, ...regalosPedidos].some((i) => esDelPackSolo(i.sku))) falla(`Los soquetes sueltos x3 son solo para el ${PACK.nombre}`);
  // Venta A CUENTA de un cliente mayorista (solo Deposito): el medio se acuerda al vender y el precio sale con ese medio; no entra plata a la caja
  // (queda como deuda del cliente en valor de lista). No se mezcla con notas de credito ni con pagos en partes.
  if (cuenta) pagos = [{ medioId: cuenta.medio, monto: null }];
  const especial = especialPedido ? validarEspecial(especialPedido, sucursal) : null;
  if (itemsPedidos.length === 0 && !packs) falla("No hay prendas en la venta");
  for (const i of itemsPedidos) {
    if (!Number.isInteger(i.cant) || i.cant < 1) falla("Cantidad inválida");
    if (!origenOk(sucursal, i.origen || permitidos?.[0] || sucursal, permitidos)) falla("Esta cuenta no puede vender con el stock de otra sucursal");
    const f = i.faltante;
    if (f && !(f.modo === "sin_cargar" || (f.modo === "traer" && esSucursal(f.desde) && f.desde !== (i.origen || sucursal)))) falla("Datos inválidos para vender sin stock");
  }
  // Siempre se bloquean las prendas en el mismo orden (por SKU y origen): dos ventas al mismo tiempo no se traban entre si.
  const items = itemsPedidos.map((i) => ({ ...i, origen: i.origen || permitidos?.[0] || sucursal })).sort((a, b) => a.sku.localeCompare(b.sku) || a.origen.localeCompare(b.origen));
  // Un mismo SKU de un mismo origen no puede aparecer dos veces (se controla el stock sobre el total).
  if (new Set(items.map((i) => `${i.sku}|${i.origen}`)).size !== items.length) falla("Hay una prenda repetida en la venta");
  for (const g of regalosPedidos) {
    if (!Number.isInteger(g.cant) || g.cant < 1) falla("Cantidad de cortesía inválida");
    if (!origenOk(sucursal, g.origen || permitidos?.[0] || sucursal, permitidos)) falla("Esta cuenta no puede dar stock de otra sucursal");
  }
  const regalos = regalosPedidos.map((g) => ({ ...g, origen: g.origen || permitidos?.[0] || sucursal })).sort((a, b) => a.sku.localeCompare(b.sku) || a.origen.localeCompare(b.origen));
  if (new Set(regalos.map((g) => `${g.sku}|${g.origen}`)).size !== regalos.length) falla("Hay una cortesía repetida");
  return tx(async (c) => {
    // Un reintento del mismo cobro (misma clave) devuelve la venta ya registrada en vez de duplicarla.
    if (clave) {
      await c.query("select pg_advisory_xact_lock(hashtext($1))", [clave]);
      const previa = await c.query<{ id: number }>("select id::int as id from ventas where clave = $1", [clave]);
      if (previa.rows[0]) {
        if ((await c.query("select 1 from ventas_anuladas where venta_id = $1", [previa.rows[0].id])).rowCount) return falla("Esa venta ya se registró y después fue anulada. Volvé a armarla desde cero.");
        return { ...(await ticketDeVenta(c, previa.rows[0].id)), nueva: false };
      }
    }
    const vend = await vendedorDeVenta(c, vendedorId);
    const otro = await vendedorDeVenta(c, compartidoId);
    if (otro && (!vend || vend.id === otro.id)) falla("Para compartir la comisión elegí dos vendedores distintos.");
    if (otro && cuenta) falla("Las ventas a cuenta no comparten comisión: comisiona el vendedor del cliente.");
    const cli = cuenta ? await prepararVentaACuenta(c, sucursal, cuenta.clienteId, cuenta.medio) : null;
    const mr = await c.query<MedioPago>('select id, nombre, ajuste_pct::float8 as "ajustePct" from medios_pago where activo');
    const pctEfectivo = mr.rows.find((m) => m.id === "efectivo")?.ajustePct ?? 0;
    if (packs) {
      if (Math.round(PACK.lista * (1 + pctEfectivo / 100)) !== PACK.precio) falla(`Cambió el descuento de efectivo: hay que revisar el precio del ${PACK.nombre}. Avisá a la oficina.`);
      // Se bloquea todo lo que puede tocar esta venta, siempre en el mismo orden, antes de descontar nada.
      const skus = [...new Set([...items.map((i) => i.sku), PACK.remera, PACK.boxer, PACK.docena, PACK.porcion])];
      await c.query("select 1 from stock where sku = any($1) order by sku, sucursal_id for update", [skus]);
    }
    const prods: Producto[] = [];
    for (const i of items) {
      const p = await productoPorSku(i.sku, c);
      if (!p) return falla(`La prenda ${i.sku} ya no existe o fue dada de baja`);
      let hay = await stockActual(c, p.sku, i.origen);
      if (hay < i.cant && i.faltante) {
        const falta = i.cant - Math.max(0, hay);
        const aca = nombreSucursal(i.origen);
        if (i.faltante.modo === "traer") {
          const desde = i.faltante.desde;
          const hayAlla = await stockActual(c, p.sku, desde);
          if (hayAlla < falta) falla(`En ${nombreSucursal(desde)} el sistema tiene ${Math.max(0, hayAlla)} de ${p.nombre}: no alcanza para pasar ${falta} a ${aca}`);
          await sumarStock(c, p.sku, desde, -falta);
          await sumarStock(c, p.sku, i.origen, falta);
          await mov(c, p.sku, falta, desde, i.origen, "traslado", { motivo: `Venta sin stock: estaba en ${aca} y el sistema la tenía en ${nombreSucursal(desde)}` });
        } else {
          await sumarStock(c, p.sku, i.origen, falta);
          await mov(c, p.sku, falta, null, i.origen, "ajuste", { motivo: `Venta sin stock: estaba en ${aca} sin cargar` });
        }
        hay = await stockActual(c, p.sku, i.origen);
      }
      if (hay < i.cant) {
        falla(hay <= 0
          ? `${p.nombre} no tiene stock en ${nombreSucursal(i.origen)}`
          : `De ${p.nombre} solo hay ${hay} en ${nombreSucursal(i.origen)}`);
      }
      prods.push(precioEn(p, i.origen)); // se cobra el precio de la etiqueta que tiene la sucursal de donde sale
    }
    // Promos "a mano": el vendedor la toco en la fila de la prenda. El servidor controla que exista, que valga hoy en este local para ese producto
    // y con estos medios de pago; el renglon queda con el precio ya rebajado (precio_original guarda el de lista).
    const vigentes = await promosVigentes(sucursal, c);
    const manuales = items.map((it, i) => {
      if (!it.promoManualId) return null;
      if (especial) return falla("El descuento especial no se suma a una promo a mano: sacá una de las dos.");
      const pm = vigentes.find((x) => x.id === it.promoManualId && aplicaManual(x, { sku: prods[i].sku, tipo: prods[i].tipo }));
      if (!pm) return falla(`La promo a mano ya no vale para ${prods[i].nombre}. Sacala de la prenda y volvé a cobrar.`);
      if (prods[i].preciosMedio) return falla(`${prods[i].nombre} tiene precios propios por medio de pago: no admite promo a mano.`);
      if (!valeConMedios(pm, pagos.map((x) => x.medioId))) return falla(`La promo ${pm.nombre} vale solo con ${pm.medios.join(" o ")}.`);
      if (!esManualNxm(pm) && precioConManual(pm, prods[i].precio) >= prods[i].precio) return falla(`La promo ${pm.nombre} no baja el precio de ${prods[i].nombre}.`);
      return pm;
    });
    const precios = prods.map((p, i) => (manuales[i] ? precioConManual(manuales[i]!, p.precio) : p.precio));
    const subtotal = prods.reduce((s, _p, i) => s + precios[i] * items[i].cant, 0);
    // Promo automatica: la elige el servidor con las promos de la base (lo que diga la pantalla no cuenta). El descuento especial la reemplaza.
    // Las prendas con promo a mano no entran en las automaticas.
    // Las promos NxM a mano (3x2 solo en algunos talles) cuentan solo las prendas marcadas por el vendedor.
    const auto = especial ? { promo: null, descuento: 0, detalle: null } : mejorPromoConManuales(promosParaMedios(vigentes, pagos.map((p) => p.medioId)),
      prods.map((p, i) => ({ tipo: p.tipo, sku: p.sku, precio: precios[i], cant: manuales[i] && !esManualNxm(manuales[i]!) ? 0 : items[i].cant, manualId: manuales[i] && esManualNxm(manuales[i]!) ? manuales[i]!.id : null })));
    const descuento = especial ? descuentoEspecial(subtotal, especial.pct) : auto.descuento;
    const nombresManual = [...new Set(manuales.filter((x): x is Promo => !!x && !esManualNxm(x)).map((x) => x.nombre))];
    const promoNombre = especial?.curvaPlus ? `${empresa.curvaPlus.nombre} (${especial.pct}%)` : especial ? `Descuento especial (${especial.pct}%)`
      : [auto.promo ? `Promo${auto.promo.manual ? " a mano" : ""} ${auto.promo.nombre}` : "", ...nombresManual.map((n) => `Promo a mano ${n}`)].filter(Boolean).join(" + ") || null;
    // Lo que se paga a "precio de lista" despues de la promo: sobre eso se aplican los medios de pago.
    const neto = subtotal - descuento;
    // Pagos con nota de credito ("nota:N000001"): se bloquea la nota, se valida y entra como un medio mas con su propio ajuste.
    const notas = new Map<string, { id: number; saldo: number }>();
    // Una promo "sin descuento de efectivo" (feria, mayorista): los medios con descuento pasan a 0% (precio unico; ver mediosParaPromo).
    // Productos unicos (precio a mano por medio): cada medio toma el % que da el carrito. Con una promo de precio unico no se usan.
    const sinDescEfvo = (!!auto.promo && !auto.promo.descuentoEfectivo) || manuales.some((x) => x && !esManualNxm(x) && !x.descuentoEfectivo);
    const medios = sinDescEfvo ? mediosParaPromo(mr.rows, { descuentoEfectivo: false })
      : mediosDelCarrito(mr.rows, prods.map((p, i) => ({ precio: precios[i], preciosMedio: p.preciosMedio, cant: items[i].cant })));
    const pagosOk: PagoEntrada[] = [];
    for (const p of pagos) {
      if (!p.medioId.toLowerCase().startsWith("nota:")) { pagosOk.push(p); continue; }
      const cod = p.medioId.slice(5).trim().toUpperCase();
      if (notas.has(cod)) return falla(`La ${nombreVale(cod).toLowerCase()} ${cod} está repetida`);
      const n = await c.query<{ id: number; saldo: number; ajustePct: number }>(
        `select id::int as id, saldo, ajuste_pct::float8 as "ajustePct" from notas_credito where codigo = $1 for update`,
        [cod],
      );
      const nota = n.rows[0];
      if (!nota) return falla(`No existe la ${nombreVale(cod).toLowerCase()} ${cod}`);
      if (nota.saldo <= 0) return falla(`La ${nombreVale(cod).toLowerCase()} ${cod} ya fue usada: no tiene saldo`);
      if (p.monto === null || p.monto > nota.saldo) return falla(`La ${nombreVale(cod).toLowerCase()} ${cod} tiene ${nota.saldo} de saldo`);
      notas.set(cod, { id: nota.id, saldo: nota.saldo });
      medios.push({ id: `nota:${cod}`, nombre: `${nombreVale(cod)} ${cod}`, ajustePct: nota.ajustePct });
      pagosOk.push({ medioId: `nota:${cod}`, monto: p.monto });
    }
    // Con packs, lo demas se calcula como siempre y los packs se suman aparte a precio fijo (si solo hay packs no hay nada que calcular).
    const resto = items.length ? calcularPagos(neto, medios, pagosOk) : { ok: true as const, pagos: [], total: 0 };
    if (!resto.ok) return falla(resto.motivo);
    const conPacks = sumarPacks(resto.pagos, packs, pctEfectivo);
    const calc = { pagos: conPacks, total: conPacks.reduce((t, p) => t + p.monto, 0) };
    const subtotalVenta = subtotal + packs * PACK.lista, netoVenta = neto + packs * PACK.lista;
    // Control de seguridad: las cuentas tienen que cerrar siempre. Si algo no cierra, la venta no se registra.
    const sumaMontos = calc.pagos.reduce((t, p) => t + p.monto, 0);
    const sumaLista = calc.pagos.reduce((t, p) => t + p.valorLista, 0);
    if (sumaMontos !== calc.total || Math.abs(sumaLista - netoVenta) > 1 || calc.pagos.some((p) => p.monto < 0) || descuento < 0 || neto < 0) {
      console.error("[venta] las cuentas no cierran", { subtotal: subtotalVenta, descuento, total: calc.total, sumaMontos, sumaLista, pagos: calc.pagos });
      return falla("Las cuentas de la venta no cierran. No se registró nada: avisá a quien administra el sistema.");
    }
    const total = calc.total;
    if (totalEsperado !== undefined && totalEsperado !== total) {
      return falla(`Cambiaron los precios o las promos (si no se corrige, quitá las prendas y escanealas de nuevo): el total ahora es $ ${total.toLocaleString("es-AR")} (la pantalla decía $ ${totalEsperado.toLocaleString("es-AR")}). Avisale al cliente y tocá Cobrar de nuevo.`);
    }
    const unico = calc.pagos.length === 1 ? calc.pagos[0] : null;
    const v = await c.query<{ id: number; codigo: string; creado_en: Date }>(
      `insert into ventas (sucursal_id, subtotal_lista, medio_pago_id, ajuste_medio_pago, ajuste_pct_usado, total, clave, usuario_id,
         descuento_promo, promo_id, promo_nombre, especial_pct, especial_motivo, especial_autorizo, vendedor_id, vendedor_nombre, vendedor_sucursal_id, cliente_mayorista_id, medio_acordado)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19) returning id, codigo, creado_en`,
      [sucursal, subtotalVenta, cli ? "a_cuenta" : unico ? (unico.medioId.startsWith("nota:") ? "nota_credito" : unico.medioId) : null, total - netoVenta, unico?.pct ?? null, total, clave ?? null, usuarioEnCurso()?.id ?? null,
        descuento, auto.promo?.id ?? null, promoNombre, especial?.pct ?? null, especial?.motivo ?? null, especial?.autorizo ?? null,
        vend?.id ?? null, vend?.nombre ?? null, vend?.sucursalId ?? null, cli?.id ?? null, cli ? cuenta!.medio : null],
    );
    const ventaId = Number(v.rows[0].id);
    // Comision compartida (mitad y mitad): el segundo vendedor queda aparte.
    if (otro) await c.query(
      "insert into venta_compartida (venta_id, vendedor_id, vendedor_nombre, vendedor_sucursal_id, asignado_por, usuario_id) values ($1, $2, $3, $4, $5, $6)",
      [ventaId, otro.id, otro.nombre, otro.sucursalId, usuarioEnCurso()?.nombre ?? "sistema", usuarioEnCurso()?.id ?? null]);
    for (const p of calc.pagos) {
      const nota = p.medioId.startsWith("nota:") ? notas.get(p.medioId.slice(5)) : undefined;
      await c.query(
        "insert into venta_pagos (venta_id, medio_pago_id, monto, valor_lista, ajuste_pct_usado, nota_credito_id) values ($1, $2, $3, $4, $5, $6)",
        [ventaId, nota ? "nota_credito" : cli ? "a_cuenta" : p.medioId, p.monto, p.valorLista, p.pct, nota?.id ?? null],
      );
      if (nota) await c.query("update notas_credito set saldo = saldo - $2 where id = $1", [nota.id, p.monto]);
    }
    let cuentaTicket: { cliente: string; medio: string; saldoLista: number; saldoTransferencia: number; saldoEfectivo: number } | undefined;
    if (cli) {
      const u = usuarioEnCurso();
      const anotada = await anotarVentaACuenta(c, { cliente: cli, ventaId, valorLista: calc.pagos[0].valorLista, monto: total, medio: cuenta!.medio, autorizo: cuenta!.autorizo, usuario: { id: u?.id ?? null, nombre: u?.nombre ?? "sistema" } });
      if (anotada.superoLimite) await auditar("cuenta_limite_superado", { cliente: cli.nombre, clienteId: cli.id, venta: v.rows[0].codigo, valorLista: calc.pagos[0].valorLista, autorizo: cuenta!.autorizo }, { db: c });
      const saldoLista = cli.saldo + calc.pagos[0].valorLista;
      const pe = mr.rows.find((m) => m.id === "efectivo")?.ajustePct ?? 0, pt = mr.rows.find((m) => m.id === "transferencia")?.ajustePct ?? 0;
      cuentaTicket = { cliente: cli.nombre, medio: cuenta!.medio, saldoLista, saldoTransferencia: Math.round(saldoLista * (1 + pt / 100)), saldoEfectivo: Math.round(saldoLista * (1 + pe / 100)) };
    }
    const sinCambio = prods.map((p, i) => esFeria(p.sku) || !!(auto.promo?.sinCambio && auto.detalle?.entran[i]) || !!(manuales[i] && !esManualNxm(manuales[i]!) && manuales[i]!.sinCambio));
    for (const [idx, p] of prods.entries()) {
      const cant = items[idx].cant;
      await c.query(
        "insert into venta_items (venta_id, sku, nombre, precio_lista, cantidad, sin_cambio, stock_de, precio_original, promo_manual_id, promo_manual_nombre) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
        [ventaId, p.sku, p.nombre, precios[idx], cant, sinCambio[idx], items[idx].origen === sucursal ? null : items[idx].origen,
          manuales[idx] && !esManualNxm(manuales[idx]!) ? p.precio : null, manuales[idx]?.id ?? null, manuales[idx]?.nombre ?? null],
      );
      await sumarStock(c, p.sku, items[idx].origen, -cant);
      await mov(c, p.sku, cant, items[idx].origen, null, "venta", { ventaId, ...(items[idx].origen !== sucursal ? { motivo: `Vendido desde ${nombreSucursal(sucursal)} con stock de ${nombreSucursal(items[idx].origen)}` } : {}) });
    }
    // Pack Regalo: tres renglones (remera, boxer, soquetes) que juntos valen el precio de lista del pack. Solo la remera tiene cambio.
    const itemsPack: { sku: string; nombre: string; precio: number; cant: number; sinCambio: boolean }[] = [];
    if (packs) {
      const parte = async (sku: string) => (await productoPorSku(sku, c)) ?? falla(`El ${PACK.nombre} no está configurado (falta ${sku}). Avisá a la oficina.`);
      const remera = precioEn(await parte(PACK.remera), origenPack), boxer = precioEn(await parte(PACK.boxer), origenPack);
      const porcion = await parte(PACK.porcion), docena = await parte(PACK.docena);
      const partes = repartirPack(remera.precio, boxer.precio) ?? falla(`Los precios del ${PACK.nombre} no cierran. Avisá a la oficina.`);
      // Si no alcanzan las porciones sueltas, se abren docenas: sale la docena y entran las porciones.
      const abrir = docenasAAbrir(packs, await stockActual(c, porcion.sku, origenPack));
      if (abrir) {
        if ((await stockActual(c, docena.sku, origenPack)) < abrir) falla(`No alcanzan las medias en ${nombreSucursal(origenPack)} para armar el ${PACK.nombre}`);
        await sumarStock(c, docena.sku, origenPack, -abrir);
        await mov(c, docena.sku, abrir, origenPack, null, "ajuste", { ventaId, motivo: MOTIVO_DOCENA });
        await sumarStock(c, porcion.sku, origenPack, abrir * PACK.porcionesPorDocena);
        await mov(c, porcion.sku, abrir * PACK.porcionesPorDocena, null, origenPack, "ajuste", { ventaId, motivo: MOTIVO_DOCENA });
      }
      for (const [prod, precio, sinCambioPack] of [[remera, partes.remera, false], [boxer, partes.boxer, true], [porcion, partes.medias, true]] as const) {
        const hay = await stockActual(c, prod.sku, origenPack);
        if (hay < packs) falla(`Para el ${PACK.nombre} no alcanza ${prod.nombre} en ${nombreSucursal(origenPack)} (quedan ${Math.max(0, hay)})`);
        const nombre = PREFIJO_PACK + prod.nombre;
        await c.query(
          "insert into venta_items (venta_id, sku, nombre, precio_lista, cantidad, sin_cambio, stock_de) values ($1, $2, $3, $4, $5, $6, $7)",
          [ventaId, prod.sku, nombre, precio, packs, sinCambioPack, origenPack === sucursal ? null : origenPack]);
        await sumarStock(c, prod.sku, origenPack, -packs);
        await mov(c, prod.sku, packs, origenPack, null, "venta", { ventaId });
        itemsPack.push({ sku: prod.sku, nombre, precio, cant: packs, sinCambio: sinCambioPack });
      }
    }
    // Regalos de la empresa con esta compra: salen del stock sin cobrar (despues de lo vendido, asi el stock alcanza para las dos cosas).
    const regalosTicket: { sku: string; nombre: string; cant: number }[] = [];
    for (const g of regalos) {
      const p = await productoPorSku(g.sku, c);
      if (!p) return falla(`La prenda ${g.sku} ya no existe o fue dada de baja`);
      const hay = await stockActual(c, p.sku, g.origen);
      if (hay < g.cant) falla(`Para dar ${g.cant} de ${p.nombre} como cortesía no alcanza el stock de ${nombreSucursal(g.origen)} (quedan ${Math.max(0, hay)} después de lo vendido)`);
      await sumarStock(c, p.sku, g.origen, -g.cant);
      await mov(c, p.sku, g.cant, g.origen, null, "ajuste", { ventaId, motivo: `${PREFIJO_RETIRO}con la compra del ticket ${v.rows[0].codigo}` });
      regalosTicket.push({ sku: p.sku, nombre: p.nombre, cant: g.cant });
    }
    if (regalosTicket.length) {
      await auditar("retiro_empresa", { sucursal, venta: v.rows[0].codigo, unidades: regalosTicket.reduce((s, g) => s + g.cant, 0), items: regalosTicket }, { db: c });
    }
    // En la misma transaccion: si la venta se registra, el descuento especial queda auditado (y un reintento no lo duplica).
    if (especial) {
      await auditar(especial.curvaPlus ? "curva_plus" : "descuento_especial", { venta: v.rows[0].codigo, sucursal, pct: especial.pct, monto: descuento, motivo: especial.motivo, autorizo: especial.autorizo }, { db: c });
    }
    return {
      nueva: true,
      codigo: v.rows[0].codigo,
      fecha: v.rows[0].creado_en.toISOString(),
      subtotal: subtotalVenta,
      promo: promoNombre && descuento > 0 ? { nombre: promoNombre, monto: descuento } : undefined,
      ajuste: total - netoVenta,
      total,
      pagos: calc.pagos,
      cuenta: cuentaTicket,
      items: [...prods.map((p, i) => ({ sku: p.sku, nombre: p.nombre, precio: p.precio, cant: items[i].cant, sinCambio: sinCambio[i] || undefined })),
        ...itemsPack.map((i) => ({ ...i, sinCambio: i.sinCambio || undefined }))],
      regalos: regalosTicket.length ? regalosTicket : undefined,
    };
  });
}

// Regalos de la empresa que se dieron con una venta (para el ticket y para anularla).
async function regalosDeVenta(c: PoolClient, ventaId: number) {
  const r = await c.query<{ sku: string; nombre: string; cant: number; desde: string }>(
    `select m.sku, p.nombre, m.cantidad as cant, m.desde from movimientos m join productos p on p.sku = m.sku
      where m.venta_id = $1 and m.tipo = 'ajuste' and ${SQL_ES_CORTESIA} order by m.id`, [ventaId]);
  return r.rows;
}

// Arma de nuevo el ticket de una venta ya registrada (para devolverlo si el cobro se reintenta).
async function ticketDeVenta(c: PoolClient, id: number) {
  const v = await c.query<{ codigo: string; creado_en: Date; subtotal_lista: number; total: number; descuento_promo: number; promo_nombre: string | null }>(
    "select codigo, creado_en, subtotal_lista, total, descuento_promo, promo_nombre from ventas where id = $1", [id]);
  const desc = v.rows[0].descuento_promo;
  const it = await c.query<{ sku: string; nombre: string; precio: number; cant: number; sinCambio?: boolean }>(
    `select sku, nombre, precio_lista as precio, cantidad as cant, case when sin_cambio then true end as "sinCambio" from venta_items where venta_id = $1 order by id`, [id]);
  const pg = await c.query<{ medioId: string; nombre: string; pct: number; monto: number; valorLista: number; codigo: string | null }>(
    `select case when p.nota_credito_id is null then p.medio_pago_id else 'nota:' || n.codigo end as "medioId",
       case when p.nota_credito_id is null then m.nombre when n.codigo like 'G%' then 'Gift card ' || n.codigo else 'Nota de crédito ' || n.codigo end as nombre,
       p.ajuste_pct_usado::float8 as pct, p.monto, p.valor_lista as "valorLista", n.codigo
     from venta_pagos p join medios_pago m on m.id = p.medio_pago_id left join notas_credito n on n.id = p.nota_credito_id
     where p.venta_id = $1 order by p.id`, [id]);
  return {
    codigo: v.rows[0].codigo, fecha: v.rows[0].creado_en.toISOString(), subtotal: v.rows[0].subtotal_lista,
    promo: desc > 0 ? { nombre: v.rows[0].promo_nombre ?? "Promo", monto: desc } : undefined, ajuste: v.rows[0].total - (v.rows[0].subtotal_lista - desc),
    total: v.rows[0].total, pagos: pg.rows.map((p) => ({ medioId: p.medioId, nombre: p.nombre, pct: p.pct, monto: p.monto, valorLista: p.valorLista })), items: it.rows.map((x) => ({ ...x, sinCambio: x.sinCambio ?? undefined })),
    regalos: await regalosDeVenta(c, id).then((g) => (g.length ? g.map((x) => ({ sku: x.sku, nombre: x.nombre, cant: x.cant })) : undefined)),
  };
}

// Ventas de una sucursal entre dos dias (hora de Argentina, ambos incluidos), de la mas vieja a la mas nueva: para encontrar la compra
// de un cliente que perdio el ticket. Solo la consulta quien puede devolver, y un local ve solo las suyas.
export async function ventasListado(sucursal: string, desde: string, hasta: string): Promise<VentaListada[]> {
  if (!esSucursal(sucursal)) falla("Sucursal inexistente");
  const fecha = /^\d{4}-\d{2}-\d{2}$/;
  if (!fecha.test(desde) || !fecha.test(hasta) || desde > hasta) falla("Fechas inválidas");
  const dias = (Date.parse(hasta) - Date.parse(desde)) / 86_400_000;
  if (!(dias >= 0 && dias <= 62)) falla("Elegí un período de hasta 2 meses");
  const r = await pool.query<{ codigo: string; fecha: Date; total: number; unidades: number; medios: string | null; devuelta: boolean; anulada: boolean; pagos: { medio: string; monto: number }[]; items: { nombre: string; cantidad: number }[] }>(
    `select v.codigo, v.creado_en as fecha, v.total, v.id,
       (select coalesce(sum(vi.cantidad), 0)::int from venta_items vi where vi.venta_id = v.id) as unidades,
       (select string_agg(distinct case when p.nota_credito_id is null then m.nombre when exists (select 1 from gift_cards g where g.nota_id = p.nota_credito_id) then 'Gift card' else 'Nota de crédito' end, ' + ')
          from venta_pagos p join medios_pago m on m.id = p.medio_pago_id where p.venta_id = v.id) as medios,
       exists (select 1 from notas_credito n where n.venta_id = v.id) as devuelta,
       exists (select 1 from ventas_anuladas va where va.venta_id = v.id) as anulada,
       (select coalesce(json_agg(json_build_object('medio', case when p.nota_credito_id is null then m.nombre when exists (select 1 from gift_cards g where g.nota_id = p.nota_credito_id) then 'Gift card' else 'Nota de crédito' end, 'monto', p.monto) order by p.id), '[]'::json)
          from venta_pagos p join medios_pago m on m.id = p.medio_pago_id where p.venta_id = v.id) as pagos,
       (select coalesce(json_agg(json_build_object('nombre', vi.nombre, 'cantidad', vi.cantidad) order by vi.id), '[]'::json)
          from venta_items vi where vi.venta_id = v.id) as items
     from ventas v
     where v.sucursal_id = $1
       and v.creado_en >= ($2::date::timestamp at time zone 'America/Argentina/Buenos_Aires')
       and v.creado_en <  (($3::date + 1)::timestamp at time zone 'America/Argentina/Buenos_Aires')
     order by v.creado_en, v.id limit 2000`,
    [sucursal, desde, hasta],
  );
  return r.rows.map((x) => ({ codigo: x.codigo, fecha: x.fecha.toISOString(), total: x.total, unidades: x.unidades, medios: x.medios ?? "", devuelta: x.devuelta, anulada: x.anulada, pagos: x.pagos, items: x.items }));
}

// Marca una compra como regalo (se va a imprimir su ticket de regalo): desde ahora se puede cambiar hasta 30 dias en vez de 15.
// Solo se marca si todavia esta dentro de los 15 dias de siempre (no sirve para revivir una compra vencida); si ya estaba marcada, sigue valiendo.
// Devuelve cuantos dias de cambio le corresponden, para que el ticket diga lo mismo que el sistema.
export async function marcarRegalo(codigo: string, soloSucursal: string | null, usuarioId: number | null) {
  const cod = codigo.trim().toUpperCase();
  if (!ES_CODIGO_VENTA.test(cod)) return falla("Código de ticket inválido");
  const v = await pool.query<{ id: number; sucursal_id: string; vieja: boolean }>(
    `select id::int as id, sucursal_id, creado_en < now() - interval '${DIAS_DEVOLUCION} days' as vieja from ventas where codigo = $1`, [cod]);
  const venta = v.rows[0];
  if (!venta) return falla(`No existe la venta ${cod}`);
  if (soloSucursal && venta.sucursal_id !== soloSucursal) return falla(`Esa compra se hizo en ${nombreSucursal(venta.sucursal_id)}.`);
  if ((await pool.query("select 1 from ventas_anuladas where venta_id = $1", [venta.id])).rowCount) return falla(`La venta ${cod} fue anulada.`);
  if ((await pool.query("select 1 from ventas_regalo where venta_id = $1", [venta.id])).rowCount) return { dias: DIAS_DEVOLUCION_REGALO, nueva: false };
  if (venta.vieja) return { dias: DIAS_DEVOLUCION, nueva: false };
  await pool.query("insert into ventas_regalo (venta_id, usuario_id) values ($1, $2) on conflict do nothing", [venta.id, usuarioId]);
  return { dias: DIAS_DEVOLUCION_REGALO, nueva: true };
}

// Ticket de una venta ya cobrada, para reimprimirlo (el cliente lo perdio o salio mal). Un local solo reimprime los suyos.
export async function ticketPorCodigo(codigo: string, soloSucursal: string | null = null) {
  const cod = codigo.trim().toUpperCase();
  if (!ES_CODIGO_VENTA.test(cod)) return falla("Código de ticket inválido");
  const v = await pool.query<{ id: number; sucursal_id: string }>("select id::int as id, sucursal_id from ventas where codigo = $1", [cod]);
  if (!v.rows[0]) return falla(`No existe la venta ${cod}`);
  if (soloSucursal && v.rows[0].sucursal_id !== soloSucursal) return falla(`Esa compra se hizo en ${nombreSucursal(v.rows[0].sucursal_id)}.`);
  if ((await pool.query("select 1 from ventas_anuladas where venta_id = $1", [v.rows[0].id])).rowCount) return falla(`La venta ${cod} fue anulada: no se reimprime.`);
  const c = await pool.connect();
  try {
    return { ...(await ticketDeVenta(c, v.rows[0].id)), sucursal: v.rows[0].sucursal_id };
  } finally {
    c.release();
  }
}

// Caja del dia de una sucursal: plata cobrada en cada medio (un pago mixto cuenta en cada medio que uso).
export async function ventasDeHoy(sucursal: string) {
  if (!esSucursal(sucursal)) falla("Sucursal inexistente");
  // Rango de hoy (hora de Argentina) para que use el indice por local y fecha.
  const hoy = `v.creado_en >= (date_trunc('day', now() at time zone 'America/Argentina/Buenos_Aires') at time zone 'America/Argentina/Buenos_Aires')`;
  const r = await pool.query<{ id: string; nombre: string; ventas: number; total: number }>(
    `select pg.medio_pago_id as id, m.nombre, count(distinct pg.venta_id)::int as ventas, coalesce(sum(pg.monto), 0)::float8 as total
     from venta_pagos pg join ventas v on v.id = pg.venta_id join medios_pago m on m.id = pg.medio_pago_id
     where v.sucursal_id = $1 and ${hoy} and ${NO_ANULADA} and pg.medio_pago_id <> 'a_cuenta' group by pg.medio_pago_id, m.nombre order by m.nombre`,
    [sucursal],
  );
  // Plata que pagaron hoy los clientes mayoristas (efectivo y transferencia): entra a la caja del Deposito.
  for (const x of await cobrosCuentasDelDia(sucursal, new Date().toLocaleDateString("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }))) {
    const f = r.rows.find((y) => y.id === x.id);
    if (f) f.total += x.monto; else r.rows.push({ id: x.id, nombre: x.nombre, ventas: 0, total: x.monto });
  }
  // Gift cards vendidas hoy: tambien es plata que entro a la caja.
  for (const x of await cobrosGiftCards(sucursal, new Date().toLocaleDateString("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }))) {
    const f = r.rows.find((y) => y.id === x.id);
    if (f) f.total += x.monto; else r.rows.push({ id: x.id, nombre: x.nombre, ventas: 0, total: x.monto });
  }
  const n = await pool.query<{ n: number }>(`select count(*)::int as n from ventas v where v.sucursal_id = $1 and ${hoy} and ${NO_ANULADA}`, [sucursal]);
  return { filas: r.rows, ventas: n.rows[0].n };
}

// Cambia nombre y/o precio de una prenda. Si cambia el precio SIEMPRE se avisa a las sucursales que la tienen para reetiquetar.
// `reetiquetar` (lo normal): cada sucursal sigue cobrando el precio de su etiqueta hasta que pega la nueva.
// `reetiquetar: false` (correccion de un error): la caja cobra el precio nuevo enseguida.
export async function editar(sku: string, a: { nombre: string; precio: number; reetiquetar?: boolean }) {
  const nombre = capitalizar(a.nombre);
  if (!nombre) falla("El nombre no puede quedar vacío");
  if (!Number.isInteger(a.precio) || a.precio <= 0) falla("Ingresá un precio válido");
  try {
    await tx(async (c) => {
      const p = await productoPorSku(sku, c);
      if (!p) return falla("No existe el producto");
      await c.query("update productos set nombre = $2, nombre_norm = $3 where sku = $1", [p.sku, nombre, normalizar(nombre)]);
      if (p.precio === a.precio) return;
      // Producto unico: el efectivo cargado a mano se conserva (nunca por encima de la lista); los demas medios van a la lista.
      const mediosNuevos = p.preciosMedio ? Object.fromEntries(Object.entries(p.preciosMedio).map(([m, v]) => [m, m === "efectivo" ? Math.min(v, a.precio) : a.precio])) : null;
      await registrarCambio(c, [{ sku: p.sku, lista: p.precio, medios: p.preciosMedio, nueva: a.precio, mediosNuevos }], { modo: "precio", valor: a.precio, redondeo: 1, origen: "buscar" });
      // Correccion de un error: la caja cobra el precio nuevo YA, pero los locales que la tienen igual quedan avisados para reetiquetar.
      if (a.reetiquetar === false) await c.query("update precios_pendientes set cobra_nuevo = true where sku = $1 and cerrado_en is null", [p.sku]);
    });
  } catch (e) {
    if ((e as { code?: string }).code === "23505") falla("Ya existe otro producto con ese mismo nombre y precio");
    throw e;
  }
  return (await productoPorSku(sku))!;
}

export async function ajustarStock(sku: string, sucursal: string, nueva: number, motivo: string) {
  if (!esSucursal(sucursal)) falla("Sucursal inexistente");
  if (!Number.isInteger(nueva) || nueva < 0) falla("La cantidad tiene que ser un entero desde 0");
  if (!motivo.trim()) falla("Indicá el motivo del ajuste");
  return tx(async (c) => {
    const p = await productoPorSku(sku, c);
    if (!p) return falla("No existe el producto");
    const actual = await stockActual(c, p.sku, sucursal);
    const delta = nueva - actual;
    if (delta === 0) falla("La cantidad es la misma que ya figura");
    await sumarStock(c, p.sku, sucursal, delta);
    await mov(c, p.sku, Math.abs(delta), delta < 0 ? sucursal : null, delta > 0 ? sucursal : null, "ajuste", { motivo: motivo.trim() });
    return (await productoPorSku(p.sku, c))!;
  });
}

// Saca prendas que figuran "en camino" a una sucursal (se mandaron de mas, por error, o no llegaron). Se descuentan de los envios
// pendientes, empezando por el mas nuevo: esa parte vuelve al origen y ahi se da de baja con un ajuste (queda todo registrado).
async function descontarEnCamino(c: PoolClient, sku: string, hasta: string, cuantas: number, motivo: string) {
  const r = await c.query<{ id: number; desde: string; cantidad: number; cantidad_recibida: number }>(
    `select id::int as id, desde, cantidad, cantidad_recibida from traslados
      where sku = $1 and hasta = $2 and estado = 'en_camino' order by creado_en desc, id desc for update`, [sku, hasta]);
  let resto = cuantas;
  for (const t of r.rows) {
    if (resto <= 0) break;
    const quitar = Math.min(resto, t.cantidad - t.cantidad_recibida);
    if (quitar <= 0) continue;
    const queda = t.cantidad - quitar;
    if (queda === 0) await c.query("update traslados set estado = 'devuelto', recibido_en = now() where id = $1", [t.id]);
    else if (queda === t.cantidad_recibida) await c.query("update traslados set cantidad = $2, estado = 'recibido', recibido_en = now() where id = $1", [t.id, queda]);
    else await c.query("update traslados set cantidad = $2 where id = $1", [t.id, queda]);
    await mov(c, sku, quitar, hasta, t.desde, "deshacer", { motivo: `Envío #${t.id}: se descontaron ${quitar} que figuraban en camino a ${nombreSucursal(hasta)}` });
    await mov(c, sku, quitar, t.desde, null, "ajuste", { motivo });
    resto -= quitar;
  }
  return cuantas - resto;
}

export async function ajustarEnCamino(sku: string, hasta: string, nueva: number, motivo: string) {
  if (!esSucursal(hasta)) falla("Sucursal inexistente");
  if (!Number.isInteger(nueva) || nueva < 0) falla("La cantidad tiene que ser un entero desde 0");
  if (!motivo.trim()) falla("Indicá el motivo del ajuste");
  return tx(async (c) => {
    const p = await productoPorSku(sku, c);
    if (!p) return falla("No existe el producto");
    await c.query("select pg_advisory_xact_lock(hashtext($1))", [`camino:${p.sku}:${hasta}`]);
    const r = await c.query<{ n: number }>(
      "select coalesce(sum(cantidad - cantidad_recibida), 0)::int as n from traslados where sku = $1 and hasta = $2 and estado = 'en_camino'", [p.sku, hasta]);
    const actual = r.rows[0].n;
    if (nueva === actual) falla("La cantidad en camino es la misma que ya figura");
    if (nueva > actual) falla(`En camino a ${nombreSucursal(hasta)} solo se puede bajar (figuran ${actual}). Para mandar más, usá Enviar.`);
    await descontarEnCamino(c, p.sku, hasta, actual - nueva, `${motivo.trim()} (en camino a ${nombreSucursal(hasta)})`);
    return (await productoPorSku(p.sku, c))!;
  });
}

// Baja logica: se oculta, pero las ventas y movimientos anteriores se conservan. Lo que estaba en camino tambien se da de baja
// (si no, el local lo seguiria viendo para recibir).
export async function eliminar(sku: string) {
  return tx(async (c) => {
    const p0 = await productoPorSku(sku, c);
    if (!p0) return falla("No existe el producto");
    for (const [hasta, n] of Object.entries(p0.enCamino ?? {})) if (n > 0) await descontarEnCamino(c, p0.sku, hasta, n, "Producto eliminado (estaba en camino)");
    const p = (await productoPorSku(p0.sku, c))!;
    for (const [suc, n] of Object.entries(p.stock)) {
      if (n === 0) continue;
      await sumarStock(c, p.sku, suc, -n);
      await mov(c, p.sku, Math.abs(n), n > 0 ? suc : null, n < 0 ? suc : null, "ajuste", { motivo: "Producto eliminado" });
    }
    await c.query("update productos set activo = false, eliminado_en = now() where sku = $1", [p.sku]);
  });
}


export async function listarMediosPago(): Promise<MedioPago[]> {
  const r = await pool.query<MedioPago>(
    `select id, nombre, ajuste_pct::float8 as "ajustePct" from medios_pago where activo
     order by case id when 'transferencia' then 0 when 'efectivo' then 1 else 2 end, nombre`,
  );
  return r.rows;
}

export async function ingresosDe(sku: string) {
  const r = await pool.query<{ fecha: Date; cantidad: number }>(
    "select creado_en as fecha, cantidad from cargas where sku = $1 order by creado_en desc limit 30",
    [sku.trim().toUpperCase()],
  );
  return r.rows.map((x) => ({ fecha: new Date(x.fecha).toISOString(), cantidad: x.cantidad }));
}

export async function resumenSucursal(sucursal: string) {
  if (!esSucursal(sucursal)) falla("Sucursal inexistente");
  const r = await pool.query<{ prendas: number; modelos: number; valor: number }>(
    `select coalesce(sum(s.cantidad), 0)::float8 as prendas,
            count(*) filter (where s.cantidad > 0)::int as modelos,
            coalesce(sum(s.cantidad * p.precio_lista), 0)::float8 as valor
     from stock s join productos p on p.sku = s.sku where p.activo and s.sucursal_id = $1`,
    [sucursal],
  );
  return r.rows[0];
}

// Traslados de un origen a un destino para armar el remito: lo que sigue en camino o, si se da un dia (AAAA-MM-DD), todo lo enviado ese dia.
export async function trasladosParaRemito(desde: string, hasta: string, dia?: string) {
  const r = await pool.query<FilaTraslado>(
    `${SELECT_TRASLADO} where t.desde = $1 and t.hasta = $2 and t.estado <> 'devuelto'
       and ${dia ? "(t.creado_en at time zone 'America/Argentina/Buenos_Aires')::date = $3::date" : "t.estado = 'en_camino'"}
     order by t.creado_en, t.id`,
    dia ? [desde, hasta, dia] : [desde, hasta],
  );
  return r.rows.map(aTraslado);
}

// ---- Notas de credito: devoluciones ----
const SELECT_NOTA = `
  select n.id::int as id, n.codigo, coalesce((select vv.codigo from ventas vv where vv.id = n.venta_id), '') as "ventaCodigo", n.sucursal_id as sucursal, n.creado_en as creada,
    n.monto_inicial as "montoInicial", n.saldo, n.ajuste_pct::float8 as "ajustePct",
    coalesce((select jsonb_agg(jsonb_build_object('nombre', vi.nombre, 'cantidad', ni.cantidad, 'monto', ni.monto, 'falladas', ni.falladas) order by ni.id)
              from nota_credito_items ni join venta_items vi on vi.id = ni.venta_item_id where ni.nota_id = n.id), '[]'::jsonb) as items
  from notas_credito n`;
type FilaNota = Omit<NotaCredito, "creada" | "estado"> & { creada: Date };
const aNota = (f: FilaNota): NotaCredito => ({
  codigo: f.codigo, ventaCodigo: f.ventaCodigo, sucursal: f.sucursal, creada: new Date(f.creada).toISOString(),
  montoInicial: f.montoInicial, saldo: f.saldo, ajustePct: f.ajustePct, items: f.items,
  estado: f.saldo <= 0 ? "usada" : "vigente",
});

export async function notaPorCodigo(codigo: string) {
  const r = await pool.query<FilaNota>(`${SELECT_NOTA} where n.codigo = $1`, [codigo.trim().toUpperCase()]);
  if (!r.rows[0]) falla(`No existe la nota de crédito ${codigo.trim().toUpperCase()}`);
  return aNota(r.rows[0]);
}

// Con que se pago una venta, en proporcion: la nota de una prenda vale lo que se pago por ella. El descuento de la promo
// (y el ajuste del medio de pago) se reparte entre todas las prendas de la compra: devolver una prenda de un 3x2 no da su precio entero.
// Cuanto se pago por cada peso de lista. Los renglones de un Pack Regalo tienen su propio factor; los demas, el del resto de la compra.
function factoresDeVenta(v: { total: number; subtotal_lista: number }, items: { nombre: string; precio: number; cant: number }[]) {
  const listaPack = items.filter((i) => esItemPack(i.nombre)).reduce((s, i) => s + i.precio * i.cant, 0);
  const lista = v.subtotal_lista - listaPack;
  const resto = lista > 0 ? (v.total - Math.round(listaPack * FACTOR_PACK)) / lista : 1;
  return (nombre: string) => (esItemPack(nombre) ? FACTOR_PACK : resto);
}
// Solo el ajuste del medio de pago (total sobre el precio despues de la promo).
const ajusteMedio = (v: { total: number; subtotal_lista: number; descuento_promo: number }) => {
  const base = v.subtotal_lista - v.descuento_promo;
  return base > 0 ? v.total / base : 1;
};

// Fecha de corte del cambio de estructura de precios (la lista pasa a ser el precio de tarjeta: lista nueva = lista vieja x factor).
// La fija el script db/cambios/precios-lista-tarjeta.sql (tabla cambios_lista, fila no revertida); si esa tabla no existe o esta
// vacia se usa empresa.cambioLista.fecha, y sin fecha no hay conversion (el sistema funciona igual que antes del cambio).
export async function corteDeLista(): Promise<{ fecha: Date; factor: number } | null> {
  try {
    const r = await pool.query<{ fecha: Date; factor: number }>(
      "select aplicado_en as fecha, factor::float8 as factor from cambios_lista where revertido_en is null order by id desc limit 1",
    );
    if (r.rows[0]) return { fecha: new Date(r.rows[0].fecha), factor: r.rows[0].factor };
  } catch {
    // La tabla todavia no existe (el cambio no se aplico): sigue con la configuracion del archivo.
  }
  const c = empresa.cambioLista;
  const fecha = c.fecha ? new Date(c.fecha) : null;
  return fecha && !Number.isNaN(fecha.getTime()) && c.factor > 0 ? { fecha, factor: c.factor } : null;
}

// Porcentaje que lleva la nota de credito (solo el del medio de pago, sin la promo), en %. Una venta anterior al corte se pago contra
// la lista VIEJA: su porcentaje se divide por el factor para que la nota cubra la misma prenda al usarla con la lista nueva.
export function ajusteDeNota(v: { total: number; subtotal_lista: number; descuento_promo: number }, creadoEn: Date, corte: { fecha: Date; factor: number } | null) {
  const k = ajusteMedio(v) / (corte && creadoEn < corte.fecha ? corte.factor : 1);
  return Math.round((k - 1) * 1_000_000) / 10_000;
}

// Busca una venta por el codigo de su ticket (V000123, o solo el numero) para devolver prendas.
export async function ventaParaDevolucion(codigo: string, soloSucursal: string | null = null): Promise<VentaDevolvible> {
  // Solo por el codigo del ticket (no por numero interno): asi nadie puede recorrer las ventas probando numeros.
  const cod = codigo.trim().toUpperCase();
  if (!ES_CODIGO_VENTA.test(cod)) return falla("Escaneá el código de barras del ticket de venta (empieza con V).");
  const v = await pool.query<{ id: number; codigo: string; creado_en: Date; sucursal_id: string; total: number; subtotal_lista: number; descuento_promo: number }>(
    "select id::int as id, codigo, creado_en, sucursal_id, total, subtotal_lista, descuento_promo from ventas where codigo = $1", [cod],
  );
  const venta = v.rows[0];
  if (!venta) return falla(`No existe la venta ${cod}`);
  if ((await pool.query("select 1 from ventas_anuladas where venta_id = $1", [venta.id])).rowCount) return falla(`La venta ${cod} fue anulada: no se puede devolver`);
  if (soloSucursal && venta.sucursal_id !== soloSucursal) {
    return falla(`Esa compra se hizo en ${nombreSucursal(venta.sucursal_id)}: la devolución se hace en ese local.`);
  }
  const dias = (await pool.query("select 1 from ventas_regalo where venta_id = $1", [venta.id])).rowCount ? DIAS_DEVOLUCION_REGALO : DIAS_DEVOLUCION;
  if (!enPlazoDeCambio(venta.creado_en, dias)) {
    return falla(`Esa compra es del ${venta.creado_en.toLocaleDateString("es-AR")}: pasaron más de ${dias} días y ya no se acepta la devolución`);
  }
  const it = await pool.query<{ id: number; sku: string; nombre: string; precio: number; vendidas: number; devueltas: number; sinCambio: boolean }>(
    `select vi.id::int as id, vi.sku, vi.nombre, vi.precio_lista as precio, vi.cantidad as vendidas, vi.sin_cambio as "sinCambio",
       coalesce((select sum(ni.cantidad) from nota_credito_items ni where ni.venta_item_id = vi.id), 0)::int as devueltas
     from venta_items vi where vi.venta_id = $1 order by vi.id`, [venta.id],
  );
  return {
    codigo: venta.codigo, fecha: venta.creado_en.toISOString(), sucursal: venta.sucursal_id, total: venta.total,
    items: (() => { const f = factoresDeVenta(venta, it.rows.map((x) => ({ nombre: x.nombre, precio: x.precio, cant: x.vendidas })));
      return it.rows.map((x) => ({ ...x, valor: Math.round(x.precio * f(x.nombre)) })); })(),
  };
}

// Anula una venta (ticket equivocado): el stock vuelve de donde salio y la venta deja de contar en caja, cierre e informes.
// La venta NO se borra ni se edita: queda registrada junto con el motivo y quien la anulo (la anulacion tampoco se deshace; si fue
// un error, se vuelve a vender). Los locales solo anulan ventas de HOY y de su propio local; la oficina (admin) puede anular dias
// anteriores. Nunca se anula si ya se cerro la caja de ese dia, si hubo devoluciones, o si se pago con una nota de credito
// (para esos casos corresponde una devolucion o hablar con la oficina).
export async function anularVenta(ventaCodigo: string, motivoPedido: string, o: { soloSucursal: string | null; admin: boolean }) {
  const cod = String(ventaCodigo).trim().toUpperCase();
  if (!ES_CODIGO_VENTA.test(cod)) falla("Escaneá o escribí el código del ticket de venta (empieza con V).");
  const motivo = String(motivoPedido ?? "").trim().replace(/\s+/g, " ");
  if (motivo.length < 5 || motivo.length > 200) falla("Escribí el motivo de la anulación (de 5 a 200 letras).");
  const TZ = "America/Argentina/Buenos_Aires";
  return tx(async (c) => {
    // Mismo candado que las devoluciones: anular y devolver la misma compra a la vez se hacen una despues de la otra.
    await c.query("select pg_advisory_xact_lock(hashtext($1))", [`devolucion:${cod}`]);
    const v = await c.query<{ id: number; sucursal_id: string; total: number; dia: string; es_hoy: boolean; muy_vieja: boolean }>(
      `select id::int as id, sucursal_id, total, (creado_en at time zone '${TZ}')::date::text as dia,
         (creado_en at time zone '${TZ}')::date = (now() at time zone '${TZ}')::date as es_hoy,
         creado_en < now() - interval '${DIAS_DEVOLUCION} days' as muy_vieja
       from ventas where codigo = $1`, [cod]);
    const venta = v.rows[0];
    if (!venta) return falla(`No existe la venta ${cod}`);
    // Mismo candado que usa cerrarCaja para ese local y dia: anular y cerrar la caja no pasan a la vez.
    await c.query("select pg_advisory_xact_lock(hashtext($1))", [`caja:${venta.sucursal_id}:${venta.dia}`]);
    if (o.soloSucursal && venta.sucursal_id !== o.soloSucursal) return falla(`Esa compra se hizo en ${nombreSucursal(venta.sucursal_id)}: se anula en ese local.`);
    if (!o.admin && !venta.es_hoy) return falla("Solo se pueden anular ventas de hoy. Para una anterior, consultá a la oficina.");
    if (venta.muy_vieja) return falla(`Pasaron más de ${DIAS_DEVOLUCION} días desde esa venta: ya no se puede anular.`);
    if ((await c.query("select 1 from ventas_anuladas where venta_id = $1", [venta.id])).rowCount) return falla(`La venta ${cod} ya estaba anulada.`);
    if ((await c.query("select 1 from notas_credito where venta_id = $1", [venta.id])).rowCount) return falla("Esa venta ya tiene una devolución (nota de crédito): no se puede anular.");
    if ((await c.query("select 1 from venta_pagos where venta_id = $1 and nota_credito_id is not null", [venta.id])).rowCount) {
      return falla("Esa venta se pagó con una nota de crédito o gift card: no se puede anular desde acá. Consultá a la oficina.");
    }
    if ((await c.query("select 1 from cierres_caja where sucursal_id = $1 and dia = $2::date", [venta.sucursal_id, venta.dia])).rowCount) {
      return falla(`La caja de ${nombreSucursal(venta.sucursal_id)} del ${venta.dia.split("-").reverse().join("/")} ya está cerrada: esa venta no se puede anular.`);
    }
    const it = await c.query<{ sku: string; cantidad: number; stock_de: string | null }>(
      "select sku, cantidad, stock_de from venta_items where venta_id = $1 order by sku, id", [venta.id]);
    await c.query("insert into ventas_anuladas (venta_id, usuario_id, motivo) values ($1, $2, $3)", [venta.id, usuarioEnCurso()?.id ?? null, motivo]);
    // Si era una venta a cuenta de un cliente mayorista, se saca de su deuda (movimiento nuevo).
    await anotarAnulacion(c, venta.id, motivo, { id: usuarioEnCurso()?.id ?? null, nombre: usuarioEnCurso()?.nombre ?? "sistema" });
    let unidades = 0;
    for (const x of it.rows) {
      const destino = x.stock_de ?? venta.sucursal_id;
      await sumarStock(c, x.sku, destino, x.cantidad);
      await mov(c, x.sku, x.cantidad, null, destino, "anulacion", { ventaId: venta.id, motivo: `Venta ${cod} anulada: ${motivo}` });
      unidades += x.cantidad;
    }
    // Lo que se regalo con esa compra tambien vuelve al stock.
    for (const g of await regalosDeVenta(c, venta.id)) {
      await sumarStock(c, g.sku, g.desde, g.cant);
      await mov(c, g.sku, g.cant, null, g.desde, "anulacion", { ventaId: venta.id, motivo: `Venta ${cod} anulada (era cortesía): ${motivo}` });
      unidades += g.cant;
    }
    await auditar("venta_anulada", { venta: cod, sucursal: venta.sucursal_id, total: venta.total, unidades, motivo }, { db: c });
    return { codigo: cod, total: venta.total, unidades };
  });
}

// Emite una nota de credito: devuelve las prendas elegidas al stock de la sucursal y deja un saldo a favor por 15 dias.
// `falladas` = unidades del renglon que estan falladas: esas dan igual la nota, pero NO vuelven al stock.
export async function emitirNota(sucursal: string, ventaCodigo: string, items: { itemId: number; cant: number; falladas: number }[], soloSucursal: string | null = null) {
  if (!esSucursal(sucursal)) falla("Sucursal inexistente");
  const pedidos = items.filter((i) => i.cant > 0).sort((a, b) => a.itemId - b.itemId);
  if (pedidos.length === 0) falla("Elegí al menos una prenda para devolver");
  for (const i of pedidos) {
    if (!Number.isInteger(i.cant) || !Number.isInteger(i.itemId) || !Number.isInteger(i.falladas) || i.falladas < 0 || i.falladas > i.cant) falla("Cantidad inválida");
  }
  const corte = await corteDeLista();
  return tx(async (c) => {
    const codigoVenta = String(ventaCodigo).trim().toUpperCase();
    // Dos devoluciones de la misma compra a la vez se hacen una despues de la otra. Se usa un candado por codigo y no
    // "for update" sobre ventas, porque la aplicacion no tiene (ni debe tener) permiso de modificar la tabla de ventas.
    await c.query("select pg_advisory_xact_lock(hashtext($1))", [`devolucion:${codigoVenta}`]);
    const v = await c.query<{ id: number; total: number; subtotal_lista: number; descuento_promo: number; regalo: boolean; sucursal_id: string; creado_en: Date }>(
      `select id::int as id, total, subtotal_lista, descuento_promo, sucursal_id, creado_en, exists (select 1 from ventas_regalo r where r.venta_id = ventas.id) as regalo
       from ventas where codigo = $1`, [codigoVenta],
    );
    if (!v.rows[0]) return falla("No existe esa venta");
    const ventaId = v.rows[0].id;
    if ((await c.query("select 1 from ventas_anuladas where venta_id = $1", [ventaId])).rowCount) return falla("Esa venta fue anulada: no se puede devolver");
    // Venta a cuenta de un cliente mayorista: la devolucion (excepcion, con autorizacion) va a la cuenta del cliente y todavia no esta habilitada.
    if ((await c.query("select 1 from ventas where id = $1 and cliente_mayorista_id is not null", [ventaId])).rowCount) {
      return falla("Esa venta fue a cuenta de un cliente mayorista: la devolución se hace contra su cuenta y todavía no está habilitada. Avisá a la oficina.");
    }
    // Un local solo devuelve compras de su propio local: si no, se podria "crear" stock y vales con ventas ajenas.
    if (soloSucursal && v.rows[0].sucursal_id !== soloSucursal) return falla(`Esa compra se hizo en ${nombreSucursal(v.rows[0].sucursal_id)}: la devolución se hace en ese local.`);
    if (!enPlazoDeCambio(v.rows[0].creado_en, v.rows[0].regalo ? DIAS_DEVOLUCION_REGALO : DIAS_DEVOLUCION)) return falla(`Pasaron más de ${DIAS_DEVOLUCION} días desde la compra (más de ${DIAS_DEVOLUCION_REGALO} si era un ticket de regalo): ya no se acepta la devolución`);
    const vi = await c.query<{ id: number; sku: string; nombre: string; precio: number; vendidas: number; devueltas: number; sin_cambio: boolean; stock_de: string | null }>(
      `select vi.id::int as id, vi.sku, vi.nombre, vi.precio_lista as precio, vi.cantidad as vendidas, vi.sin_cambio, vi.stock_de,
         coalesce((select sum(ni.cantidad) from nota_credito_items ni where ni.venta_item_id = vi.id), 0)::int as devueltas
       from venta_items vi where vi.venta_id = $1`, [ventaId],
    );
    const f = factoresDeVenta(v.rows[0], vi.rows.map((x) => ({ nombre: x.nombre, precio: x.precio, cant: x.vendidas })));
    const filas: { item: (typeof vi.rows)[number]; cant: number; falladas: number; monto: number }[] = [];
    for (const p of pedidos) {
      const item = vi.rows.find((x) => x.id === p.itemId);
      if (!item) return falla("Una de las prendas no pertenece a esa venta");
      if (item.sin_cambio) return falla(`${item.nombre} se vendió en una promo SIN CAMBIO: no se acepta la devolución`);
      if (p.cant > item.vendidas - item.devueltas) {
        return falla(`De ${item.nombre} se vendieron ${item.vendidas} y ya se devolvieron ${item.devueltas}: solo se pueden devolver ${item.vendidas - item.devueltas}`);
      }
      filas.push({ item, cant: p.cant, falladas: p.falladas, monto: Math.round(item.precio * p.cant * f(item.nombre)) });
    }
    const monto = filas.reduce((s, x) => s + x.monto, 0);
    if (monto <= 0) return falla("Esa devolución no tiene valor");
    const n = await c.query<{ id: number; codigo: string }>(
      `insert into notas_credito (venta_id, sucursal_id, monto_inicial, saldo, ajuste_pct, usuario_id)
       values ($1, $2, $3, $3, $4, $5) returning id::int as id, codigo`,
      // El porcentaje de la nota es SOLO el del medio de pago (sin la promo): si no, al usarla en otra compra con promo,
      // el cliente aprovecharia la promo dos veces. Si la venta es anterior al cambio de lista, se convierte (ver ajusteDeNota).
      // Si solo vuelve ropa de un pack, la nota lleva el porcentaje del pack (efectivo): asi alcanza justo para el cambio.
      [ventaId, sucursal, monto, filas.every((x) => esItemPack(x.item.nombre)) ? Math.round((FACTOR_PACK - 1) * 100) : ajusteDeNota(v.rows[0], v.rows[0].creado_en, corte), usuarioEnCurso()?.id ?? null],
    );
    for (const x of filas) {
      await c.query(
        "insert into nota_credito_items (nota_id, venta_item_id, sku, cantidad, falladas, monto) values ($1, $2, $3, $4, $5, $6)",
        [n.rows[0].id, x.item.id, x.item.sku, x.cant, x.falladas, x.monto],
      );
      // Las falladas no vuelven al stock: solo se reponen las que estan bien.
      const buenas = x.cant - x.falladas;
      if (buenas > 0) {
        // Vuelve al stock de donde salio (una venta del deposito con ropa de San Lorenzo devuelve a San Lorenzo).
        // (Solo si la devolucion se hace en el mismo local de la venta; si la oficina la hace en otro local, la prenda vuelve a ese local.)
        const destinoStock = sucursal === v.rows[0].sucursal_id ? x.item.stock_de ?? sucursal : sucursal;
        await sumarStock(c, x.item.sku, destinoStock, buenas);
        await mov(c, x.item.sku, buenas, null, destinoStock, "devolucion", { ventaId, motivo: `Nota de crédito ${n.rows[0].codigo}` });
      }
    }
    const r = await c.query<FilaNota>(`${SELECT_NOTA} where n.id = $1`, [n.rows[0].id]);
    return aNota(r.rows[0]);
  });
}

// ---- Caja fuerte de la empresa ----
// Entra lo que cada cierre de caja manda a la caja fuerte (efectivo contado - lo que queda para el vuelto; solo cierres con ese dato, desde el 16/11).
// Sale lo que se anota como retiro de la caja fuerte (quien se lo llevo). Saldo = entradas - retiros: es "lo que tendria que haber", no un conteo.
// Los cierres parciales (plata sacada de la caja durante el dia) no tocan la caja fuerte: se descuentan del cierre de ese dia (lib/cierre.ts).
export async function cajaFuerteResumen() {
  const r = await pool.query<{ sucursal: string; entradas: number; guardado: number; ajustes: number; retirado: number }>(
    `select s.id as sucursal,
       coalesce((select sum(p.monto) from retiros_efectivo p where p.sucursal_id = s.id and p.a_caja_fuerte), 0)::float8 as guardado,
       coalesce((select sum(c.efectivo_contado - c.fondo_siguiente) from cierres_caja c where c.sucursal_id = s.id and c.fondo_siguiente is not null), 0)::float8 as entradas,
       coalesce((select sum(a.monto) from ajustes_caja_fuerte a where a.sucursal_id = s.id), 0)::float8 as ajustes,
       coalesce((select sum(x.monto) from retiros_efectivo x where x.sucursal_id = s.id and x.origen = 'caja_fuerte'), 0)::float8 as retirado
     from sucursales s order by s.id`);
  // entradas = lo que mandan los cierres de caja; guardado = cierres parciales (plata que se fue guardando en el dia); retirado = lo que salio de la caja fuerte.
  return r.rows.map((x) => ({ sucursal: x.sucursal, entradas: x.entradas, guardado: x.guardado, ajustes: x.ajustes, retirado: x.retirado, saldo: x.entradas + x.guardado + x.ajustes - x.retirado }));
}
export async function ajustesCajaFuerteLista(limite = 30) {
  const r = await pool.query<{ id: number; sucursal: string; creado: Date; monto: number; contado: number; motivo: string | null; registrado_por: string }>(
    `select id::int, sucursal_id as sucursal, creado_en as creado, monto, contado, motivo, registrado_por from ajustes_caja_fuerte order by creado_en desc, id desc limit $1`, [limite]);
  return r.rows.map((x) => ({ id: x.id, sucursal: x.sucursal, creado: x.creado.toISOString(), monto: x.monto, contado: x.contado, motivo: x.motivo, registradoPor: x.registrado_por }));
}
export async function retirosEfectivoLista(sucursal: string | null, limite = 100) {
  const r = await pool.query<{ id: number; sucursal: string; creado: Date; monto: number; origen: string; destino: string | null; retirado_por: string; motivo: string | null; registrado_por: string }>(
    `select id::int, sucursal_id as sucursal, creado_en as creado, monto, origen, destino, retirado_por, motivo, registrado_por from retiros_efectivo
     where ($1::text is null or sucursal_id = $1) order by creado_en desc, id desc limit $2`, [sucursal, Math.min(Math.max(limite, 1), 500)]);
  return r.rows.map((x) => ({ id: x.id, sucursal: x.sucursal, creado: x.creado.toISOString(), monto: x.monto, origen: x.origen as "caja" | "caja_fuerte", destino: x.destino, retiradoPor: x.retirado_por, motivo: x.motivo, registradoPor: x.registrado_por }));
}
