import { randomBytes } from "node:crypto";
import { empresa } from "./empresa.config";
import { pool } from "./db";
import { ErrorNegocio } from "./repo";
import { usuarioEnCurso } from "./seguridad/contexto";
import { auditar } from "./seguridad/auditoria";
import { ES_GIFT_CARD, nombreSucursal, type GiftCard } from "./util";

// Gift cards: una nota de credito que se compra. La plata entra a la caja el dia que se vende (no es una venta de prendas ni
// comisiona); las prendas se venden despues, cuando se usa como medio de pago (ver registrarVenta, pagos "nota:G...").
// Vale igual que una nota: con el descuento o recargo del medio con que se compro.
const TZ = "America/Argentina/Buenos_Aires";
const rango = (col: string) => `${col} >= ($1::date)::timestamp at time zone '${TZ}' and ${col} < ($2::date + 1)::timestamp at time zone '${TZ}'`;
const SIN_ANULADAS = "not exists (select 1 from gift_cards_anuladas a where a.nota_id = g.nota_id)";
const falla = (m: string): never => { throw new ErrorNegocio(m); };

const SELECT = `
  select n.codigo, g.sucursal_id as sucursal, g.creado_en as creada, g.monto, n.saldo, n.ajuste_pct::float8 as "ajustePct",
    g.medio_pago_id as "medioId", m.nombre as medio, g.comprador, a.motivo as anulada
  from gift_cards g join notas_credito n on n.id = g.nota_id join medios_pago m on m.id = g.medio_pago_id
  left join gift_cards_anuladas a on a.nota_id = g.nota_id`;
type Fila = Omit<GiftCard, "creada"> & { creada: Date };
const aGift = (f: Fila): GiftCard => ({ ...f, creada: f.creada.toISOString() });

export async function porCodigo(codigo: string) {
  const cod = String(codigo).trim().toUpperCase();
  const r = await pool.query<Fila>(`${SELECT} where n.codigo = $1`, [cod]);
  return r.rows[0] ? aGift(r.rows[0]) : falla(`No existe la gift card ${cod}`);
}

// Por codigo completo, o por el nombre de quien la compro (para el que la perdio). Sin texto no devuelve nada.
export async function buscar(texto: string) {
  const t = String(texto).trim();
  if (ES_GIFT_CARD.test(t)) return [await porCodigo(t)];
  if (t.length < 3) return falla("Escribí el código de la gift card o al menos 3 letras del nombre de quien la compró.");
  const r = await pool.query<Fila>(`${SELECT} where lower(g.comprador) like $1 order by g.creado_en desc limit 30`,
    [`%${t.toLowerCase().replace(/[\\%_]/g, "\\$&")}%`]);
  return r.rows.map(aGift);
}

export async function vender(sucursal: string, a: { monto: number; medioId: string; comprador?: string; clave?: string }) {
  if (!empresa.sucursales.some((s) => s.id === sucursal)) falla("Sucursal inexistente");
  if (!Number.isInteger(a.monto) || a.monto < 1) falla("Escribí el monto de la gift card, en pesos y sin centavos.");
  if (a.monto > empresa.giftCardMaxima) falla(`El máximo de una gift card es $${empresa.giftCardMaxima.toLocaleString("es-AR")}. Revisá que no sobre un cero.`);
  const comprador = (a.comprador ?? "").trim().replace(/\s+/g, " ").slice(0, 80) || null;
  const clave = (a.clave ?? "").slice(0, 80) || null;
  // Doble clic o reintento: la misma clave devuelve la gift card ya creada, no cobra dos veces.
  const repetida = async () => {
    if (!clave) return null;
    const r = await pool.query<Fila>(`${SELECT} where g.clave = $1 and g.sucursal_id = $2`, [clave, sucursal]);
    return r.rows[0] ? aGift(r.rows[0]) : null;
  };
  const ya = await repetida();
  if (ya) return ya;
  const m = (await pool.query<{ pct: number; nombre: string }>(
    "select ajuste_pct::float8 as pct, nombre from medios_pago where id = $1 and activo and id <> 'nota_credito' and id <> 'a_cuenta'", [a.medioId])).rows[0];
  if (!m) return falla("Elegí con qué paga la gift card.");
  const codigo = "G" + randomBytes(5).toString("hex").toUpperCase();
  const c = await pool.connect();
  try {
    await c.query("begin");
    const u = usuarioEnCurso()?.id ?? null;
    const n = await c.query<{ id: number }>(
      `insert into notas_credito (codigo, venta_id, sucursal_id, monto_inicial, saldo, ajuste_pct, usuario_id)
       values ($1, null, $2, $3, $3, $4, $5) returning id::int as id`, [codigo, sucursal, a.monto, m.pct, u]);
    await c.query("insert into gift_cards (nota_id, sucursal_id, medio_pago_id, monto, comprador, clave, usuario_id) values ($1, $2, $3, $4, $5, $6, $7)",
      [n.rows[0].id, sucursal, a.medioId, a.monto, comprador, clave, u]);
    await auditar("giftcard_vendida", { codigo, sucursal, monto: a.monto, medio: a.medioId, comprador }, { db: c });
    await c.query("commit");
  } catch (e) {
    await c.query("rollback").catch(() => {});
    if ((e as { code?: string }).code === "23505") { const x = await repetida(); if (x) return x; }
    throw e;
  } finally {
    c.release();
  }
  return porCodigo(codigo);
}

// Gift card cargada por error: solo sin usar y con la caja de ese dia sin cerrar. Un local anula las suyas de HOY; la oficina, tambien anteriores.
export async function anular(codigo: string, motivoPedido: string, o: { soloSucursal: string | null; admin: boolean }) {
  const cod = String(codigo).trim().toUpperCase();
  const motivo = String(motivoPedido ?? "").trim().replace(/\s+/g, " ");
  if (!ES_GIFT_CARD.test(cod)) falla("Código de gift card inválido");
  if (motivo.length < 5 || motivo.length > 200) falla("Escribí el motivo de la anulación (de 5 a 200 letras).");
  const c = await pool.connect();
  try {
    await c.query("begin");
    const r = await c.query<{ id: number; sucursal: string; dia: string; es_hoy: boolean; saldo: number; monto: number }>(
      `select n.id::int as id, g.sucursal_id as sucursal, (g.creado_en at time zone '${TZ}')::date::text as dia,
         (g.creado_en at time zone '${TZ}')::date = (now() at time zone '${TZ}')::date as es_hoy, n.saldo, g.monto
       from notas_credito n join gift_cards g on g.nota_id = n.id where n.codigo = $1 for update of n`, [cod]);
    const g = r.rows[0];
    if (!g) return falla(`No existe la gift card ${cod}`);
    await c.query("select pg_advisory_xact_lock(hashtext($1))", [`caja:${g.sucursal}:${g.dia}`]);
    if (o.soloSucursal && g.sucursal !== o.soloSucursal) falla(`Esa gift card se vendió en ${nombreSucursal(g.sucursal)}: se anula en ese local.`);
    if (!o.admin && !g.es_hoy) falla("Solo se anulan gift cards vendidas hoy. Para una anterior, consultá a la oficina.");
    if ((await c.query("select 1 from gift_cards_anuladas where nota_id = $1", [g.id])).rowCount) falla(`La gift card ${cod} ya estaba anulada.`);
    if (g.saldo !== g.monto) falla("Esa gift card ya se usó: no se puede anular.");
    if ((await c.query("select 1 from cierres_caja where sucursal_id = $1 and dia = $2::date", [g.sucursal, g.dia])).rowCount) {
      falla(`La caja de ${nombreSucursal(g.sucursal)} de ese día ya está cerrada: la gift card no se puede anular.`);
    }
    await c.query("insert into gift_cards_anuladas (nota_id, motivo, usuario_id) values ($1, $2, $3)", [g.id, motivo, usuarioEnCurso()?.id ?? null]);
    await c.query("update notas_credito set saldo = 0 where id = $1", [g.id]);
    await auditar("giftcard_anulada", { codigo: cod, sucursal: g.sucursal, monto: g.monto, motivo }, { db: c });
    await c.query("commit");
    return { codigo: cod, monto: g.monto };
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

// Plata que entro por gift cards en un local entre dos dias (para la caja del dia y el cierre), por medio de pago.
export async function cobrosGiftCards(sucursal: string, dia: string) {
  const r = await pool.query<{ id: string; nombre: string; monto: number; cantidad: number }>(
    `select g.medio_pago_id as id, m.nombre, sum(g.monto)::float8 as monto, count(*)::int as cantidad
     from gift_cards g join medios_pago m on m.id = g.medio_pago_id
     where g.sucursal_id = $3 and ${rango("g.creado_en")} and ${SIN_ANULADAS} group by 1, 2 order by m.nombre`, [dia, dia, sucursal]);
  return r.rows;
}

export async function informe(p: { desde: string; hasta: string; sucursal: string | null }) {
  const vendidas = await pool.query<Fila>(
    `${SELECT} where ${rango("g.creado_en")} and ($3::text is null or g.sucursal_id = $3) order by g.creado_en desc limit 500`, [p.desde, p.hasta, p.sucursal]);
  const pendiente = await pool.query<{ monto: number; n: number }>(
    `select coalesce(sum(n.saldo), 0)::float8 as monto, count(*) filter (where n.saldo > 0)::int as n
     from gift_cards g join notas_credito n on n.id = g.nota_id where ($1::text is null or g.sucursal_id = $1)`, [p.sucursal]);
  const validas = vendidas.rows.filter((x) => !x.anulada);
  return {
    vendidas: validas.length, montoVendido: validas.reduce((s, x) => s + x.monto, 0),
    saldoPendienteDeUsar: pendiente.rows[0].monto, conSaldo: pendiente.rows[0].n,
    lista: vendidas.rows.map(aGift),
  };
}
