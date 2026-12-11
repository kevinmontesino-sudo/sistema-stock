import { empresa } from "./empresa.config";
import { pool } from "./db";
import { cobrosCuentasDelDia } from "./cuentas";
import { cobrosGiftCards } from "./giftcards";
import { MOTIVO_DOCENA } from "./pack";
import { ErrorNegocio } from "./repo";
import { NO_ANULADA, nombreSucursal } from "./util";

// Cierre de caja diario por local y informe de control. Todos los dias son de Argentina.
const TZ = "America/Argentina/Buenos_Aires";
const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const rango = (col: string, n = 2) => `${col} >= ($${n}::date)::timestamp at time zone '${TZ}' and ${col} < ($${n}::date + 1)::timestamp at time zone '${TZ}'`;

export type CierreCaja = {
  id: number; sucursal: string; dia: string; creado: string; cerradoPor: string;
  fondoInicial: number; retiros: number; retirosMotivo: string | null; ventas: number; unidades: number;
  esperado: Record<string, number>; contado: Record<string, number>;
  efectivoEsperado: number; efectivoContado: number; diferencia: number;
  fondoSiguiente: number | null; // lo que se deja en la caja para el vuelto del dia siguiente (null en cierres viejos); el resto va a la caja fuerte
  notasEmitidas: number; notasMonto: number; observaciones: string | null;
};
export type MedioDia = { id: string; nombre: string; ventas: number; monto: number };
export type RetiroEfectivo = { id: number; creado: string; monto: number; origen: "caja" | "caja_fuerte"; destino: string | null; retiradoPor: string; motivo: string | null; registradoPor: string };
export type ResumenDia = {
  retirosParciales: { total: number; lista: RetiroEfectivo[] }; // cierres parciales del dia: plata sacada de la caja durante el dia (ya descontada del efectivo esperado)
  retirosCajaFuerte: RetiroEfectivo[]; // retiros de la caja fuerte de ese local ese dia (informativo)
  sucursal: string; dia: string; ventas: number; unidades: number; totalCobrado: number; medios: MedioDia[];
  pagadoConNotas: number; notasEmitidas: number; notasMonto: number;
  giftCards: { cantidad: number; monto: number }; // vendidas ese dia: su plata ya esta dentro de `medios`
  cierre: CierreCaja | null; ventasDespuesDelCierre: number;
  vendidoACuenta: { monto: number; ventas: number }; // ventas a cuenta de clientes mayoristas del dia (no es plata cobrada)
  fondoSugerido: number | null; // lo que dejo el ultimo cierre anterior de este local (con eso se abre la caja)
};

export async function hoyAR() {
  return (await pool.query<{ hoy: string }>(`select (now() at time zone '${TZ}')::date::text as hoy`)).rows[0].hoy;
}
async function diaOk(dia: string) {
  if (!FECHA.test(dia) || Number.isNaN(Date.parse(dia))) throw new ErrorNegocio("Fecha inválida.");
  if (dia > (await hoyAR())) throw new ErrorNegocio("No se puede cerrar la caja de un día que todavía no llegó.");
}
const sucOk = (s: string) => { if (!empresa.sucursales.some((x) => x.id === s)) throw new ErrorNegocio("Sucursal inexistente."); };

type FilaCierre = {
  id: number; sucursal_id: string; dia: string; creado_en: Date; cerrado_por: string; fondo_inicial: number; retiros: number; retiros_motivo: string | null;
  ventas: number; unidades: number; esperado: Record<string, number>; contado: Record<string, number>; efectivo_esperado: number; efectivo_contado: number;
  diferencia: number; fondo_siguiente: number | null; notas_emitidas: number; notas_monto: number; observaciones: string | null;
};
const COLS = `id::int, sucursal_id, dia::text, creado_en, cerrado_por, fondo_inicial, retiros, retiros_motivo, ventas, unidades, esperado, contado,
  efectivo_esperado, efectivo_contado, diferencia, fondo_siguiente, notas_emitidas, notas_monto, observaciones`;
const aCierre = (c: FilaCierre): CierreCaja => ({
  id: c.id, sucursal: c.sucursal_id, dia: c.dia, creado: c.creado_en.toISOString(), cerradoPor: c.cerrado_por, fondoInicial: c.fondo_inicial,
  retiros: c.retiros, retirosMotivo: c.retiros_motivo, ventas: c.ventas, unidades: c.unidades, esperado: c.esperado, contado: c.contado,
  efectivoEsperado: c.efectivo_esperado, efectivoContado: c.efectivo_contado, diferencia: c.diferencia, fondoSiguiente: c.fondo_siguiente, notasEmitidas: c.notas_emitidas,
  notasMonto: c.notas_monto, observaciones: c.observaciones,
});

// Lo que el sistema dice que paso en un local ese dia, mas el cierre si ya se hizo.
export async function resumenDia(sucursal: string, dia: string): Promise<ResumenDia> {
  sucOk(sucursal);
  if (!FECHA.test(dia)) throw new ErrorNegocio("Fecha inválida.");
  const v = await pool.query<{ ventas: number; unidades: number }>(
    `select count(*)::int as ventas, coalesce(sum((select sum(cantidad) from venta_items vi where vi.venta_id = v.id)), 0)::int as unidades
     from ventas v where v.sucursal_id = $1 and ${rango("v.creado_en")} and ${NO_ANULADA}`, [sucursal, dia]);
  const m = await pool.query<MedioDia>(
    `select pg.medio_pago_id as id, m.nombre, count(distinct pg.venta_id)::int as ventas, sum(pg.monto)::float8 as monto
     from venta_pagos pg join ventas v on v.id = pg.venta_id join medios_pago m on m.id = pg.medio_pago_id
     where v.sucursal_id = $1 and ${rango("v.creado_en")} and ${NO_ANULADA} and pg.nota_credito_id is null and pg.medio_pago_id <> 'a_cuenta' group by 1, 2 order by m.nombre`, [sucursal, dia]);
  // Lo vendido A CUENTA a clientes mayoristas no es plata cobrada: se muestra aparte. Lo que pagan los clientes (efectivo / transferencia) SI entra a la caja del dia.
  const aCuenta = (await pool.query<{ monto: number; ventas: number }>(
    `select coalesce(sum(pg.monto), 0)::float8 as monto, count(distinct pg.venta_id)::int as ventas from venta_pagos pg join ventas v on v.id = pg.venta_id
     where v.sucursal_id = $1 and ${rango("v.creado_en")} and ${NO_ANULADA} and pg.medio_pago_id = 'a_cuenta'`, [sucursal, dia])).rows[0];
  for (const x of await cobrosCuentasDelDia(sucursal, dia)) {
    const f = m.rows.find((y) => y.id === x.id);
    if (f) f.monto += x.monto; else m.rows.push({ id: x.id, nombre: x.nombre, ventas: 0, monto: x.monto });
  }
  const gift = await cobrosGiftCards(sucursal, dia);
  for (const x of gift) {
    const f = m.rows.find((y) => y.id === x.id);
    if (f) f.monto += x.monto; else m.rows.push({ id: x.id, nombre: x.nombre, ventas: 0, monto: x.monto });
  }
  const n = await pool.query<{ monto: number }>(
    `select coalesce(sum(pg.monto), 0)::float8 as monto from venta_pagos pg join ventas v on v.id = pg.venta_id
     where v.sucursal_id = $1 and ${rango("v.creado_en")} and ${NO_ANULADA} and pg.nota_credito_id is not null`, [sucursal, dia]);
  const e = await pool.query<{ n: number; monto: number }>(
    `select count(*)::int as n, coalesce(sum(monto_inicial), 0)::int as monto from notas_credito where venta_id is not null and sucursal_id = $1 and ${rango("creado_en")}`, [sucursal, dia]);
  const c = await pool.query<FilaCierre>(`select ${COLS} from cierres_caja where sucursal_id = $1 and dia = $2::date`, [sucursal, dia]);
  const cierre = c.rows[0] ? aCierre(c.rows[0]) : null;
  const despues = cierre
    ? (await pool.query<{ n: number }>(`select count(*)::int as n from ventas v where v.sucursal_id = $1 and ${rango("v.creado_en")} and ${NO_ANULADA} and v.creado_en > $3`, [sucursal, dia, cierre.creado])).rows[0].n
      // Una gift card vendida despues de cerrar tampoco entro en ese cierre.
      + (await pool.query<{ n: number }>(`select count(*)::int as n from gift_cards g where g.sucursal_id = $1 and ${rango("g.creado_en")} and g.creado_en > $3 and not exists (select 1 from gift_cards_anuladas a where a.nota_id = g.nota_id)`, [sucursal, dia, cierre.creado])).rows[0].n
    : 0;
  const rt = await pool.query<{ id: number; creado: Date; monto: number; origen: "caja" | "caja_fuerte"; destino: string | null; retirado_por: string; motivo: string | null; registrado_por: string }>(
    `select id::int, creado_en as creado, monto, origen, destino, retirado_por, motivo, registrado_por from retiros_efectivo x
     where x.sucursal_id = $1 and ${rango("x.creado_en")} order by x.creado_en, x.id`, [sucursal, dia]);
  const retiros = rt.rows.map((x) => ({ id: x.id, creado: x.creado.toISOString(), monto: x.monto, origen: x.origen, destino: x.destino, retiradoPor: x.retirado_por, motivo: x.motivo, registradoPor: x.registrado_por }));
  const parciales = retiros.filter((x) => x.origen === "caja");
  const ant = await pool.query<{ f: number | null }>(
    "select fondo_siguiente as f from cierres_caja where sucursal_id = $1 and dia < $2::date and fondo_siguiente is not null order by dia desc limit 1", [sucursal, dia]);
  return {
    fondoSugerido: ant.rows[0]?.f ?? null,
    retirosParciales: { total: parciales.reduce((t, x) => t + x.monto, 0), lista: parciales }, retirosCajaFuerte: retiros.filter((x) => x.origen === "caja_fuerte"),
    sucursal, dia, ventas: v.rows[0].ventas, unidades: v.rows[0].unidades, medios: m.rows, totalCobrado: m.rows.reduce((s, x) => s + x.monto, 0),
    vendidoACuenta: { monto: aCuenta.monto, ventas: aCuenta.ventas },
    pagadoConNotas: n.rows[0].monto, giftCards: { cantidad: gift.reduce((s, x) => s + x.cantidad, 0), monto: gift.reduce((s, x) => s + x.monto, 0) }, notasEmitidas: e.rows[0].n, notasMonto: e.rows[0].monto, cierre, ventasDespuesDelCierre: despues,
  };
}

export type DatosCierre = { fondoInicial: number; retiros: number; retirosMotivo: string; efectivoContado: number; fondoSiguiente: number; otrosContados: Record<string, number>; observaciones: string };
const monto = (v: unknown, que: string, obligatorio = true) => {
  if (v === null || v === undefined || v === "") { if (obligatorio) throw new ErrorNegocio(`Falta ${que}.`); return 0; }
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100_000_000) throw new ErrorNegocio(`${que[0].toUpperCase()}${que.slice(1)} no es válido.`);
  return Math.round(n);
};

// Mientras se cierra la caja de un local y un dia, nadie puede anular una venta de ese dia (repo.anularVenta toma el mismo candado):
// si no, el cierre podia guardar un esperado que incluye una venta que se anula justo en el medio, y los cierres no se editan.
export async function cerrarCaja(sucursal: string, dia: string, d: DatosCierre, usuario: { id: number; nombre: string }) {
  sucOk(sucursal);
  await diaOk(dia);
  const clave = `caja:${sucursal}:${dia}`;
  const c = await pool.connect();
  try {
    await c.query("select pg_advisory_lock(hashtext($1))", [clave]);
    return await cerrarCajaConCandado(sucursal, dia, d, usuario);
  } finally {
    await c.query("select pg_advisory_unlock(hashtext($1))", [clave]).catch(() => {});
    c.release();
  }
}

async function cerrarCajaConCandado(sucursal: string, dia: string, d: DatosCierre, usuario: { id: number; nombre: string }) {
  const fondo = monto(d.fondoInicial, "el efectivo con el que abrió la caja", false);
  const retiros = monto(d.retiros, "el monto retirado", false);
  const contado = monto(d.efectivoContado, "el efectivo contado");
  const dejado = monto(d.fondoSiguiente, "cuánto dejás en la caja para mañana (si no dejás nada, poné 0)");
  if (dejado > contado) throw new ErrorNegocio("No podés dejar en la caja más de lo que contaste.");
  const motivo = (d.retirosMotivo ?? "").trim().slice(0, 200);
  if (retiros > 0 && !motivo) throw new ErrorNegocio("Si retiraste plata de la caja, escribí para qué (gasto, depósito en banco, etc.).");
  const r = await resumenDia(sucursal, dia);
  if (r.cierre) throw new ErrorNegocio(`La caja de ${nombreSucursal(sucursal)} del ${dia} ya fue cerrada por ${r.cierre.cerradoPor}.`);
  const esperado: Record<string, number> = Object.fromEntries(r.medios.map((m) => [m.id, m.monto]));
  const otros: Record<string, number> = {};
  for (const [id, v] of Object.entries(d.otrosContados ?? {})) {
    if (id === "efectivo" || !(id in esperado) || v === null || (v as unknown) === "") continue;
    otros[id] = monto(v, `lo contado en ${id}`);
  }
  const efectivoEsperado = fondo + (esperado.efectivo ?? 0) - retiros - r.retirosParciales.total;
  const diferencia = contado - efectivoEsperado;
  try {
    const x = await pool.query<FilaCierre>(
      `insert into cierres_caja (sucursal_id, dia, usuario_id, cerrado_por, fondo_inicial, retiros, retiros_motivo, ventas, unidades, esperado, contado,
         efectivo_esperado, efectivo_contado, diferencia, fondo_siguiente, notas_emitidas, notas_monto, observaciones)
       values ($1, $2::date, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18) returning ${COLS}`,
      [sucursal, dia, usuario.id, usuario.nombre, fondo, retiros, motivo || null, r.ventas, r.unidades, JSON.stringify(esperado), JSON.stringify({ efectivo: contado, ...otros }),
        efectivoEsperado, contado, diferencia, dejado, r.notasEmitidas, r.notasMonto, (d.observaciones ?? "").trim().slice(0, 500) || null],
    );
    return aCierre(x.rows[0]);
  } catch (e) {
    if ((e as { code?: string }).code === "23505") throw new ErrorNegocio("Esa caja ya fue cerrada.");
    throw e;
  }
}

export async function cierresEntre(desde: string, hasta: string, sucursal: string | null) {
  if (!FECHA.test(desde) || !FECHA.test(hasta)) throw new ErrorNegocio("Fechas inválidas.");
  const r = await pool.query<FilaCierre>(
    `select ${COLS} from cierres_caja where dia between $1::date and $2::date and ($3::text is null or sucursal_id = $3) order by dia, sucursal_id limit 1000`,
    [desde, hasta, sucursal]);
  return r.rows.map(aCierre);
}

// ---- Informe de control del dia (para imprimir en A4 y para la API) ----
export async function controlDiario(dia: string, sucursal: string | null = null) {
  if (!FECHA.test(dia) || Number.isNaN(Date.parse(dia))) throw new ErrorNegocio("Fecha inválida.");
  if (sucursal) sucOk(sucursal);
  const hoy = await hoyAR();
  const ids = empresa.sucursales.map((s) => s.id).filter((s) => !sucursal || s === sucursal);
  const locales = await Promise.all(ids.map((id) => resumenDia(id, dia)));
  const esp = await pool.query<{ sucursal: string; codigo: string; hora: Date; pct: number; motivo: string | null; autorizo: string | null; descuento: number; total: number; vendedor: string | null }>(
    `select v.sucursal_id as sucursal, v.codigo, v.creado_en as hora, v.especial_pct::float8 as pct, v.especial_motivo as motivo, v.especial_autorizo as autorizo,
       v.descuento_promo as descuento, v.total, u.nombre as vendedor
     from ventas v left join usuarios u on u.id = v.usuario_id
     where v.especial_pct is not null and ${rango("v.creado_en", 1)} and ${NO_ANULADA} and ($2::text is null or v.sucursal_id = $2) order by v.creado_en`, [dia, sucursal]);
  const promos = await pool.query<{ sucursal: string; ahorro: number; ventas: number }>(
    `select v.sucursal_id as sucursal, coalesce(sum(v.descuento_promo), 0)::float8 as ahorro, count(*)::int as ventas from ventas v
     where v.especial_pct is null and v.descuento_promo > 0 and ${rango("v.creado_en", 1)} and ${NO_ANULADA} and ($2::text is null or v.sucursal_id = $2) group by 1`, [dia, sucursal]);
  // Ventas anuladas ESE dia (por la fecha en que se anularon, no la de la venta): la oficina tiene que enterarse de cada una.
  const anul = await pool.query<{ sucursal: string; codigo: string; hora: Date; total: number; motivo: string; usuario: string | null; vendida: Date }>(
    `select v.sucursal_id as sucursal, v.codigo, va.creado_en as hora, v.total, va.motivo, u.nombre as usuario, v.creado_en as vendida
     from ventas_anuladas va join ventas v on v.id = va.venta_id left join usuarios u on u.id = va.usuario_id
     where ${rango("va.creado_en", 1)} and ($2::text is null or v.sucursal_id = $2) order by va.creado_en`, [dia, sucursal]);
  const ajustes = await pool.query<{ hora: Date; sku: string; nombre: string; cantidad: number; sucursal: string | null; motivo: string | null; usuario: string | null }>(
    `select m.creado_en as hora, m.sku, p.nombre, m.cantidad, coalesce(m.desde, m.hasta) as sucursal, m.motivo, u.nombre as usuario
     from movimientos m join productos p on p.sku = m.sku left join usuarios u on u.id = m.usuario_id
     where ((m.tipo = 'ajuste' and coalesce(m.motivo, '') <> '${MOTIVO_DOCENA}') or (m.tipo = 'traslado' and m.motivo like 'Venta sin stock%')) and ${rango("m.creado_en", 1)} and ($2::text is null or coalesce(m.desde, m.hasta) = $2) order by m.creado_en`, [dia, sucursal]);
  const camino = await pool.query<{ destino: string; envios: number; unidades: number; dias: number }>(
    `select hasta as destino, count(*)::int as envios, sum(cantidad - cantidad_recibida)::int as unidades,
       floor(extract(epoch from now() - min(creado_en)) / 86400)::int as dias
     from traslados where estado = 'en_camino' and ($1::text is null or hasta = $1) group by hasta order by hasta`, [sucursal]);

  const alertas: string[] = [];
  for (const l of locales) {
    const n = nombreSucursal(l.sucursal);
    if (l.ventas > 0 && !l.cierre) alertas.push(dia < hoy ? `${n}: tuvo ${l.ventas} ventas y NO cerró la caja.` : `${n}: todavía no cerró la caja de hoy.`);
    if (l.cierre && l.cierre.diferencia !== 0) alertas.push(`${n}: diferencia de efectivo ${l.cierre.diferencia > 0 ? "a favor" : "faltante"} de $${Math.abs(l.cierre.diferencia).toLocaleString("es-AR")}.`);
    if (l.ventasDespuesDelCierre > 0) alertas.push(`${n}: ${l.ventasDespuesDelCierre} venta(s) hechas DESPUÉS de cerrar la caja.`);
  }
  for (const e of esp.rows) alertas.push(`${nombreSucursal(e.sucursal)}: descuento especial ${e.pct}% en ${e.codigo} (${e.motivo ?? "sin motivo"}, autorizó ${e.autorizo ?? "?"}).`);
  for (const a of anul.rows) alertas.push(`${nombreSucursal(a.sucursal)}: ANULÓ la venta ${a.codigo} de $${a.total.toLocaleString("es-AR")} (${a.motivo}, por ${a.usuario ?? "?"}).`);
  for (const a of ajustes.rows) alertas.push(`Ajuste de stock: ${a.sku} ${a.nombre} (${a.cantidad} u.) en ${a.sucursal ? nombreSucursal(a.sucursal) : "?"} — ${a.motivo ?? "sin motivo"}.`);
  for (const c of camino.rows.filter((x) => x.dias >= 2)) alertas.push(`${nombreSucursal(c.destino)}: ${c.unidades} prendas enviadas hace ${c.dias} días siguen sin recibirse.`);

  const total = (f: (l: ResumenDia) => number) => locales.reduce((s, l) => s + f(l), 0);
  return {
    dia, generado: new Date().toISOString(),
    total: { ventas: total((l) => l.ventas), unidades: total((l) => l.unidades), cobrado: total((l) => l.totalCobrado), pagadoConNotas: total((l) => l.pagadoConNotas), notasEmitidas: total((l) => l.notasEmitidas), notasMonto: total((l) => l.notasMonto), diferenciaEfectivo: locales.reduce((s, l) => s + (l.cierre?.diferencia ?? 0), 0) },
    locales: locales.map((l) => ({ ...l, ahorroPromos: promos.rows.find((p) => p.sucursal === l.sucursal)?.ahorro ?? 0, ventasConPromo: promos.rows.find((p) => p.sucursal === l.sucursal)?.ventas ?? 0 })),
    descuentosEspeciales: esp.rows.map((e) => ({ sucursal: e.sucursal, ticket: e.codigo, hora: e.hora.toISOString(), pct: e.pct, motivo: e.motivo, autorizo: e.autorizo, descuento: e.descuento, total: e.total, cajero: e.vendedor })),
    ventasAnuladas: anul.rows.map((a) => ({ sucursal: a.sucursal, ticket: a.codigo, hora: a.hora.toISOString(), vendida: a.vendida.toISOString(), total: a.total, motivo: a.motivo, usuario: a.usuario })),
    ajustesDeStock: ajustes.rows.map((a) => ({ hora: a.hora.toISOString(), sku: a.sku, prenda: a.nombre, cantidad: a.cantidad, sucursal: a.sucursal, motivo: a.motivo, usuario: a.usuario })),
    enviosEnCamino: camino.rows.map((c) => ({ destino: c.destino, envios: c.envios, unidades: c.unidades, diasElMasViejo: c.dias })),
    alertas,
  };
}
export type Control = Awaited<ReturnType<typeof controlDiario>>;


// ---- Retiros de efectivo (cierres parciales y caja fuerte) ----
// origen "caja": cierre parcial, se saca plata de la caja durante el dia y se descuenta sola del cierre de ese dia; no se puede anotar si la caja de hoy ya se cerro.
// origen "caja_fuerte": plata que sale de la caja fuerte del local. En los dos casos queda quien se la lleva (responsable), a donde va y quien lo anoto.
// Usa el mismo candado que el cierre del dia, asi un retiro no se cuela justo mientras se cierra.
// origen "caja" = CIERRE PARCIAL: la plata sale de la caja durante el dia y se guarda en la caja fuerte (suma a la caja fuerte, destino fijo).
// origen "caja_fuerte" = retiro de la caja fuerte: sale plata de la caja fuerte hacia donde se diga (Deposito, banco...).
export async function retirarEfectivo(sucursal: string, origen: string, montoPedido: number, retiradoPor: string, destino: string, motivo: string, usuario: { id: number; nombre: string }) {
  sucOk(sucursal);
  if (origen !== "caja" && origen !== "caja_fuerte") throw new ErrorNegocio("Elegí de dónde sale la plata: la caja o la caja fuerte.");
  if (!Number.isInteger(montoPedido) || montoPedido < 1 || montoPedido > 2_000_000_000) throw new ErrorNegocio("El monto tiene que ser un número entero mayor a 0.");
  const quien = retiradoPor.replace(/\s+/g, " ").trim();
  if (quien.length < 2 || quien.length > 80) throw new ErrorNegocio("Poné quién se lleva la plata.");
  const dest = origen === "caja" ? "Caja fuerte" : destino.replace(/\s+/g, " ").trim().slice(0, 60);
  const mot = motivo.trim();
  if (mot.length > 200) throw new ErrorNegocio("El motivo es muy largo (máximo 200 letras).");
  const hoy = await hoyAR();
  const clave = `caja:${sucursal}:${hoy}`;
  const c = await pool.connect();
  try {
    await c.query("select pg_advisory_lock(hashtext($1))", [clave]);
    if (origen === "caja" && (await c.query("select 1 from cierres_caja where sucursal_id = $1 and dia = $2::date", [sucursal, hoy])).rowCount) {
      throw new ErrorNegocio("La caja de hoy ya está cerrada: ya no se puede hacer un cierre parcial (el cierre ya mandó todo a la caja fuerte).");
    }
    const r = await c.query<{ id: number }>(
      `insert into retiros_efectivo (sucursal_id, origen, monto, retirado_por, destino, motivo, registrado_por, usuario_id, a_caja_fuerte) values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id::int as id`,
      [sucursal, origen, montoPedido, quien, dest || null, mot || null, usuario.nombre, usuario.id, origen === "caja"]);
    return { id: r.rows[0].id };
  } finally {
    await c.query("select pg_advisory_unlock(hashtext($1))", [clave]).catch(() => {});
    c.release();
  }
}

// Conteo de la caja fuerte: se cuenta la plata que hay de verdad y se guarda la diferencia contra lo que el sistema decia (ajuste + o -).
export async function contarCajaFuerte(sucursal: string, contadoPedido: number, motivo: string, usuario: { id: number; nombre: string }) {
  sucOk(sucursal);
  if (!Number.isInteger(contadoPedido) || contadoPedido < 0 || contadoPedido > 2_000_000_000) throw new ErrorNegocio("Lo contado tiene que ser un número entero (0 o más).");
  const mot = motivo.trim();
  if (mot.length > 200) throw new ErrorNegocio("El motivo es muy largo (máximo 200 letras).");
  const r = await pool.query<{ id: number | null; diferencia: number }>(
    `with saldo as (
       select coalesce((select sum(c.efectivo_contado - c.fondo_siguiente) from cierres_caja c where c.sucursal_id = $1 and c.fondo_siguiente is not null), 0)
            + coalesce((select sum(p.monto) from retiros_efectivo p where p.sucursal_id = $1 and p.a_caja_fuerte), 0)
            + coalesce((select sum(a.monto) from ajustes_caja_fuerte a where a.sucursal_id = $1), 0)
            - coalesce((select sum(x.monto) from retiros_efectivo x where x.sucursal_id = $1 and x.origen = 'caja_fuerte'), 0) as v),
     ins as (
       insert into ajustes_caja_fuerte (sucursal_id, monto, contado, motivo, registrado_por, usuario_id)
       select $1, $2::int - saldo.v, $2, $3, $4, $5 from saldo where $2::int - saldo.v <> 0 returning id, monto)
     select (select id::int from ins) as id, ($2::int - (select v from saldo))::float8 as diferencia`,
    [sucursal, contadoPedido, mot || null, usuario.nombre, usuario.id]);
  return { id: r.rows[0].id, diferencia: r.rows[0].diferencia };
}
