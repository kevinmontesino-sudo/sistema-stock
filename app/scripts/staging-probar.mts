// PRUEBAS AUTOMATICAS de punta a punta contra la COPIA DE PRUEBAS (sistema_stock_staging).
// Usa las mismas funciones que el sistema (lib/repo.ts, lib/promosAdmin.ts, lib/informes.ts) con los datos reales copiados:
// carga prendas "ZZ Prueba ...", las envia a White y las recibe, vende con cada medio de pago, con promos (3x2 y precio),
// con descuento especial, devuelve, paga con nota de credito, reimprime tickets y controla que informes y totales cierren.
// Deja prendas y ventas "ZZ" en la copia: despues correr `npm run staging:refrescar` para volver a tenerla igual a la real.
// Uso: npm run staging:probar   (sale con codigo 1 si algo da MAL)
import pg from "pg";

// ---- Guarda: solo contra la copia de pruebas local. Se controla ANTES de cargar el sistema (que abre la conexion). ----
const url = process.env.DATABASE_URL ?? "";
const u = (() => { try { return new URL(url); } catch { return null; } })();
if (!u || u.hostname !== "127.0.0.1" || (u.port || "5432") !== "5432" || u.pathname !== "/sistema_stock_staging") {
  console.error("Me niego: estas pruebas solo se corren contra la copia de pruebas local (127.0.0.1:5432/sistema_stock_staging).");
  process.exit(1);
}
{
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  const r = await c.query<{ db: string; port: string }>("select current_database() as db, current_setting('port') as port");
  await c.end();
  if (r.rows[0].db !== "sistema_stock_staging" || r.rows[0].port !== "5432") {
    console.error("Me niego: la conexion no quedo en la copia de pruebas.");
    process.exit(1);
  }
}

const repo = await import("../lib/repo");
const { comisiones } = await import("../lib/comisiones");
const promosAdmin = await import("../lib/promosAdmin");
const inf = await import("../lib/informes");
const { montoNotaAplicable, preciosDe, textoPrecioEtiqueta } = await import("../lib/util");
const { etiquetaTspl } = await import("../lib/tspl");
const { etiquetasPdf } = await import("../lib/etiquetaPdf");
const { lineasTicket } = await import("../lib/ticketLineas");
const { mediosParaPromo } = await import("../lib/promos");
const { empresa } = await import("../lib/empresa.config");
const { pool } = await import("../lib/db");

type Fila = { prueba: string; ok: boolean; detalle: string };
const filas: Fila[] = [];
const check = (prueba: string, ok: boolean, detalle = "") => { filas.push({ prueba, ok, detalle }); };
const igual = (prueba: string, real: unknown, esperado: unknown) =>
  check(prueba, JSON.stringify(real) === JSON.stringify(esperado), `dio ${JSON.stringify(real)}, esperado ${JSON.stringify(esperado)}`);
async function paso(nombre: string, fn: () => Promise<void>) {
  try { await fn(); } catch (e) { check(nombre, false, `ERROR: ${(e as Error).message}`); }
}
async function debeFallar(prueba: string, fn: () => Promise<unknown>, texto: RegExp) {
  try { await fn(); check(prueba, false, "no dio error y tenia que darlo"); }
  catch (e) { const m = (e as Error).message; check(prueba, e instanceof repo.ErrorNegocio && texto.test(m), m); }
}

const LOCAL = "white";
const stockDe = async (sku: string, suc: string) =>
  (await pool.query<{ n: number }>("select coalesce(sum(cantidad), 0)::int as n from stock where sku = $1 and sucursal_id = $2", [sku, suc])).rows[0].n;
const pagosEnBase = async (codigo: string) =>
  (await pool.query<{ suma: number; total: number; n: number }>(
    `select coalesce(sum(p.monto), 0)::int as suma, max(v.total)::int as total, count(p.id)::int as n
     from ventas v left join venta_pagos p on p.venta_id = v.id where v.codigo = $1`, [codigo])).rows[0];

type Venta = Awaited<ReturnType<typeof repo.registrarVenta>>;
const ventas: { nombre: string; v: Venta }[] = [];
// Registra una venta y controla: total esperado, suma de pagos = total (en la respuesta y en la base) y que baje el stock.
async function vender(nombre: string, items: { sku: string; cant: number; promoManualId?: number }[], pagos: { medioId: string; monto: number | null }[],
  esperado: number, o: { especial?: { pct: number; motivo: string; autorizo: string }; clave?: string } = {}) {
  const antes = await Promise.all(items.map((i) => stockDe(i.sku, LOCAL)));
  const v = await repo.registrarVenta(LOCAL, items, pagos, o.clave, o.especial);
  ventas.push({ nombre, v });
  igual(`${nombre}: total`, v.total, esperado);
  igual(`${nombre}: suma de pagos = total`, v.pagos.reduce((s, p) => s + p.monto, 0), v.total);
  const b = await pagosEnBase(v.codigo);
  check(`${nombre}: en la base, pagos = total`, b.suma === b.total && b.total === v.total, `pagos ${b.suma}, total ${b.total}`);
  const despues = await Promise.all(items.map((i) => stockDe(i.sku, LOCAL)));
  igual(`${nombre}: baja el stock`, despues, antes.map((n, k) => n - items[k].cant));
  return v;
}

// ---- Porcentajes de los medios de pago: SIEMPRE de la base (la prueba sirve antes y despues del cambio de estructura de precios) ----
const mediosBase = await repo.listarMediosPago();
const pct = (id: string) => mediosBase.find((m) => m.id === id)?.ajustePct ?? NaN;
/** Lo que paga el cliente por `lista` pesos de lista en el medio `id`. */
const pc = (lista: number, id: string) => Math.round(lista * (1 + pct(id) / 100));
const cambio = await pool.query<{ aplicado_en: Date; factor: number; sufijo: string }>(
  "select aplicado_en, factor::float8 as factor, sufijo from cambios_lista where revertido_en is null order by id desc limit 1",
).then((r) => r.rows[0] ?? null).catch(() => null);
const sello = new Date().toISOString().replace(/\D/g, "").slice(2, 14);
const hoy = await inf.hoyArgentina();
const params = await inf.validarParams({ desde: hoy, hasta: hoy, sucursal: LOCAL });
const resumenAntes = (await inf.resumen(params)).total;
const stockAntes = await inf.stock(params);
const ingresosAntes = await inf.ingresos(params);
const notasAntes = (await inf.notasCredito(params)).resumen;
const cajaAntes = await repo.ventasDeHoy(LOCAL);

// Las promos reales vigentes cambiarian los totales: se apagan durante la prueba y se vuelven a prender al final.
const promosReales = (await pool.query<{ id: number }>("select id::int as id from promos where activa")).rows.map((r) => r.id);
if (promosReales.length) await pool.query("update promos set activa = false where id = any($1)", [promosReales]);

let A = "", B = "";
try {
  // ---- 1. Cargar prendas y enviarlas a un local ----
  await paso("Cargar prendas", async () => {
    const pa = await repo.cargar({ categoria: "Remera", nombre: `ZZ Prueba A ${sello}`, precio: 10000, cantidad: 20, reparto: { [LOCAL]: 15 } });
    const pb = await repo.cargar({ categoria: "Remera", nombre: `ZZ Prueba B ${sello}`, precio: 6000, cantidad: 10, reparto: { [LOCAL]: 10 } });
    A = pa.sku; B = pb.sku;
    igual("Carga A: queda en deposito", pa.stock.deposito, 5);
    igual("Carga A: en camino a White", pa.enCamino[LOCAL], 15);
    igual("Carga B: en camino a White", pb.enCamino[LOCAL], 10);
    igual("Carga: todavia sin stock en White", [await stockDe(A, LOCAL), await stockDe(B, LOCAL)], [0, 0]);
    check("Carga: aparece en el listado", (await repo.listar({ q: `ZZ Prueba ${sello}` })).length === 2);
  });
  if (!A || !B) throw new Error("No se pudieron cargar las prendas de prueba: no sigo.");

  // ---- 2. Recibir en el local ----
  await paso("Recibir en White", async () => {
    const r1 = await repo.recibirPrenda(LOCAL, A);
    igual("Recibir 1 prenda escaneada", [r1.desde, await stockDe(A, LOCAL)], ["deposito", 1]);
    const pend = (await repo.listarPendientes(LOCAL)).filter((t) => t.sku === A || t.sku === B);
    igual("Pendientes de recibir", pend.map((t) => t.cantidad - t.recibidas).sort(), [10, 14]);
    for (const t of pend) await repo.recibirTraslado(t.id, LOCAL);
    igual("Recibir todo: stock en White", [await stockDe(A, LOCAL), await stockDe(B, LOCAL)], [15, 10]);
    igual("Recibir todo: nada pendiente", (await repo.listarPendientes(LOCAL)).filter((t) => t.sku === A || t.sku === B).length, 0);
  });

  // ---- 3. Ventas con cada medio de pago (efectivo -20%, tarjeta +20%) ----
  igual("Medios de pago activos", mediosBase.map((m) => m.id).sort(), ["efectivo", "tarjeta", "transferencia"]);
  check("Medios: el efectivo nunca sale mas caro que la transferencia, ni esta mas que la tarjeta", pct("efectivo") <= pct("transferencia") && pct("transferencia") <= pct("tarjeta"),
    `efectivo ${pct("efectivo")}, transferencia ${pct("transferencia")}, tarjeta ${pct("tarjeta")}`);
  if (cambio) {
    igual("Estructura nueva: la lista es el precio de tarjeta (0%)", pct("tarjeta"), 0);
    check("Estructura nueva: efectivo y transferencia con descuento", pct("efectivo") < 0 && pct("transferencia") < 0 && pct("efectivo") <= pct("transferencia"));
  }
  await paso("Venta efectivo", async () => { await vender("Venta efectivo", [{ sku: A, cant: 1 }], [{ medioId: "efectivo", monto: null }], pc(10000, "efectivo")); });
  let vTransf: Venta | undefined, vMixta: Venta | undefined;
  await paso("Venta transferencia", async () => { vTransf = await vender("Venta transferencia", [{ sku: A, cant: 1 }], [{ medioId: "transferencia", monto: null }], pc(10000, "transferencia")); });
  await paso("Venta tarjeta", async () => { await vender("Venta tarjeta", [{ sku: A, cant: 1 }], [{ medioId: "tarjeta", monto: null }], pc(10000, "tarjeta")); });
  const mixtaTransf = Math.round(5000 / (1 + pct("transferencia") / 100)); // lista que cubren los 5.000 entregados por transferencia
  const mixtaEfvo = pc(20000 - mixtaTransf, "efectivo");
  await paso("Venta mixta", async () => {
    // Lista 20.000: 5.000 por transferencia (cubren 5.000 / (1 + %) de lista) + el resto en efectivo con su porcentaje.
    vMixta = await vender("Venta mixta", [{ sku: A, cant: 2 }], [{ medioId: "transferencia", monto: 5000 }, { medioId: "efectivo", monto: null }], 5000 + mixtaEfvo);
    igual("Venta mixta: dos pagos", vMixta.pagos.map((p) => `${p.medioId}:${p.monto}`), ["transferencia:5000", `efectivo:${mixtaEfvo}`]);
  });

  // ---- 4. Promos ----
  await paso("Promo 3x2", async () => {
    const p = await promosAdmin.crearPromo({ nombre: `ZZ 3x2 ${sello}`, tipo: "nxm", n: 3, m: 2, sucursales: [LOCAL], desde: hoy, hasta: hoy }, { usuarioId: null, origen: "staging-probar" });
    igual("Promo 3x2: vigente", p.estado, "vigente");
    // 10.000 + 10.000 + 6.000 = 26.000; la mas barata (6.000) va gratis: 20.000.
    const v = await vender("Venta 3x2", [{ sku: A, cant: 2 }, { sku: B, cant: 1 }], [{ medioId: "transferencia", monto: null }], pc(20000, "transferencia"));
    igual("Venta 3x2: descuento", v.promo?.monto, 6000);
    const enBase = (await pool.query("select promo_id::int as id from ventas where codigo = $1", [v.codigo])).rows[0].id;
    igual("Venta 3x2: guarda la promo", enBase, p.id);
    await promosAdmin.desactivarPromo(p.id);
    const fila = (await promosAdmin.listarPromos()).find((x) => x.id === p.id);
    igual("Promo 3x2: estadistica y baja", [fila?.estado, fila?.ventas, fila?.descontado], ["desactivada", 1, 6000]);
  });
  await paso("Promo precio", async () => {
    // "Todo a $5.000": por defecto SIN descuentos por medio de pago (precio unico): se paga lo mismo con efectivo, transferencia o tarjeta
    // (un recargo, si algun medio lo tuviera, se mantiene). 2 prendas de 10.000 en efectivo = 10.000.
    const p = await promosAdmin.crearPromo({ nombre: `ZZ Feria ${sello}`, tipo: "precio", precio: 5000, sucursales: [LOCAL], desde: hoy, hasta: hoy }, { usuarioId: null, origen: "staging-probar" });
    const unico = (id: string) => Math.round(5000 * (1 + Math.max(pct(id), 0) / 100));
    const v = await vender("Venta promo precio (efectivo)", [{ sku: A, cant: 2 }], [{ medioId: "efectivo", monto: null }], 2 * unico("efectivo"));
    igual("Promo precio: descuento", v.promo?.monto, 10000);
    const vt = await vender("Venta promo precio (transferencia)", [{ sku: A, cant: 1 }], [{ medioId: "transferencia", monto: null }], unico("transferencia"));
    const vk = await vender("Venta promo precio (tarjeta)", [{ sku: A, cant: 1 }], [{ medioId: "tarjeta", monto: null }], unico("tarjeta"));
    // Decision (d): sin descuento de efectivo los medios con descuento pasan a 0%: el efectivo NUNCA sale mas caro que la transferencia.
    check("Promo precio unico: efectivo <= transferencia <= tarjeta", v.total / 2 <= vt.total && vt.total <= vk.total, `${v.total / 2}, ${vt.total}, ${vk.total}`);
    await promosAdmin.desactivarPromo(p.id);
  });
  await paso("Promo precio con descuento de efectivo (precio ya ajustado)", async () => {
    // Una promo de precio que SI lleva los descuentos por medio de pago (la que el script de precios multiplica por la lista): P = 6.000 de lista.
    const p = await promosAdmin.crearPromo({ nombre: `ZZ Feria ajustada ${sello}`, tipo: "precio", precio: 6000, descuento_efectivo: true, sucursales: [LOCAL], desde: hoy, hasta: hoy }, { usuarioId: null, origen: "staging-probar" });
    const v = await vender("Venta promo precio con descuento (efectivo)", [{ sku: A, cant: 1 }], [{ medioId: "efectivo", monto: null }], pc(6000, "efectivo"));
    igual("Promo precio ajustada: descuento", v.promo?.monto, 4000);
    const vt = await vender("Venta promo precio con descuento (transferencia)", [{ sku: A, cant: 1 }], [{ medioId: "transferencia", monto: null }], pc(6000, "transferencia"));
    check("Promo precio ajustada: el efectivo sale mas barato que la transferencia", v.total <= vt.total, `${v.total} vs ${vt.total}`);
    await promosAdmin.desactivarPromo(p.id);
  });
  await paso("Medios para promo sin descuento", async () => {
    const sinDesc = mediosParaPromo(mediosBase, { descuentoEfectivo: false });
    const conDesc = mediosParaPromo(mediosBase, { descuentoEfectivo: true });
    igual("Sin descuento: ningun medio queda con descuento", sinDesc.every((m) => m.ajustePct >= 0), true);
    igual("Con descuento: los medios quedan como en la base", conDesc.map((m) => m.ajustePct), mediosBase.map((m) => m.ajustePct));
    const cuanto = (id: string) => sinDesc.find((m) => m.id === id)!.ajustePct;
    check("Sin descuento: efectivo no paga mas que la transferencia", cuanto("efectivo") <= cuanto("transferencia"), `${cuanto("efectivo")} vs ${cuanto("transferencia")}`);
  });
  await paso("Descuento especial", async () => {
    // 16.000 con 10% especial = 14.400 a precio de lista, con el porcentaje de la transferencia; queda en auditoria y en Oficina > Promos.
    const v = await vender("Venta descuento especial", [{ sku: A, cant: 1 }, { sku: B, cant: 1 }], [{ medioId: "transferencia", monto: null }], pc(14400, "transferencia"),
      { especial: { pct: 10, motivo: "ZZ prueba automatica", autorizo: "ZZ Staging" } });
    const a = await pool.query("select 1 from auditoria where accion = 'descuento_especial' and detalle->>'venta' = $1", [v.codigo]);
    igual("Descuento especial: auditado", a.rowCount, 1);
    check("Descuento especial: lo ve la oficina", (await promosAdmin.descuentosEspeciales(20)).some((x) => x.codigo === v.codigo));
  });

  await paso("Curva Plus (solo Deposito)", async () => {
    const cp = { pct: 0, motivo: "", autorizo: "ZZ Staging", curvaPlus: true };
    await debeFallar("Curva Plus: fuera de Deposito no", () => repo.registrarVenta(LOCAL, [{ sku: A, cant: 1 }], [{ medioId: "transferencia", monto: null }], undefined, cp), /solo se aplica/);
    const DEPO = "deposito";
    const C = (await repo.cargar({ categoria: "Remera", nombre: `ZZ Curva ${sello}`, precio: 20000, cantidad: 4, reparto: {} })).sku;
    const v = await repo.registrarVenta(DEPO, [{ sku: C, cant: 2 }], [{ medioId: "transferencia", monto: null }], undefined, { ...cp, pct: 50 });
    igual("Curva Plus: 25% fijo sobre la lista (el % que mande la pantalla no cuenta)", v.total, pc(30000, "transferencia"));
    igual("Curva Plus: nombre en el ticket", v.promo?.nombre, "Curva Plus (25%)");
    const ve = await repo.registrarVenta(DEPO, [{ sku: C, cant: 1 }], [{ medioId: "efectivo", monto: null }], undefined, cp);
    igual("Curva Plus: con efectivo se suma el descuento del medio", ve.total, pc(15000, "efectivo"));
    const a = await pool.query("select 1 from auditoria where accion = 'curva_plus' and detalle->>'venta' = $1", [v.codigo]);
    igual("Curva Plus: auditado", a.rowCount, 1);
    check("Curva Plus: lo ve la oficina", (await promosAdmin.descuentosEspeciales(20)).some((x) => x.codigo === v.codigo && x.motivo === "Curva Plus"));
  });

  await paso("Ajustar lo que esta en camino y eliminar con envios pendientes", async () => {
    const ZEL = "zelarrayan";
    const M = (await repo.cargar({ categoria: "Malla", nombre: `ZZ Malla ${sello}`, precio: 9000, cantidad: 14, reparto: { [LOCAL]: 10, [ZEL]: 4 } })).sku;
    await debeFallar("En camino: no se puede subir", () => repo.ajustarEnCamino(M, LOCAL, 12, "ZZ prueba"), /solo se puede bajar/);
    const p1 = await repo.ajustarEnCamino(M, LOCAL, 6, "ZZ se mandaron de mas");
    igual("En camino: baja de 10 a 6 sin tocar el stock", [p1.enCamino[LOCAL], p1.stock["deposito"] ?? 0], [6, 0]);
    const pend = (await repo.listarPendientes(LOCAL)).filter((t) => t.sku === M);
    igual("En camino: el local ve 6 para recibir", pend.reduce((s, t) => s + (t.cantidad - t.recibidas), 0), 6);
    await repo.eliminar(M);
    igual("Eliminar: ya no queda nada en camino", (await repo.listarPendientes(ZEL)).filter((t) => t.sku === M).length, 0);
  });

  await paso("Retiro de la empresa (regalo sin cobrar)", async () => {
    const R = (await repo.cargar({ categoria: "Remera", nombre: `ZZ Miche ${sello}`, precio: 10950, cantidad: 6, reparto: {} })).sku;
    await debeFallar("Retiro: sin motivo no", () => repo.retiroEmpresa("deposito", [{ sku: R, cant: 1 }], "x"), /para quién/);
    await debeFallar("Retiro: no mas que el stock", () => repo.retiroEmpresa("deposito", [{ sku: R, cant: 9 }], "ZZ regalo prueba"), /solo hay/);
    const ventasAntes = (await pool.query("select count(*)::int as n from ventas")).rows[0].n;
    const r = await repo.retiroEmpresa("deposito", [{ sku: R, cant: 5 }], "ZZ regalo a cliente prueba");
    igual("Retiro: unidades y valor a lista", [r.unidades, r.valorLista], [5, 54750]);
    igual("Retiro: baja el stock", await stockDe(R, "deposito"), 1);
    igual("Retiro: no crea ventas", (await pool.query("select count(*)::int as n from ventas")).rows[0].n, ventasAntes);
    const lista = await repo.retirosEmpresa(20);
    check("Retiro: lo ve la oficina con el motivo", lista.some((x) => x.sku === R && x.cantidad === 5 && x.motivo === "ZZ regalo a cliente prueba" && x.valor === 54750));
  });

  await paso("Regalo de la empresa con una compra", async () => {
    const G = (await repo.cargar({ categoria: "Remera", nombre: `ZZ Regalo ${sello}`, precio: 12000, cantidad: 5, reparto: {} })).sku;
    const tr = [{ medioId: "transferencia", monto: null as number | null }];
    const v = await repo.registrarVenta("deposito", [{ sku: G, cant: 3 }], tr, undefined, undefined, undefined, [{ sku: G, cant: 1 }]);
    igual("Regalo: se cobran solo las 3", v.total, pc(36000, "transferencia"));
    igual("Regalo: sale en el ticket", v.regalos, [{ sku: G, nombre: v.items[0].nombre, cant: 1 }]);
    igual("Regalo: baja 4 del stock", await stockDe(G, "deposito"), 1);
    check("Regalo: lo ve la oficina", (await repo.retirosEmpresa(20)).some((x) => x.sku === G && x.cantidad === 1 && x.motivo.includes(v.codigo)));
    igual("Regalo: el ticket reimpreso lo trae", (await repo.ticketPorCodigo(v.codigo, null)).regalos?.[0]?.cant, 1);
    await debeFallar("Regalo: no alcanza el stock", () => repo.registrarVenta("deposito", [{ sku: G, cant: 1 }], tr, undefined, undefined, undefined, [{ sku: G, cant: 1 }]), /no alcanza/);
    await repo.anularVenta(v.codigo, "ZZ prueba regalo", { soloSucursal: null, admin: true });
    igual("Regalo: al anular vuelve todo al stock", await stockDe(G, "deposito"), 5);
  });

  await paso("Cuenta Deposito con stock de Zelarrayan", async () => {
    const ZEL = "zelarrayan";
    const Z = (await repo.cargar({ categoria: "Remera", nombre: `ZZ DepZel ${sello}`, precio: 15000, cantidad: 4, reparto: { [ZEL]: 3 } })).sku;
    for (const t of await repo.listarPendientes(ZEL)) if (t.sku === Z) await repo.recibirTraslado(t.id, ZEL);
    const tr = [{ medioId: "transferencia", monto: null as number | null }];
    const v = await repo.registrarVenta("deposito", [{ sku: Z, cant: 2 }], tr, undefined, undefined, undefined, [], [ZEL]);
    igual("DepZel: descuenta de Zelarrayan, no de Deposito", [await stockDe(Z, ZEL), await stockDe(Z, "deposito")], [1, 1]);
    const fila = (await pool.query("select v.sucursal_id, vi.stock_de from ventas v join venta_items vi on vi.venta_id = v.id where v.codigo = $1", [v.codigo])).rows[0];
    igual("DepZel: la venta (la plata) es de Deposito y el stock de Zelarrayan", [fila.sucursal_id, fila.stock_de], ["deposito", ZEL]);
    await debeFallar("DepZel: no puede vender stock de Deposito", () => repo.registrarVenta("deposito", [{ sku: Z, cant: 1, origen: "deposito" }], tr, undefined, undefined, undefined, [], [ZEL]), /no puede vender/);
    await repo.anularVenta(v.codigo, "ZZ prueba depzel", { soloSucursal: null, admin: true });
    igual("DepZel: al anular vuelve a Zelarrayan", await stockDe(Z, ZEL), 3);
  });

  // ---- 5. Devoluciones y notas de credito ----
  let nota1 = "", nota2 = "", ajuste2 = 0, monto2 = 0;
  await paso("Devolucion", async () => {
    const dv = await repo.ventaParaDevolucion(vTransf!.codigo, LOCAL);
    const antes = await stockDe(A, LOCAL);
    const n = await repo.emitirNota(LOCAL, vTransf!.codigo, [{ itemId: dv.items[0].id, cant: 1, falladas: 0 }], LOCAL);
    nota1 = n.codigo;
    igual("Devolucion: monto de la nota", [n.montoInicial, n.saldo], [vTransf!.total, vTransf!.total]);
    if (cambio) igual("Devolucion de una venta posterior al corte: sin conversion", n.ajustePct, pct("transferencia"));
    igual("Devolucion: vuelve al stock", await stockDe(A, LOCAL), antes + 1);
    await debeFallar("Devolucion: no se devuelve dos veces", () => repo.emitirNota(LOCAL, vTransf!.codigo, [{ itemId: dv.items[0].id, cant: 1, falladas: 0 }], LOCAL), /ya se devolvieron/);
  });
  await paso("Devolucion con fallada", async () => {
    const dv = await repo.ventaParaDevolucion(vMixta!.codigo, LOCAL);
    const antes = await stockDe(A, LOCAL);
    // Venta mixta: 20.000 de lista pagados `vMixta.total`. La nota vale lo pagado y lleva el ajuste promedio de los dos medios.
    const n = await repo.emitirNota(LOCAL, vMixta!.codigo, [{ itemId: dv.items[0].id, cant: 2, falladas: 1 }], LOCAL);
    nota2 = n.codigo; ajuste2 = n.ajustePct; monto2 = n.montoInicial;
    igual("Devolucion mixta: nota y ajuste", [n.montoInicial, n.ajustePct], [vMixta!.total, Math.round((vMixta!.total / 20000 - 1) * 1_000_000) / 10_000]);
    igual("Devolucion mixta: la fallada no vuelve al stock", await stockDe(A, LOCAL), antes + 1);
  });
  await paso("Pagar con nota", async () => {
    const v = await vender("Venta pagada con nota", [{ sku: A, cant: 1 }], [{ medioId: `nota:${nota1}`, monto: vTransf!.total }, { medioId: "transferencia", monto: null }], vTransf!.total);
    igual("Pago con nota: un solo pago", v.pagos.length, 1);
    igual("Pago con nota: saldo", (await repo.notaPorCodigo(nota1)).saldo, 0);
    await debeFallar("Nota usada: no se puede usar otra vez", () => repo.registrarVenta(LOCAL, [{ sku: A, cant: 1 }], [{ medioId: `nota:${nota1}`, monto: vTransf!.total }, { medioId: "transferencia", monto: null }]), /ya fue usada/);
  });
  await paso("Pagar con parte de una nota", async () => {
    // 16.000 de lista con la nota de la venta mixta: la nota cubre 16.000 x (1 + ajuste); lo que sobra queda de saldo.
    const k = 1 + ajuste2 / 100;
    const usa = montoNotaAplicable(16000, monto2, ajuste2);
    igual("Parte de nota: monto aplicable", usa, Math.min(monto2, Math.round(16000 * k)));
    const resto = 16000 - Math.round(usa / k);
    await vender("Venta con parte de nota", [{ sku: A, cant: 1 }, { sku: B, cant: 1 }], [{ medioId: `nota:${nota2}`, monto: usa }, { medioId: "efectivo", monto: null }], usa + (resto > 0 ? pc(resto, "efectivo") : 0));
    igual("Parte de nota: saldo que queda", (await repo.notaPorCodigo(nota2)).saldo, monto2 - usa);
  });

  // ---- 6. Controles de seguridad de la caja ----
  await paso("Cobro repetido", async () => {
    const clave = `zz-staging-${sello}`;
    const v1 = await vender("Cobro con clave", [{ sku: A, cant: 1 }], [{ medioId: "transferencia", monto: null }], pc(10000, "transferencia"), { clave });
    const antes = await stockDe(A, LOCAL);
    const v2 = await repo.registrarVenta(LOCAL, [{ sku: A, cant: 1 }], [{ medioId: "transferencia", monto: null }], clave);
    igual("Cobro repetido: no duplica la venta", [v2.nueva, v2.codigo, await stockDe(A, LOCAL)], [false, v1.codigo, antes]);
  });
  await debeFallar("Sin stock suficiente: no vende", () => repo.registrarVenta(LOCAL, [{ sku: B, cant: 999 }], [{ medioId: "efectivo", monto: null }]), /solo hay/);
  await debeFallar("Pago que se pasa del total: no vende", () => repo.registrarVenta(LOCAL, [{ sku: B, cant: 1 }], [{ medioId: "transferencia", monto: 50000 }, { medioId: "efectivo", monto: null }]), /supera/);

  // ---- 7. Reimprimir tickets ----
  await paso("Reimprimir tickets", async () => {
    for (const { nombre, v } of ventas) {
      const t = await repo.ticketPorCodigo(v.codigo, LOCAL);
      check(`Reimprimir: ${nombre}`, t.total === v.total && t.sucursal === LOCAL && t.pagos.reduce((s, p) => s + p.monto, 0) === v.total
        && t.items.reduce((s, i) => s + i.cant, 0) === v.items.reduce((s, i) => s + i.cant, 0), `ticket ${t.total}, venta ${v.total}`);
    }
    await debeFallar("Reimprimir: otro local no ve el ticket", () => repo.ticketPorCodigo(ventas[0].v.codigo, "zelarrayan"), /se hizo en/);
  });

  // ---- 8. Informes: lo vendido hoy tiene que aparecer exacto ----
  await paso("Informes", async () => {
    const nuevas = ventas.filter((x) => x.v.nueva);
    const sumTotal = nuevas.reduce((s, x) => s + x.v.total, 0);
    const sumLista = nuevas.reduce((s, x) => s + x.v.subtotal, 0);
    const conNotas = nuevas.reduce((s, x) => s + x.v.pagos.filter((p) => p.medioId.startsWith("nota:")).reduce((t, p) => t + p.monto, 0), 0);
    const r = (await inf.resumen(params)).total;
    igual("Informe resumen: ventas", r.ventas - resumenAntes.ventas, nuevas.length);
    igual("Informe resumen: total pagado", r.totalPagado - resumenAntes.totalPagado, sumTotal);
    igual("Informe resumen: a precio de lista", r.lista - resumenAntes.lista, sumLista);
    igual("Informe resumen: pagado con notas", r.pagadoConNotas - resumenAntes.pagadoConNotas, conNotas);
    igual("Informe resumen: cobrado en caja", r.cobradoEnCaja - resumenAntes.cobradoEnCaja, sumTotal - conNotas);
    igual("Informe resumen: medios suman el total", r.porMedio.reduce((s, m) => s + m.monto, 0), r.totalPagado);
    const st = await inf.stock(params);
    igual("Informe stock: unidades en White", st.totalUnidades - stockAntes.totalUnidades, (await stockDe(A, LOCAL)) + (await stockDe(B, LOCAL)));
    const ing = await inf.ingresos(params);
    igual("Informe ingresos: cargado", ing.totalCargado - ingresosAntes.totalCargado, 63); // 30 + 4 (Curva Plus) + 14 (en camino) + 6 (retiro) + 5 (regalo) + 4 (depzel)
    const env = (x: typeof ing) => x.enviosPorDestino.find((e) => e.destino === LOCAL) ?? { enviadas: 0, recibidas: 0 };
    igual("Informe ingresos: enviado y recibido", [env(ing).enviadas - env(ingresosAntes).enviadas, env(ing).recibidas - env(ingresosAntes).recibidas], [25, 25]);
    const nc = (await inf.notasCredito(params)).resumen;
    igual("Informe notas: emitidas y usadas", [nc.emitidas - notasAntes.emitidas, nc.montoEmitido - notasAntes.montoEmitido, nc.usadoComoPagoEnElPeriodo - notasAntes.usadoComoPagoEnElPeriodo], [2, vTransf!.total + monto2, conNotas]);
    const caja = await repo.ventasDeHoy(LOCAL);
    igual("Caja del dia: cantidad de ventas", caja.ventas - cajaAntes.ventas, nuevas.length);
    check("Panel completo (todos los informes)", !!(await inf.panelCompleto(await inf.validarParams({}))).resumen);
    check("Listado de ventas del dia", (await repo.ventasListado(LOCAL, hoy, hoy)).filter((x) => nuevas.some((n) => n.v.codigo === x.codigo)).length === nuevas.length);
  });


  // ---- 8b. Nueva estructura de precios: devolucion de una venta anterior al corte, nota convertida usada en una compra ----
  await paso("Devolucion de una venta anterior al corte", async () => {
    const corte = await repo.corteDeLista();
    if (!corte) { check("Corte de lista: sin cambio aplicado no hay conversion (estructura anterior)", true); return; }
    // "Se envejece" una venta de prueba a 1 hora antes del corte (solo en la copia: el trigger de ventas se destraba con app.mantenimiento).
    const objetivo = new Date(corte.fecha.getTime() - 3_600_000);
    if (Date.now() - objetivo.getTime() > 14 * 86_400_000) { check("Corte de lista: el cambio tiene mas de 14 dias, no se puede probar la devolucion anterior al corte", true); return; }
    const v = await repo.registrarVenta(LOCAL, [{ sku: B, cant: 2 }], [{ medioId: "efectivo", monto: null }]);
    const c = await pool.connect();
    try {
      await c.query("begin");
      await c.query("set local app.mantenimiento = 'on'");
      await c.query("update ventas set creado_en = $2 where codigo = $1", [v.codigo, objetivo]);
      await c.query("commit");
    } finally { c.release(); }
    const dv = await repo.ventaParaDevolucion(v.codigo, LOCAL);
    igual("Devolucion anterior al corte: el valor mostrado es lo que se pago", dv.items[0].valor, Math.round(v.total / 2));
    const n = await repo.emitirNota(LOCAL, v.codigo, [{ itemId: dv.items[0].id, cant: 2, falladas: 0 }], LOCAL);
    const k = 1 + pct("efectivo") / 100;
    const esperado = Math.round((k / corte.factor - 1) * 1_000_000) / 10_000;
    igual("Devolucion anterior al corte: la nota vale lo que se pago", n.montoInicial, v.total);
    igual("Devolucion anterior al corte: porcentaje convertido (÷ factor)", n.ajustePct, esperado);
    // La nota cubre la misma prenda: con la lista nueva (x factor) el valor de lista que cubre es factor veces el de antes.
    const valorAntes = n.montoInicial / k, valorAhora = n.montoInicial / (1 + n.ajustePct / 100);
    check("Nota convertida: cubre factor veces el valor de lista", Math.abs(valorAhora - valorAntes * corte.factor) <= 1, `${valorAhora} vs ${valorAntes * corte.factor}`);
    // Usada en una compra de B (6.000 de lista): paga 6.000 x (1 + %nota) y el resto queda de saldo.
    const paga = Math.round(6000 * (1 + n.ajustePct / 100));
    const vn = await vender("Venta pagada con nota convertida", [{ sku: B, cant: 1 }], [{ medioId: `nota:${n.codigo}`, monto: paga }, { medioId: "transferencia", monto: null }], paga);
    igual("Nota convertida: saldo que queda", (await repo.notaPorCodigo(n.codigo)).saldo, n.montoInicial - paga);
    // Ticket: la nota nunca muestra porcentaje (puede ser -41,6667) y los descuentos salen redondeados.
    const t = await repo.ticketPorCodigo(vn.codigo, LOCAL);
    const pn = t.pagos.find((x) => x.medioId.toLowerCase().startsWith("nota"));
    check("Ticket con nota: el pago con nota existe", !!pn);
    if (pn) {
      igual("Ticket con nota: se guarda el porcentaje con decimales", Math.round(pn.pct * 10_000) / 10_000, n.ajustePct);
      igual("Ticket con nota: sin porcentaje en la linea", lineasTicket(t).textoPct(pn.pct, pn.medioId), "");
    }
  });
  await paso("Formato de porcentajes", async () => {
    const tp = lineasTicket({ items: [], subtotal: 0, ajuste: 0, total: 0, pagos: [], promo: undefined } as never).textoPct;
    igual("Porcentaje -30", tp(-30), " (-30%)");
    igual("Porcentaje -33.3333 sin decimales feos", tp(-33.3333), " (-33,3%)");
    igual("Porcentaje de una nota", tp(-16.6667, "nota_credito"), "");
    igual("Un recargo no se muestra", tp(20), "");
  });
  await paso("Notas vigentes convertidas por el script de precios", async () => {
    if (!cambio || !/^\d{6}$/.test(cambio.sufijo)) { check("Notas convertidas: no hay cambio aplicado (se omite)", true); return; }
    const r = await pool.query<{ codigo: string; antes: number; ahora: number }>(
      `select n.codigo, r.ajuste_pct::float8 as antes, n.ajuste_pct::float8 as ahora from respaldo_notas_${cambio.sufijo} r join notas_credito n on n.id = r.id`);
    check("Notas convertidas: hay respaldo", r.rowCount !== null);
    for (const x of r.rows) {
      const esperado = Math.round(((1 + x.antes / 100) / cambio.factor - 1) * 1_000_000) / 10_000;
      check(`Nota ${x.codigo}: ${x.antes}% -> ${esperado}%`, Math.abs(x.ahora - esperado) < 0.00006, `en la base ${x.ahora}`);
    }
    const p = await pool.query<{ id: number; antes: number | null; ahora: number | null }>(
      `select r.id::int as id, r.precio as antes, p.precio as ahora from respaldo_promos_${cambio.sufijo} r join promos p on p.id = r.id`);
    for (const x of p.rows) check(`Promo ${x.id}: precio ${x.antes} -> ${x.ahora}`, x.ahora !== null && x.antes !== null && Math.abs(x.ahora - x.antes * cambio.factor) < 1000, "");
    const a = await pool.query("select 1 from auditoria where accion = 'cambio_estructura_precios'");
    check("Auditoria: queda la fila del cambio", (a.rowCount ?? 0) >= 1);
    const m = await pool.query<{ n: number }>(`select count(*)::int as n from productos p join respaldo_precios_${cambio.sufijo} r using (sku) where p.precio_lista < r.precio_lista`);
    igual("Ninguna lista bajo con el cambio", m.rows[0].n, 0);
  });

  // ---- 8c. Etiquetas: el TSPL entra en 50x30 mm (400x240 puntos), sin cortarse ni encimarse ----
  await paso("Etiquetas", async () => {
    const { default: JsBarcode } = await import("jsbarcode");
    const { PDFDocument } = await import("pdf-lib");
    const ANCHO: Record<string, number> = { "2": 12, "3": 16, "4": 24 }, ALTO: Record<string, number> = { "2": 20, "3": 24, "4": 32 };
    const W = empresa.etiquetaMm.ancho * 8, H = empresa.etiquetaMm.alto * 8;
    const casos = [
      { nombre: `ZZ corta`, precio: 10000 },
      { nombre: `ZZ Remera oversize lisa negra con estampa grande`, precio: 36900 },
      { nombre: `ZZ Campera de abrigo`, precio: 126900 },
      { nombre: `ZZ Campera parka impermeable con capucha desmontable y forro polar interior`, precio: 99900 },
      { nombre: `ZZSuperextralargapalabrasinespacios remera`, precio: 15000 },
    ];
    for (const c of casos) {
      const precios = preciosDe(c.precio, mediosBase);
      const t = etiquetaTspl({ sku: A, nombre: c.nombre, precios }, 2).split("\r\n");
      const rotulo = `Etiqueta ${c.precio}`;
      check(`${rotulo}: BITMAP en blanco inicial intacto`, t.some((l) => l.startsWith(`BITMAP 0,0,${W / 8},${H},0,`)));
      const txt = t.filter((l) => l.startsWith("TEXT ")).map((l) => l.replace(/^TEXT \d+,\d+,"\d",0,1,1,"/, "").replace(/"$/, "")).join(" | ");
      check(`${rotulo}: dice Transferencia, Efectivo y las cuotas`, txt.includes("Transferencia") && txt.includes("Efectivo") && txt.includes("cuotas"), txt);
      const rects: { n: string; x: number; y: number; w: number; h: number }[] = [];
      for (const l of t) {
        const m = /^TEXT (\d+),(\d+),"(\d)",0,1,1,"(.*)"$/.exec(l);
        if (m) rects.push({ n: m[4], x: +m[1], y: +m[2], w: m[4].length * ANCHO[m[3]], h: ALTO[m[3]] });
        const b = /^BARCODE (\d+),(\d+),"128",(\d+),/.exec(l);
        if (b) { const o: { encodings?: { data: string }[] } = {}; JsBarcode(o, A, { format: "CODE128", displayValue: false }); rects.push({ n: "barras", x: +b[1], y: +b[2], w: (o.encodings ?? []).reduce((q, e) => q + e.data.length, 0) * 2, h: +b[3] }); }
      }
      const fuera = rects.filter((r) => r.x < 0 || r.y < 0 || r.x + r.w > W || r.y + r.h > H);
      check(`${rotulo}: nada se sale de ${W}x${H} puntos`, fuera.length === 0, fuera.map((r) => `${r.n} (${r.x + r.w},${r.y + r.h})`).join("; "));
      const encima: string[] = [];
      rects.forEach((a, i) => rects.slice(i + 1).forEach((b) => { if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) encima.push(`${a.n} / ${b.n}`); }));
      check(`${rotulo}: nada se encima`, encima.length === 0, encima.join("; "));
      const margenAbajo = H - Math.max(...rects.map((r) => r.y + r.h));
      check(`${rotulo}: queda margen abajo (${margenAbajo} puntos)`, margenAbajo >= 4, `${margenAbajo}`);
    }
    const pdf = await etiquetasPdf(casos.map((c) => ({ sku: A, nombre: c.nombre, precios: preciosDe(c.precio, mediosBase) })));
    igual("Etiquetas en PDF: una pagina por etiqueta", (await PDFDocument.load(pdf)).getPageCount(), casos.length);
    check("Texto de la vista previa", textoPrecioEtiqueta(preciosDe(36900, mediosBase)[0]).startsWith("Transferencia: $"), textoPrecioEtiqueta(preciosDe(36900, mediosBase)[0]));
  });

  // ---- 8b. Deposito vendiendo con stock de San Lorenzo + anular ventas (migracion 018) ----
  await paso("Origen del stock y anulaciones", async () => {
    const DEP = "deposito", SL = "sanlorenzo";
    const C = (await repo.cargar({ categoria: "Remera", nombre: `ZZ Origen ${sello}`, precio: 10000, cantidad: 10, reparto: { [SL]: 6 } })).sku;
    for (const t of await repo.listarPendientes(SL)) if (t.sku === C) await repo.recibirTraslado(t.id, SL);
    igual("Origen: stock inicial deposito / San Lorenzo", [await stockDe(C, DEP), await stockDe(C, SL)], [4, 6]);
    const pagoTr = [{ medioId: "transferencia", monto: null as number | null }];
    const origenDe = async (codigo: string) => (await pool.query<{ d: string | null; m: string }>(
      `select vi.stock_de as d, (select m.desde from movimientos m where m.venta_id = v.id limit 1) as m from ventas v join venta_items vi on vi.venta_id = v.id where v.codigo = $1 limit 1`, [codigo])).rows[0];

    // El deposito vende con ropa de San Lorenzo
    const vSL = await repo.registrarVenta(DEP, [{ sku: C, cant: 2, origen: SL }], pagoTr);
    igual("Origen: baja el stock de San Lorenzo, no el del deposito", [await stockDe(C, DEP), await stockDe(C, SL)], [4, 4]);
    igual("Origen: queda anotado de donde salio", await origenDe(vSL.codigo), { d: SL, m: SL });
    const vDep = await repo.registrarVenta(DEP, [{ sku: C, cant: 1 }], pagoTr);
    igual("Origen: sin indicar, sale del deposito", [await stockDe(C, DEP), await stockDe(C, SL), (await origenDe(vDep.codigo)).d], [3, 4, null]);
    const vMix = await repo.registrarVenta(DEP, [{ sku: C, cant: 1, origen: DEP }, { sku: C, cant: 1, origen: SL }], pagoTr);
    // Foto de la caja y los informes con la venta ya hecha (para ver que al anularla deje de contar).
    const antesMix = { caja: (await repo.ventasDeHoy(DEP)), inf: (await inf.resumen(await inf.validarParams({ desde: hoy, hasta: hoy, sucursal: DEP }))).total };
    igual("Origen: un mismo producto de los dos stocks", [await stockDe(C, DEP), await stockDe(C, SL)], [2, 3]);
    await debeFallar("Origen: otro local no puede usar stock ajeno", () => repo.registrarVenta(LOCAL, [{ sku: C, cant: 1, origen: SL }], pagoTr), /otra sucursal/);
    await debeFallar("Origen: no vende mas de lo que hay en ese stock", () => repo.registrarVenta(DEP, [{ sku: C, cant: 5, origen: DEP }], pagoTr), /solo hay/);
    await debeFallar("Origen: renglon repetido", () => repo.registrarVenta(DEP, [{ sku: C, cant: 1, origen: DEP }, { sku: C, cant: 1, origen: DEP }], pagoTr), /repetida/);

    // Devolucion: vuelve a San Lorenzo, que es de donde salio
    const dvSL = await repo.ventaParaDevolucion(vSL.codigo, DEP);
    await repo.emitirNota(DEP, vSL.codigo, [{ itemId: dvSL.items[0].id, cant: 1, falladas: 0 }], DEP);
    igual("Devolucion de venta con stock de San Lorenzo: vuelve a San Lorenzo", [await stockDe(C, DEP), await stockDe(C, SL)], [2, 4]);

    // Anular
    await debeFallar("Anular: motivo corto", () => repo.anularVenta(vMix.codigo, "no", { soloSucursal: null, admin: true }), /motivo/);
    await debeFallar("Anular: otro local no puede", () => repo.anularVenta(vDep.codigo, "ticket equivocado", { soloSucursal: LOCAL, admin: false }), /se hizo en/);
    await debeFallar("Anular: ticket inexistente", () => repo.anularVenta("V00000000", "ticket equivocado", { soloSucursal: null, admin: true }), /No existe/);
    await debeFallar("Anular: con devolucion no se puede", () => repo.anularVenta(vSL.codigo, "ticket equivocado", { soloSucursal: DEP, admin: false }), /devolución/);
    const a = await repo.anularVenta(vMix.codigo, "se cobro la prenda equivocada", { soloSucursal: DEP, admin: false });
    igual("Anular: unidades y total", [a.unidades, a.total], [2, vMix.total]);
    igual("Anular: el stock vuelve de donde salio", [await stockDe(C, DEP), await stockDe(C, SL)], [3, 5]);
    const despCaja = await repo.ventasDeHoy(DEP);
    igual("Anular: deja de contar en la caja del dia", [antesMix.caja.ventas - despCaja.ventas, Math.round(antesMix.caja.filas.reduce((t, f) => t + f.total, 0) - despCaja.filas.reduce((t, f) => t + f.total, 0))], [1, vMix.total]);
    const infDesp = (await inf.resumen(await inf.validarParams({ desde: hoy, hasta: hoy, sucursal: DEP }))).total;
    igual("Anular: deja de contar en los informes", [infDesp.ventas - antesMix.inf.ventas, infDesp.totalPagado - antesMix.inf.totalPagado], [-1, -vMix.total]);
    const res = await (await import("../lib/cierre")).resumenDia(DEP, hoy);
    igual("Anular: el resumen del cierre no la cuenta", res.ventas, despCaja.ventas);
    const lst = (await repo.ventasListado(DEP, hoy, hoy)).find((x) => x.codigo === vMix.codigo);
    igual("Anular: el listado la muestra como anulada", lst?.anulada, true);
    await debeFallar("Anular: dos veces no", () => repo.anularVenta(vMix.codigo, "ticket equivocado", { soloSucursal: null, admin: true }), /ya estaba anulada/);
    await debeFallar("Anular: una anulada no se devuelve", () => repo.ventaParaDevolucion(vMix.codigo, DEP), /anulada/);
    await debeFallar("Anular: ni se emite nota de una anulada", () => repo.emitirNota(DEP, vMix.codigo, [{ itemId: 1, cant: 1, falladas: 0 }], DEP), /anulada/);
    const reg = await pool.query<{ n: number }>("select count(*)::int as n from movimientos m join ventas v on v.id = m.venta_id where v.codigo = $1 and m.tipo = 'anulacion'", [vMix.codigo]);
    igual("Anular: queda el movimiento de anulacion por cada renglon", reg.rows[0].n, 2);
    // Una anulacion no se puede borrar ni cambiar
    let borro = false;
    try { await pool.query("delete from ventas_anuladas where venta_id = (select id from ventas where codigo = $1)", [vMix.codigo]); borro = true; } catch { /* esperado: la base lo impide */ }
    check("Anular: el registro de la anulacion no se puede borrar", !borro, "se pudo borrar");

    // Venta pagada con nota de credito: no se anula desde el local
    const vBase = await repo.registrarVenta(DEP, [{ sku: C, cant: 1 }], pagoTr);
    const nBase = await repo.emitirNota(DEP, vBase.codigo, [{ itemId: (await repo.ventaParaDevolucion(vBase.codigo, DEP)).items[0].id, cant: 1, falladas: 0 }], DEP);
    const vNota = await repo.registrarVenta(DEP, [{ sku: C, cant: 1 }], [{ medioId: `nota:${nBase.codigo}`, monto: Math.min(nBase.saldo, vBase.total) }, { medioId: "transferencia", monto: null }]);
    await debeFallar("Anular: pagada con nota de credito no se anula", () => repo.anularVenta(vNota.codigo, "ticket equivocado", { soloSucursal: DEP, admin: false }), /nota de crédito/);

    // Caja cerrada: no se anula. (Se cierra a mano y se deshace al final para poder repetir la prueba el mismo dia.)
    const vCierre = await repo.registrarVenta(DEP, [{ sku: C, cant: 1 }], pagoTr);
    await pool.query(`insert into cierres_caja (sucursal_id, dia, cerrado_por, ventas, unidades, esperado, contado, efectivo_esperado, efectivo_contado, diferencia)
      values ($1, $2::date, 'ZZ Staging', 0, 0, '{}', '{}', 0, 0, 0)`, [DEP, hoy]);
    try {
      await debeFallar("Anular: con la caja del dia cerrada no se puede", () => repo.anularVenta(vCierre.codigo, "ticket equivocado", { soloSucursal: DEP, admin: true }), /cerrada/);
    } finally {
      const c = await pool.connect();
      try { await c.query("begin"); await c.query("set local app.mantenimiento = 'on'"); await c.query("delete from cierres_caja where cerrado_por = 'ZZ Staging'"); await c.query("commit"); } finally { c.release(); }
    }
    const b = await repo.anularVenta(vCierre.codigo, "ticket equivocado", { soloSucursal: DEP, admin: true });
    igual("Anular: con la caja abierta, el admin si puede", b.codigo, vCierre.codigo);
  });

  // ---- 8c. Vender lo que el sistema no tiene (la prenda esta en el local) y prendas sin cargar ----
  await paso("Vender sin stock en el sistema", async () => {
    const ZEL = "zelarrayan";
    const pagoTr = [{ medioId: "transferencia", monto: null as number | null }];
    const D = (await repo.cargar({ categoria: "Remera", nombre: `ZZ Retrato ${sello}`, precio: 17500, cantidad: 3, reparto: { [ZEL]: 3 } })).sku;
    for (const t of await repo.listarPendientes(ZEL)) if (t.sku === D) await repo.recibirTraslado(t.id, ZEL);
    await debeFallar("Sin stock: sin respuesta, no vende", () => repo.registrarVenta(LOCAL, [{ sku: D, cant: 1 }], pagoTr), /no tiene stock/);
    // El sistema la tiene en Zelarrayan pero esta aca: se pasa y se vende
    const v1 = await repo.registrarVenta(LOCAL, [{ sku: D, cant: 1, faltante: { modo: "traer", desde: ZEL } }], pagoTr);
    igual("Sin stock (traer): vende al precio de lista", v1.total, pc(17500, "transferencia"));
    igual("Sin stock (traer): baja en Zelarrayan, queda 0 aca", [await stockDe(D, ZEL), await stockDe(D, LOCAL)], [2, 0]);
    await debeFallar("Sin stock (traer): no pasa mas de lo que hay alla", () => repo.registrarVenta(LOCAL, [{ sku: D, cant: 5, faltante: { modo: "traer", desde: ZEL } }], pagoTr), /no alcanza/);
    await debeFallar("Sin stock (traer): no desde el mismo local", () => repo.registrarVenta(LOCAL, [{ sku: D, cant: 1, faltante: { modo: "traer", desde: LOCAL } }], pagoTr), /inválidos/);
    // No estaba cargada en ningun lado: se suma y se vende
    const v2 = await repo.registrarVenta(LOCAL, [{ sku: D, cant: 2, faltante: { modo: "sin_cargar" } }], pagoTr);
    igual("Sin cargar: vende 2", v2.items[0].cant, 2);
    igual("Sin cargar: el stock queda en 0 (se sumo y se vendio)", await stockDe(D, LOCAL), 0);
    const movs = await pool.query<{ tipo: string; n: number }>(
      "select tipo::text as tipo, sum(cantidad)::int as n from movimientos where sku = $1 and motivo like 'Venta sin stock%' group by 1 order by 1", [D]);
    igual("Sin stock: queda registrado (traslado 1, ajuste 2)", movs.rows, [{ tipo: "ajuste", n: 2 }, { tipo: "traslado", n: 1 }]);
    const ctl = await (await import("../lib/cierre")).controlDiario(hoy, LOCAL);
    check("Sin stock: aparece en el informe de control", ctl.ajustesDeStock.some((a) => a.sku === D && (a.motivo ?? "").startsWith("Venta sin stock")), JSON.stringify(ctl.ajustesDeStock.slice(-3)));
    // Prenda que no existe en el sistema
    const precio = 12000 + Number(sello.slice(-3));
    const nueva = await repo.productoSinCargar({ nombre: `ZZ remera basquet ${sello}`, precio });
    igual("Prenda sin cargar: se crea sin stock y con su categoria", [nueva.tipo, Object.values(nueva.stock).reduce((a, b) => a + b, 0)], ["REM", 0]);
    const otra = await repo.productoSinCargar({ nombre: `ZZ remera basquet ${sello}`, precio });
    igual("Prenda sin cargar: la segunda vez usa la misma", otra.sku, nueva.sku);
    const v3 = await repo.registrarVenta(LOCAL, [{ sku: nueva.sku, cant: 1, faltante: { modo: "sin_cargar" } }], pagoTr);
    igual("Prenda sin cargar: se vende con su precio", v3.total, pc(precio, "transferencia"));
    await debeFallar("Prenda sin cargar: sin precio no", () => repo.productoSinCargar({ nombre: "ZZ algo", precio: 0 }), /precio/);
    // Buscar por precio
    check("Buscar por precio encuentra la prenda", (await repo.listar({ q: String(precio) })).some((x) => x.sku === nueva.sku), String(precio));
  });

  // ---- 9. Controles sobre TODA la base (datos reales incluidos) ----
  await paso("Devolucion en otro local", async () => {
    // Un cambio se puede hacer en cualquier local: la prenda vuelve al stock del local donde se devuelve.
    await repo.ajustarStock(A, LOCAL, 3, "prueba cambio en otro local");
    const v = await repo.registrarVenta(LOCAL, [{ sku: A, cant: 1 }], [{ medioId: "transferencia", monto: null }]);
    const dv = await repo.ventaParaDevolucion(v.codigo, null);
    const antesWhite = await stockDe(A, LOCAL), antesZel = await stockDe(A, "zelarrayan");
    const n = await repo.emitirNota("zelarrayan", v.codigo, [{ itemId: dv.items[0].id, cant: 1, falladas: 0 }], null);
    igual("Cambio en otro local: suma al local donde se hace", [await stockDe(A, "zelarrayan"), await stockDe(A, LOCAL)], [antesZel + 1, antesWhite]);
    igual("Cambio en otro local: nota vigente", n.estado, "vigente");
  });
  await paso("Promo solo con ciertos medios de pago", async () => {
    await repo.ajustarStock(A, LOCAL, 5, "prueba promo por medio de pago");
    await debeFallar("Promo por medio: medio inexistente", () => promosAdmin.crearPromo({ nombre: `ZZ medio malo ${sello}`, tipo: "porcentaje", pct: 10, medios: ["bitcoin"], desde: hoy, hasta: hoy }, { usuarioId: null, origen: "staging-probar" }), /Medio de pago inexistente/);
    const p = await promosAdmin.crearPromo({ nombre: `ZZ Solo tarjeta ${sello}`, tipo: "porcentaje", pct: 50, medios: ["tarjeta"], sucursales: [LOCAL], desde: hoy, hasta: hoy }, { usuarioId: null, origen: "staging-probar" });
    igual("Promo por medio: se guarda y se describe", [p.medios, /SOLO pagando con tarjeta/.test(p.descripcion)], [["tarjeta"], true]);
    const conEfvo = await repo.registrarVenta(LOCAL, [{ sku: A, cant: 1 }], [{ medioId: "efectivo", monto: null }]);
    igual("Promo por medio: pagando en efectivo NO aplica", conEfvo.promo, undefined);
    const conTarj = await repo.registrarVenta(LOCAL, [{ sku: A, cant: 1 }], [{ medioId: "tarjeta", monto: null }]);
    check("Promo por medio: pagando con tarjeta SI aplica", !!conTarj.promo && conTarj.promo.monto > 0, JSON.stringify(conTarj.promo));
    const mixta = await repo.registrarVenta(LOCAL, [{ sku: A, cant: 1 }], [{ medioId: "tarjeta", monto: 3000 }, { medioId: "efectivo", monto: null }]);
    igual("Promo por medio: pago mixto con otro medio NO aplica", mixta.promo, undefined);
    await promosAdmin.desactivarPromo(p.id);
  });
  await paso("Recibir con la cantidad que llego: menos, mas y justo", async () => {
    const DEP = "deposito";
    await repo.ajustarStock(A, DEP, 60, "prueba recibir con diferencia");
    await repo.mover(A, DEP, { [LOCAL]: 50 });
    const pend = async () => (await repo.listarPendientes(LOCAL)).find((t) => t.sku === A && t.cantidad === 50)!;
    const t0 = await pend();
    const antes = await stockDe(A, LOCAL);
    await debeFallar("Recibir: cantidad invalida", () => repo.recibirCantidad(t0.id, LOCAL, 0), /mayor a 0/);
    await debeFallar("Recibir: otro local no recibe", () => repo.recibirCantidad(t0.id, "zelarrayan", 5), /no a este local/);
    const r1 = await repo.recibirCantidad(t0.id, LOCAL, 30);
    igual("Recibir menos: entran 30 y faltan 20", [r1.recibidas, r1.faltan, r1.deMas, (await stockDe(A, LOCAL)) - antes], [30, 20, 0, 30]);
    const t1 = await pend();
    igual("Recibir menos: sigue pendiente y marcado como faltante", [t1.recibidas, t1.faltantePor !== null], [30, true]);
    const av = await repo.avisosDe(DEP);
    igual("Recibir menos: el deposito lo ve en el frente", av.diferencias.some((d) => d.id === t0.id && d.deMas === 0 && d.recibidas === 30), true);
    const r2 = await repo.recibirCantidad(t0.id, LOCAL, 20);
    igual("Recibir el resto: da justo y se cierra", [r2.faltan, r2.deMas, (await stockDe(A, LOCAL)) - antes], [0, 0, 50]);
    igual("Recibir el resto: ya no aparece en el frente", (await repo.avisosDe(DEP)).diferencias.some((d) => d.id === t0.id), false);
    // De mas
    await repo.mover(A, DEP, { [LOCAL]: 10 });
    const t3 = (await repo.listarPendientes(LOCAL)).find((t) => t.sku === A && t.cantidad === 10)!;
    const antes3 = await stockDe(A, LOCAL);
    const r3 = await repo.recibirCantidad(t3.id, LOCAL, 13);
    igual("Recibir de mas: entran las 13 y se anotan 3 de mas", [r3.recibidas, r3.deMas, (await stockDe(A, LOCAL)) - antes3], [10, 3, 13]);
    igual("Recibir de mas: el deposito lo ve hasta marcarlo visto", (await repo.avisosDe(DEP)).diferencias.some((d) => d.id === t3.id && d.deMas === 3), true);
    await repo.verDeMas(t3.id);
    igual("Recibir de mas: marcado visto, desaparece", (await repo.avisosDe(DEP)).diferencias.some((d) => d.id === t3.id), false);
    await debeFallar("Recibir: un envio cerrado no se recibe de nuevo", () => repo.recibirCantidad(t3.id, LOCAL, 1), /ya estaba cerrado/);
  });
  await paso("Gift cards: venta, caja, pago con varias, saldo a favor y anulacion", async () => {
    const gc = await import("../lib/giftcards");
    const cierre = await import("../lib/cierre");
    const hoy = await cierre.hoyAR();
    const antes = await cierre.resumenDia(LOCAL, hoy);
    const medio = (r: typeof antes, id: string) => r.medios.find((m) => m.id === id)?.monto ?? 0;
    await debeFallar("Gift: monto en cero", () => gc.vender(LOCAL, { monto: 0, medioId: "efectivo" }), /Escribí el monto/);
    await debeFallar("Gift: monto negativo", () => gc.vender(LOCAL, { monto: -5_000, medioId: "efectivo" }), /Escribí el monto/);
    await debeFallar("Gift: un cero de mas", () => gc.vender(LOCAL, { monto: 10_000_000, medioId: "efectivo" }), /máximo/);
    await debeFallar("Gift: sin medio valido", () => gc.vender(LOCAL, { monto: 50_000, medioId: "nota_credito" }), /con qué paga/);
    const g1 = await gc.vender(LOCAL, { monto: 50_000, medioId: "efectivo", comprador: "ZZ Prueba Gift", clave: `zz-gift-${Date.now()}` });
    const g2 = await gc.vender(LOCAL, { monto: 50_000, medioId: "transferencia", comprador: "ZZ Prueba Gift" });
    const clave = `zz-doble-${Date.now()}`;
    const d1 = await gc.vender(LOCAL, { monto: 100_000, medioId: "tarjeta", clave }), d2 = await gc.vender(LOCAL, { monto: 100_000, medioId: "tarjeta", clave });
    igual("Gift: doble clic no emite dos", d2.codigo, d1.codigo);
    igual("Gift: codigo G y saldo completo", [/^G[0-9A-F]{10}$/.test(g1.codigo), g1.saldo, g1.ajustePct < 0], [true, 50_000, true]);
    const despues = await cierre.resumenDia(LOCAL, hoy);
    igual("Gift: la plata entra a la caja del dia por medio", [medio(despues, "efectivo") - medio(antes, "efectivo"), medio(despues, "transferencia") - medio(antes, "transferencia"), medio(despues, "tarjeta") - medio(antes, "tarjeta")], [50_000, 50_000, 100_000]);
    igual("Gift: no cuenta como venta ni como nota emitida", [despues.ventas, despues.notasEmitidas], [antes.ventas, antes.notasEmitidas]);
    igual("Gift: se encuentra por nombre", (await gc.buscar("zz prueba gift")).length >= 2, true);
    igual("Gift: se encuentra por codigo en minuscula", (await gc.buscar(g1.codigo.toLowerCase()))[0].codigo, g1.codigo);

    // Compra pagada con dos gift cards: la de efectivo cubre mas lista que la plata que tiene.
    await repo.ajustarStock(A, LOCAL, 12, "prueba gift cards");
    const p = (await repo.productoPorSku(A))!;
    const { aplicarVales, calcularPagos } = await import("../lib/util");
    const medios = (await pool.query("select id, nombre, ajuste_pct::float8 as \"ajustePct\" from medios_pago")).rows;
    const cant = Math.min(12, Math.max(1, Math.ceil(62_600 / p.precio) + 1));
    const neto = p.precio * cant;
    const { usos, resto } = aplicarVales(neto, [g1, g2]);
    const vales = usos.filter((u) => u.monto > 0);
    const pagos = [...vales.map((u) => ({ medioId: `nota:${u.codigo}`, monto: u.monto as number | null })), { medioId: "transferencia", monto: null }];
    const calc = calcularPagos(neto, [...medios, ...vales.map((u) => ({ id: `nota:${u.codigo}`, nombre: u.codigo, ajustePct: u.ajustePct }))], pagos);
    igual("Gift: las cuentas cierran", calc.ok, true);
    if (!calc.ok) return;
    const antesVenta = await cierre.resumenDia(LOCAL, hoy);
    const v = await repo.registrarVenta(LOCAL, [{ sku: A, cant }], pagos, undefined, undefined, calc.total);
    const s1 = (await gc.porCodigo(g1.codigo)).saldo, s2 = (await gc.porCodigo(g2.codigo)).saldo;
    igual("Gift: se descuenta lo usado de cada una", [g1.saldo - s1, g2.saldo - s2], [usos[0].monto, usos[1].monto]);
    const despuesVenta = await cierre.resumenDia(LOCAL, hoy);
    igual("Gift: pagar con ella no es plata nueva en caja", medio(despuesVenta, "transferencia") - medio(antesVenta, "transferencia"), resto > 0 ? calc.total - vales.reduce((t, u) => t + u.monto, 0) : 0);
    const t = await repo.ticketPorCodigo(v.codigo);
    igual("Gift: el ticket dice Gift card", t.pagos.some((x) => x.nombre === `Gift card ${g1.codigo}`), true);
    await debeFallar("Gift: una usada no se anula", () => gc.anular(g1.codigo, "prueba de anulacion", { soloSucursal: LOCAL, admin: false }), /ya se usó/);
    await debeFallar("Gift: la venta pagada con gift card no se anula desde la caja", () => repo.anularVenta(v.codigo, "prueba de anulacion", { soloSucursal: LOCAL, admin: false }), /gift card/);
    await debeFallar("Gift: otro local no la anula", () => gc.anular(d1.codigo, "prueba de anulacion", { soloSucursal: "zelarrayan", admin: false }), /se vendió en/);
    const antesAnular = await cierre.resumenDia(LOCAL, hoy);
    await gc.anular(d1.codigo, "prueba de anulacion", { soloSucursal: LOCAL, admin: false });
    const despuesAnular = await cierre.resumenDia(LOCAL, hoy);
    igual("Gift: anulada sale de la caja y queda sin saldo", [medio(antesAnular, "tarjeta") - medio(despuesAnular, "tarjeta"), (await gc.porCodigo(d1.codigo)).saldo], [100_000, 0]);
    const libre = await gc.vender(LOCAL, { monto: 23_450, medioId: "efectivo", comprador: "ZZ Prueba Gift" });
    igual("Gift: cualquier monto", [libre.monto, libre.saldo], [23_450, 23_450]);
    await debeFallar("Gift: no se anula dos veces", () => gc.anular(d1.codigo, "prueba de anulacion", { soloSucursal: LOCAL, admin: false }), /ya estaba anulada/);
    const subir = await pool.query("update notas_credito set saldo = saldo + 1 where codigo = $1", [g1.codigo]).then(() => "se pudo", (e: Error) => e.message);
    igual("Gift: la base no deja subir el saldo", /solo puede bajar/.test(subir), true);
    const inf2 = await gc.informe({ desde: hoy, hasta: hoy, sucursal: LOCAL });
    igual("Gift: informe", [inf2.vendidas >= 2, inf2.lista.some((x) => x.codigo === d1.codigo && x.anulada !== null)], [true, true]);
  });
  await paso("Fiestas: lo comprado del 28/11 al 31/12 se cambia todo enero", async () => {
    const { enPlazoDeCambio } = await import("../lib/util");
    const { textoCambio } = await import("../lib/ticketRenglones");
    const f = (s: string) => new Date(`${s}-03:00`);
    igual("Fiestas: primer dia entra, hasta el ultimo minuto de enero", enPlazoDeCambio(f("2026-11-28T00:05:00"), 15, f("2027-01-31T23:50:00")), true);
    igual("Fiestas: el 1/2 ya no", enPlazoDeCambio(f("2026-12-24T18:00:00"), 15, f("2027-02-01T00:10:00")), false);
    igual("Fiestas: ultimo dia de compra (31/12 a la noche)", enPlazoDeCambio(f("2026-12-31T23:30:00"), 15, f("2027-01-31T20:00:00")), true);
    igual("Fiestas: el 27/11 sigue con 15 dias", enPlazoDeCambio(f("2026-11-27T23:50:00"), 15, f("2026-12-20T12:00:00")), false);
    igual("Fiestas: el 1/1 vuelve a los 15 dias", enPlazoDeCambio(f("2027-01-01T10:00:00"), 15, f("2027-01-20T12:00:00")), false);
    igual("Fiestas: ticket", textoCambio(f("2026-12-04T12:00:00").toISOString()), { titulo: "Cambios durante todo ENERO", hasta: "Hasta el 31/01/2027 presentando este ticket." });
    igual("Fiestas: ticket de regalo igual", textoCambio(f("2026-12-31T22:00:00").toISOString(), 30).hasta, "Hasta el 31/01/2027 presentando este ticket.");
    igual("Fiestas: ticket fuera de fecha como siempre", textoCambio(f("2027-01-05T12:00:00").toISOString()).titulo, "Cambios por 15 días");
  });
  await paso("Ticket de regalo: 30 dias de cambio", async () => {
    await repo.ajustarStock(A, LOCAL, 5, "prueba ticket de regalo");
    const v = await repo.registrarVenta(LOCAL, [{ sku: A, cant: 1 }], [{ medioId: "transferencia", monto: null }]);
    const sin = (await pool.query("select 1 from ventas_regalo r join ventas x on x.id = r.venta_id where x.codigo = $1", [v.codigo])).rowCount;
    igual("Regalo: una compra comun no esta marcada", sin, 0);
    const g1 = await repo.marcarRegalo(v.codigo, LOCAL, null);
    igual("Regalo: se marca y tiene 30 dias", [g1.dias, g1.nueva], [30, true]);
    const g2 = await repo.marcarRegalo(v.codigo, LOCAL, null);
    igual("Regalo: marcarla de nuevo no duplica", [g2.dias, g2.nueva], [30, false]);
    await debeFallar("Regalo: otro local no la marca", () => repo.marcarRegalo(v.codigo, "zelarrayan", null), /se hizo en/);
    await debeFallar("Regalo: ticket inexistente", () => repo.marcarRegalo("V999999X", LOCAL, null), /No existe|inválido/);
    const dv = await repo.ventaParaDevolucion(v.codigo, null);
    igual("Regalo: se puede devolver", dv.codigo, v.codigo);
    const n = await repo.emitirNota(LOCAL, v.codigo, [{ itemId: dv.items[0].id, cant: 1, falladas: 0 }], null);
    igual("Regalo: la nota se emite", n.estado, "vigente");
  });
  await paso("Compra de empleado: baja stock, cola y ficha", async () => {
    const http = await import("node:http");
    const ficha = await import("../lib/ficha");
    const CLAVE = "clave-de-prueba-ficha";
    // Ficha simulada: pide la llave, lista empleados y guarda consumos (reconoce la referencia repetida). `modo` simula caida o rechazo.
    const recibidos = new Map<string, Record<string, unknown>>();
    let modo: "ok" | "caido" | "rechaza" = "ok";
    const srv = http.createServer((req, res) => {
      let cuerpo = "";
      req.on("data", (d) => (cuerpo += d));
      req.on("end", () => {
        const sal = (st: number, o: unknown) => { res.writeHead(st, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
        if (req.headers["x-api-key"] !== CLAVE) return sal(401, { error: "No autorizado" });
        if (req.url === "/api/empleados-activos") return sal(200, [{ id: 16, nombre: "Micaela De Giorgio", sucursal: "Ingeniero White" }, { id: 19, nombre: "Juan Harrey", sucursal: "Depósito" }]);
        if (req.url === "/api/compras-empleado" && req.method === "POST") {
          if (modo === "caido") return sal(503, { error: "caido" });
          if (modo === "rechaza") return sal(400, { error: "Empleado inexistente o no está activo" });
          const b = JSON.parse(cuerpo) as Record<string, unknown>;
          const ya = recibidos.get(String(b.referencia));
          if (ya) return sal(200, ya);
          recibidos.set(String(b.referencia), b);
          return sal(201, b);
        }
        sal(404, {});
      });
    });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    const puerto = (srv.address() as { port: number }).port;
    const antesUrl = process.env.FICHA_URL, antesKey = process.env.FICHA_API_KEY;
    try {
      delete process.env.FICHA_URL; delete process.env.FICHA_API_KEY;
      igual("Ficha: sin configurar se nota", ficha.fichaConfigurada(), false);
      process.env.FICHA_URL = `http://127.0.0.1:${puerto}`; process.env.FICHA_API_KEY = "otra-clave";
      await debeFallar("Ficha: con llave mala no lista empleados", () => ficha.empleadosActivos(true), /rechaz/);
      process.env.FICHA_API_KEY = CLAVE;
      const emps = await ficha.empleadosActivos(true);
      igual("Ficha: lista empleados activos", emps.map((e) => e.id), [16, 19]);
      process.env.FICHA_URL = "http://ficha.example.com";
      igual("Ficha: http que no es local no se acepta", ficha.fichaConfigurada(), false);
      process.env.FICHA_URL = `http://127.0.0.1:${puerto}`;

      await repo.ajustarStock(A, LOCAL, 7, "prueba compra de empleado");
      const precio = (await repo.productoPorSku(A))!.precio;
      const unit = Math.round(precio * (1 + pct("efectivo") / 100));
      const montoEmp = Math.round(unit * 2 * 0.75); // Curva Plus: lista -25% y encima efectivo
      const antes = await stockDe(A, LOCAL);
      await debeFallar("Empleado: no alcanza el stock", () => repo.compraEmpleado(LOCAL, emps[0], [{ sku: A, cant: antes + 1 }], null, null), /solo hay/);
      const c = await repo.compraEmpleado(LOCAL, emps[0], [{ sku: A, cant: 2 }], null, null);
      igual("Empleado: baja el stock", await stockDe(A, LOCAL), antes - 2);
      igual("Empleado: monto = Curva Plus x efectivo x cantidad", [c.total, c.unidades], [montoEmp, 2]);
      const fila = (await pool.query("select estado, monto, empleado_id, detalle, referencia from consumos_empleado where codigo = $1", [c.codigo])).rows;
      igual("Empleado: queda pendiente en la cola", [fila.length, fila[0].estado, fila[0].empleado_id], [1, "pendiente", 16]);
      check("Empleado: el detalle dice el producto", /^Picking Stock - 2 x .*\(/.test(fila[0].detalle), fila[0].detalle);

      modo = "caido";
      const e1 = await ficha.enviarPendientes();
      igual("Ficha caida: no se pierde, sigue pendiente", [e1.enviados, (await pool.query("select estado, intentos from consumos_empleado where codigo = $1", [c.codigo])).rows[0]], [0, { estado: "pendiente", intentos: 1 }]);
      modo = "ok";
      const e2 = await ficha.enviarPendientes();
      const env = recibidos.get(fila[0].referencia);
      igual("Ficha: al volver, se envia", [e2.enviados, (await pool.query("select estado from consumos_empleado where codigo = $1", [c.codigo])).rows[0].estado], [1, "enviado"]);
      igual("Ficha: recibe empleado, monto y referencia", [env?.empleadoId, env?.monto, env?.referencia], [16, montoEmp, fila[0].referencia]);
      // Reenvio de lo mismo (por ejemplo si la respuesta se perdio): la ficha lo reconoce y no duplica.
      await pool.query("update consumos_empleado set estado = 'pendiente' where codigo = $1", [c.codigo]);
      await ficha.enviarPendientes();
      igual("Ficha: reenviar la misma referencia no duplica", [recibidos.size, (await pool.query("select estado from consumos_empleado where codigo = $1", [c.codigo])).rows[0].estado], [1, "enviado"]);
      // Rechazo (400): queda en error para que lo revise la oficina, no se reintenta solo.
      const c2 = await repo.compraEmpleado(LOCAL, emps[1], [{ sku: A, cant: 1 }], null, null);
      modo = "rechaza";
      await ficha.enviarPendientes();
      igual("Ficha rechaza: queda en error", (await pool.query("select estado from consumos_empleado where codigo = $1", [c2.codigo])).rows[0].estado, "error");
      igual("Ficha: cuenta lo pendiente y lo rechazado", (await ficha.contarPendientes()).error >= 1, true);
      await pool.query("update consumos_empleado set estado = 'enviado' where estado <> 'enviado' and codigo = $1", [c2.codigo]);
    } finally {
      srv.close();
      if (antesUrl === undefined) delete process.env.FICHA_URL; else process.env.FICHA_URL = antesUrl;
      if (antesKey === undefined) delete process.env.FICHA_API_KEY; else process.env.FICHA_API_KEY = antesKey;
    }
  });
  await paso("Cierre de caja: abre, cuenta, deja y caja fuerte", async () => {
    const ci = await import("../lib/cierre");
    const u = { id: 1, nombre: "ZZ Staging" };
    const base = { fondoInicial: 100000, retiros: 0, retirosMotivo: "", otrosContados: {}, observaciones: "" };
    await debeFallar("Cierre: falta lo que se deja para mañana", () => ci.cerrarCaja(LOCAL, "2020-01-05", { ...base, efectivoContado: 100000, fondoSiguiente: undefined as unknown as number }, u), /Falta/);
    await debeFallar("Cierre: no se deja mas de lo contado", () => ci.cerrarCaja(LOCAL, "2020-01-05", { ...base, efectivoContado: 100000, fondoSiguiente: 150000 }, u), /más de lo que contaste/);
    const c = await ci.cerrarCaja(LOCAL, "2020-01-05", { ...base, efectivoContado: 100000, fondoSiguiente: 80000 }, u);
    igual("Cierre: guarda lo que queda en la caja", [c.fondoSiguiente, c.efectivoContado - (c.fondoSiguiente ?? 0)], [80000, 20000]);
    igual("Cierre: sin ventas ese dia, debe haber = fondo", [c.efectivoEsperado, c.diferencia], [100000, 0]);
    const sig = await ci.resumenDia(LOCAL, "2020-01-06");
    igual("Cierre: el dia siguiente abre con lo que se dejo", sig.fondoSugerido, 80000);
    await pool.query("insert into retiros_efectivo (sucursal_id, creado_en, monto, origen, retirado_por, destino, registrado_por) values ($1, '2020-01-07 12:00-03', 30000, 'caja', 'ZZ Hugo', 'Depósito', 'ZZ Staging')", [LOCAL]);
    const cp = await ci.cerrarCaja(LOCAL, "2020-01-07", { ...base, efectivoContado: 70000, fondoSiguiente: 50000 }, u);
    igual("Cierre: el cierre parcial se descuenta solo del efectivo esperado", [cp.efectivoEsperado, cp.diferencia], [70000, 0]);
    const cl = await pool.connect();
    try { await cl.query("begin"); await cl.query("set local app.mantenimiento = 'on'"); await cl.query("delete from cierres_caja where cerrado_por = 'ZZ Staging' and dia in ('2020-01-05', '2020-01-07')"); await cl.query("delete from retiros_efectivo where registrado_por = 'ZZ Staging' and retirado_por = 'ZZ Hugo'"); await cl.query("commit"); } finally { cl.release(); }
  });
  await paso("Vendedores (comisiones): quien vendio y de que sucursal es", async () => {
    await pool.query("update vendedores set activo = false");
    await debeFallar("Vendedores: una sucursal inexistente no se carga", () => repo.vendedoresCargar("xx", ["ZZ Nadie"]), /Sucursal inexistente/);
    const r = await repo.vendedoresCargar("sanlorenzo", ["ZZ Candela", "ZZ  Candela", "ZZ Santiago"]);
    igual("Vendedores: carga sin duplicar (mismo nombre con espacios de mas = una persona)", [r.total, r.nuevos <= 2], [2, true]);
    igual("Vendedores: recargar los mismos no crea otros", (await repo.vendedoresCargar("sanlorenzo", ["ZZ Candela"])).nuevos, 0);
    await repo.vendedoresCargar("deposito", ["ZZ Kevin"]);
    const caja = await repo.vendedoresParaCaja("sanlorenzo");
    igual("Vendedores: los de la sucursal van primero", caja.vendedores.slice(0, 2).every((v) => v.sucursalId === "sanlorenzo") && caja.vendedores.some((v) => v.nombre === "ZZ Kevin"), true);
    const cand = caja.vendedores.find((v) => v.nombre === "ZZ Candela")!;
    const kev = caja.vendedores.find((v) => v.nombre === "ZZ Kevin")!;
    if ((await stockDe(A, LOCAL)) >= 4) {
      const sin = await repo.registrarVenta(LOCAL, [{ sku: A, cant: 1 }], [{ medioId: "transferencia", monto: null }]);
      igual("Vendedores: se puede vender sin vendedor (cliente que se atiende solo)", (await pool.query("select vendedor_id, vendedor_nombre from ventas where codigo = $1", [sin.codigo])).rows[0], { vendedor_id: null, vendedor_nombre: null });
      const v = await repo.registrarVenta(LOCAL, [{ sku: A, cant: 1 }], [{ medioId: "transferencia", monto: null }], undefined, undefined, undefined, [], null, kev.id);
      const f = (await pool.query("select sucursal_id, vendedor_id::int, vendedor_nombre, vendedor_sucursal_id from ventas where codigo = $1", [v.codigo])).rows[0];
      igual("Vendedores: vende en White alguien de Deposito y queda registrado", [f.sucursal_id, f.vendedor_id, f.vendedor_nombre, f.vendedor_sucursal_id], [LOCAL, kev.id, "ZZ Kevin", "deposito"]);
      await repo.vendedorActualizar(cand.id, { nombre: "ZZ Candela", sucursalId: "sanlorenzo", activo: false });
      await debeFallar("Vendedores: uno dado de baja no puede figurar", () => repo.registrarVenta(LOCAL, [{ sku: A, cant: 1 }], [{ medioId: "transferencia", monto: null }], undefined, undefined, undefined, [], null, cand.id), /ya no está activo/);
    }
    const imp = await repo.vendedoresImportar([
      { id: 990001, nombre: "ZZ Ficha Uno", sucursal: "Zelarrayán" }, { id: 990002, nombre: "ZZ Ficha Dos", sucursal: "Ingeniero White" },
      { id: 990003, nombre: "ZZ Ficha Tres", sucursal: "Depósito" }, { id: 990004, nombre: "ZZ Ficha Perdido", sucursal: "Mar del Plata" }]);
    igual("Ficha->vendedores: ubica las sucursales por nombre y avisa la que no conoce", [imp.nuevos + imp.actualizados, imp.sinSucursal.length], [3, 1]);
    const mov = await repo.vendedoresImportar([{ id: 990001, nombre: "ZZ Ficha Uno", sucursal: "San Lorenzo" }]);
    const uno = (await pool.query("select sucursal_id, count(*) over ()::int as n from vendedores where ficha_id = 990001")).rows;
    igual("Ficha->vendedores: si cambia de sucursal se mueve, no se duplica", [mov.actualizados, uno.length, uno[0]?.sucursal_id], [1, 1, "sanlorenzo"]);
    igual("Ficha->vendedores: White = Ingeniero White", (await pool.query("select sucursal_id from vendedores where ficha_id = 990002")).rows[0].sucursal_id, "white");
    await pool.query("update vendedores set activo = false where ficha_id = 990003");
    await repo.vendedoresImportar([{ id: 990003, nombre: "ZZ Ficha Tres", sucursal: "Depósito" }]);
    igual("Ficha->vendedores: no reactiva a quien la oficina dio de baja", (await pool.query("select activo from vendedores where ficha_id = 990003")).rows[0].activo, false);
    const com = await comisiones({});
    const sem = com.semanas[0];
    igual("Comisiones: la semana va de domingo a sabado y la actual es la primera", [new Date(`${sem.desde}T12:00:00Z`).getUTCDay(), new Date(`${sem.hasta}T12:00:00Z`).getUTCDay()], [0, 6]);
    const filas = com.semanas.flatMap((x) => x.grupos.flatMap((g) => g.vendedores));
    const filaKev = sem.grupos.flatMap((g) => g.vendedores).find((f) => f.nombre === "ZZ Kevin");
    igual("Comisiones: aparece quien vendio (ZZ Kevin) con su sucursal de origen", [filaKev?.sucursal, (filaKev?.ventas ?? 0) >= 1], ["deposito", true]);
    igual("Comisiones: el % es 1 o 1,5 y la comision = neto x % (redondeada)", filas.every((f) => (f.pct === 1 || f.pct === 1.5) && f.comision === Math.max(0, Math.round(f.neto * f.pct / 100))), true);
    igual("Comisiones: en cada sucursal y semana gana quien mas vendio (1,5%) y nadie mas", com.semanas.every((x) => x.grupos.every((g) => { const mx = Math.max(...g.vendedores.map((f) => f.neto)); return g.vendedores.every((f) => f.ganador === (f.neto > 0 && f.neto === mx) && f.pct === (f.ganador ? 1.5 : 1)); })), true);
    await debeFallar("Comisiones: rango de fechas invalido", () => comisiones({ desde: "2026-12-01", hasta: "2026-11-01" }), /posterior/);
    igual("Sin comision: Cesar, Guille y Guillermo Ramirez no son vendedores; otras personas si", ["César Gómez", "GUILLE", "Guillermo Ramírez"].map(repo.sinComision).concat(["Cesarina Paz", "Guillermina Paz", "Guillermo Pérez"].map(repo.sinComision)), [true, true, true, false, false, false]);
    const exc = await repo.vendedoresImportar([{ id: 990010, nombre: "César Prueba", sucursal: "Depósito" }]);
    igual("Ficha->vendedores: gerencia no se importa", [exc.excluidos.length, exc.nuevos, (await pool.query("select 1 from vendedores where ficha_id = 990010")).rowCount], [1, 0, 0]);
    await pool.query("update vendedores set activo = false"); // las demas pruebas cobran sin vendedor
  });
  await paso("Retiros de efectivo: cierre parcial y caja fuerte, con responsable", async () => {
    const yo = { id: (await pool.query("select id::int from usuarios order by id limit 1")).rows[0].id as number, nombre: "ZZ Staging" };
    const cierreMod = await import("../lib/cierre");
    const antes = (await repo.cajaFuerteResumen()).find((x) => x.sucursal === LOCAL)!;
    await debeFallar("Retiros: monto en cero no se anota", () => cierreMod.retirarEfectivo(LOCAL, "caja_fuerte", 0, "ZZ Hugo", "", "", yo), /monto/);
    await debeFallar("Retiros: sin responsable no se anota", () => cierreMod.retirarEfectivo(LOCAL, "caja_fuerte", 1000, " ", "", "", yo), /quién/);
    await debeFallar("Retiros: sucursal inexistente", () => cierreMod.retirarEfectivo("xx", "caja_fuerte", 1000, "ZZ Hugo", "", "", yo), /Sucursal inexistente/);
    await debeFallar("Retiros: origen invalido", () => cierreMod.retirarEfectivo(LOCAL, "bolsillo", 1000, "ZZ Hugo", "", "", yo), /de dónde/);
    await cierreMod.retirarEfectivo(LOCAL, "caja_fuerte", 7400000, "ZZ  Hugo", "Depósito", "ZZ prueba", yo);
    const desp = (await repo.cajaFuerteResumen()).find((x) => x.sucursal === LOCAL)!;
    igual("Caja fuerte: el retiro baja lo que tendria que haber", [desp.retirado - antes.retirado, antes.saldo - desp.saldo], [7400000, 7400000]);
    const mov = (await repo.retirosEfectivoLista(LOCAL, 1))[0];
    igual("Caja fuerte: queda quien se lo llevo, a donde y el monto", [mov.retiradoPor, mov.monto, mov.destino, mov.origen], ["ZZ Hugo", 7400000, "Depósito", "caja_fuerte"]);
    // Cierre parcial = GUARDAR EN CAJA FUERTE: se descuenta de la caja del dia y SUMA a lo que tendria que haber en la caja fuerte.
    const hoyAr = await cierreMod.hoyAR();
    const sin = await cierreMod.resumenDia(LOCAL, hoyAr);
    if (!sin.cierre) {
      const antesP = (await repo.cajaFuerteResumen()).find((x) => x.sucursal === LOCAL)!;
      await cierreMod.retirarEfectivo(LOCAL, "caja", 500000, "ZZ Esteban", "Depósito", "", yo);
      const con = await cierreMod.resumenDia(LOCAL, hoyAr);
      const despP = (await repo.cajaFuerteResumen()).find((x) => x.sucursal === LOCAL)!;
      igual("Guardar en caja fuerte: se descuenta de la caja del dia", [con.retirosParciales.total - sin.retirosParciales.total, con.retirosParciales.lista.at(-1)?.retiradoPor], [500000, "ZZ Esteban"]);
      igual("Guardar en caja fuerte: suma a la caja fuerte (el destino siempre es la caja fuerte) y no cuenta como salida", [despP.guardado - antesP.guardado, despP.saldo - antesP.saldo, despP.retirado - antesP.retirado, con.retirosParciales.lista.at(-1)?.destino], [500000, 500000, 0, "Caja fuerte"]);
    }
    let borro = true;
    try { await pool.query("delete from retiros_efectivo where id = $1", [mov.id]); } catch (e) { borro = !/no se editan ni se borran/.test((e as Error).message); }
    igual("Retiros: no se pueden borrar", borro, false);
    const saldoAntes = (await repo.cajaFuerteResumen()).find((x) => x.sucursal === LOCAL)!.saldo;
    await debeFallar("Conteo: monto negativo no se anota", () => cierreMod.contarCajaFuerte(LOCAL, -5, "", yo), /entero/);
    const cnt = await cierreMod.contarCajaFuerte(LOCAL, 1234567, "ZZ conteo", yo);
    igual("Conteo caja fuerte: el saldo pasa a lo contado", [cnt.diferencia, (await repo.cajaFuerteResumen()).find((x) => x.sucursal === LOCAL)!.saldo], [1234567 - saldoAntes, 1234567]);
    const cnt2 = await cierreMod.contarCajaFuerte(LOCAL, 1234567, "ZZ conteo", yo);
    igual("Conteo caja fuerte: si coincide no anota nada", [cnt2.id, cnt2.diferencia], [null, 0]);
    // Informes nuevos para el MCP (solo lectura): caja fuerte con guardados y salidas, anulaciones, descuentos y cortesias.
    {
      const pI = await inf.validarParams({ desde: hoyAr, hasta: hoyAr, sucursal: LOCAL });
      const cf = await inf.informe("caja_fuerte", pI) as Awaited<ReturnType<typeof inf.cajaFuerteInforme>>;
      const tiene = (tipo: string, quien: string) => cf.movimientos.some((x) => x.tipo.startsWith(tipo) && x.responsable === quien);
      igual("Informe caja_fuerte: muestra el guardado y la salida con responsable", [tiene("guardado en caja fuerte", "ZZ Esteban"), tiene("salida de caja fuerte", "ZZ Hugo")], [!sin.cierre, true]);
      igual("Informe caja_fuerte: el saldo coincide con la pantalla", cf.saldoPorSucursal.find((x) => x.sucursal === LOCAL)?.tendriaQueHaber, (await repo.cajaFuerteResumen()).find((x) => x.sucursal === LOCAL)!.saldo);
      igual("Informe caja_fuerte: muestra el conteo", cf.conteos.some((x) => x.contado === 1234567), true);
      const an = await inf.informe("anulaciones", await inf.validarParams({})) as { cantidad: number; ventas: unknown[] };
      check("Informe anulaciones: responde con lista", Array.isArray(an.ventas) && an.cantidad === an.ventas.length);
      const dc = await inf.informe("descuentos_cortesias", await inf.validarParams({})) as { descuentosEspeciales: { cantidad: number }; cortesias: { items: unknown[] } };
      check("Informe descuentos_cortesias: responde con descuentos especiales y cortesias", typeof dc.descuentosEspeciales.cantidad === "number" && Array.isArray(dc.cortesias.items));
    }
    const cl = await pool.connect();
    try { await cl.query("begin"); await cl.query("set local app.mantenimiento = 'on'"); await cl.query("delete from retiros_efectivo where retirado_por in ('ZZ Hugo', 'ZZ Esteban')"); await cl.query("delete from ajustes_caja_fuerte where motivo = 'ZZ conteo'"); await cl.query("commit"); } finally { cl.release(); }
  });
  await paso("Promo a mano por producto", async () => {
    const A = (await repo.cargar({ categoria: "Remera", nombre: `ZZ Mano A ${sello}`, precio: 10000, cantidad: 30, reparto: { [LOCAL]: 30 } })).sku;
    const llega = async (sku: string) => { for (const t of (await repo.listarPendientes(LOCAL)).filter((x) => x.sku === sku)) await repo.recibirTraslado(t.id, LOCAL); };
    const B = (await repo.cargar({ categoria: "Remera", nombre: `ZZ Mano B ${sello}`, precio: 6000, cantidad: 6, reparto: { [LOCAL]: 6 } })).sku;
    await llega(A); await llega(B);
    await debeFallar("Promo por producto: SKU inexistente", () => promosAdmin.crearPromo({ nombre: "ZZ mano", tipo: "porcentaje", pct: 30, skus: ["XXX9999999"], desde: hoy, hasta: hoy }, { usuarioId: null, origen: "staging-probar" }), /inexistente/);
    const p = await promosAdmin.crearPromo({ nombre: `ZZ Liquidacion ${sello}`, tipo: "porcentaje", pct: 30, skus: [A], manual: true, sucursales: [LOCAL], desde: hoy, hasta: hoy }, { usuarioId: null, origen: "staging-probar" });
    check("Promo a mano: queda manual y con el producto", p.manual && p.skus.length === 1 && p.productos?.length === 1, JSON.stringify([p.manual, p.skus, p.productos]));
    // Sin tocar nada no se aplica sola: A a 10.000 + B a 6.000.
    await vender("Venta con promo a mano disponible pero sin aplicar", [{ sku: A, cant: 1 }, { sku: B, cant: 1 }], [{ medioId: "transferencia", monto: null }], pc(16000, "transferencia"));
    // Aplicada solo a A: 30% = 7.000 + B 6.000 = 13.000.
    const v = await vender("Venta con promo a mano", [{ sku: A, cant: 1, promoManualId: p.id }, { sku: B, cant: 1 }], [{ medioId: "transferencia", monto: null }], pc(13000, "transferencia"));
    const it = (await pool.query("select sku, precio_lista, precio_original, promo_manual_id::int as pid from venta_items where venta_id = (select id from ventas where codigo = $1) order by sku", [v.codigo])).rows;
    igual("Promo a mano: el renglon queda rebajado y guarda el precio original", it.find((x) => x.sku === A) && [it.find((x) => x.sku === A).precio_lista, it.find((x) => x.sku === A).precio_original, it.find((x) => x.sku === A).pid], [7000, 10000, p.id]);
    igual("Promo a mano: la otra prenda no cambia", it.find((x) => x.sku === B).precio_lista, 6000);
    await debeFallar("Promo a mano: en un producto que no es de la promo no vale", () => repo.registrarVenta(LOCAL, [{ sku: B, cant: 1, promoManualId: p.id }], [{ medioId: "transferencia", monto: null }]), /ya no vale/);
    await debeFallar("Promo a mano: no se suma al descuento especial", () => repo.registrarVenta(LOCAL, [{ sku: A, cant: 1, promoManualId: p.id }], [{ medioId: "transferencia", monto: null }], undefined, { pct: 10, motivo: "ZZ prueba", autorizo: "ZZ" }), /especial/);
    await debeFallar("Promo a mano: una promo inventada no vale", () => repo.registrarVenta(LOCAL, [{ sku: A, cant: 1, promoManualId: 999999 }], [{ medioId: "transferencia", monto: null }]), /ya no vale/);
    const fila = (await promosAdmin.listarPromos()).find((x) => x.id === p.id);
    igual("Promo a mano: estadistica", [fila?.ventas, fila?.descontado], [1, 3000]);
    await promosAdmin.desactivarPromo(p.id);
    await debeFallar("Promo a mano desactivada: ya no se acepta", () => repo.registrarVenta(LOCAL, [{ sku: A, cant: 1, promoManualId: p.id }], [{ medioId: "transferencia", monto: null }]), /ya no vale/);
    // Precio fijo a mano: A a 9.000.
    const p2 = await promosAdmin.crearPromo({ nombre: `ZZ Fijo ${sello}`, tipo: "precio", precio: 9000, skus: [A], manual: true, descuento_efectivo: true, sucursales: [LOCAL], desde: hoy, hasta: hoy }, { usuarioId: null, origen: "staging-probar" });
    await vender("Venta con precio fijo a mano", [{ sku: A, cant: 2, promoManualId: p2.id }], [{ medioId: "efectivo", monto: null }], pc(18000, "efectivo"));
    await promosAdmin.desactivarPromo(p2.id);
    // 3x2 a mano: solo cuentan las prendas que el vendedor marca (como el talle no esta en el sistema). A a 10.000.
    const p3 = await promosAdmin.crearPromo({ nombre: `ZZ 3x2 mano ${sello}`, tipo: "nxm", n: 3, m: 2, skus: [A], manual: true, sucursales: [LOCAL], desde: hoy, hasta: hoy }, { usuarioId: null, origen: "staging-probar" });
    check("3x2 a mano: se crea manual y NxM", p3.manual && p3.tipo === "nxm", JSON.stringify([p3.manual, p3.tipo]));
    const mar = (cant: number) => [{ sku: A, cant, promoManualId: p3.id }];
    await vender("3x2 a mano: sin marcar no se aplica sola", [{ sku: A, cant: 3 }], [{ medioId: "transferencia", monto: null }], pc(30000, "transferencia"));
    await vender("3x2 a mano: dos marcadas no descuentan", mar(2), [{ medioId: "transferencia", monto: null }], pc(20000, "transferencia"));
    await vender("3x2 a mano: tres marcadas, una gratis", mar(3), [{ medioId: "transferencia", monto: null }], pc(20000, "transferencia"));
    await vender("3x2 a mano: cuatro marcadas, solo una gratis", mar(4), [{ medioId: "transferencia", monto: null }], pc(30000, "transferencia"));
    await vender("3x2 a mano: el efectivo corre encima", mar(3), [{ medioId: "efectivo", monto: null }], pc(20000, "efectivo"));
    const v3 = await vender("3x2 a mano: dos marcadas y otra prenda sin marcar no entra", [...mar(2), { sku: B, cant: 1 }], [{ medioId: "transferencia", monto: null }], pc(26000, "transferencia"));
    const f3 = (await pool.query("select v.descuento_promo, v.promo_nombre, i.precio_lista, i.precio_original from ventas v join venta_items i on i.venta_id = v.id where v.codigo = $1 and i.sku = $2", [v3.codigo, A])).rows[0];
    igual("3x2 a mano: sin descuento no deja nombre de promo ni toca el precio", [Number(f3.descuento_promo), f3.promo_nombre, f3.precio_lista, f3.precio_original], [0, null, 10000, null]);
    const v4 = await vender("3x2 a mano: guarda el nombre de la promo", mar(3), [{ medioId: "transferencia", monto: null }], pc(20000, "transferencia"));
    const f4 = (await pool.query("select descuento_promo, promo_nombre from ventas where codigo = $1", [v4.codigo])).rows[0];
    igual("3x2 a mano: descuento y nombre en el ticket", [Number(f4.descuento_promo), /a mano/i.test(f4.promo_nombre)], [10000, true]);
    await debeFallar("3x2 a mano: en un producto que no es de la promo no vale", () => repo.registrarVenta(LOCAL, [{ sku: B, cant: 3, promoManualId: p3.id }], [{ medioId: "transferencia", monto: null }]), /ya no vale/);
    const fila3 = (await promosAdmin.listarPromos()).find((x) => x.id === p3.id);
    igual("3x2 a mano: estadistica (ventas con descuento y plata descontada)", [fila3?.ventas, fila3?.descontado], [4, 40000]);
    await promosAdmin.desactivarPromo(p3.id);
    // A mano SIN productos: vale en cualquier prenda y el vendedor decide en cual (A a 10.000, B a 6.000).
    const p4 = await promosAdmin.crearPromo({ nombre: `ZZ Libre ${sello}`, tipo: "porcentaje", pct: 50, manual: true, sucursales: [LOCAL], desde: hoy, hasta: hoy }, { usuarioId: null, origen: "staging-probar" });
    check("A mano sin productos: se crea", p4.manual && p4.skus.length === 0, JSON.stringify([p4.manual, p4.skus]));
    await vender("A mano sin productos: sin tocar no se aplica sola", [{ sku: A, cant: 1 }, { sku: B, cant: 1 }], [{ medioId: "transferencia", monto: null }], pc(16000, "transferencia"));
    await vender("A mano sin productos: el vendedor la pone solo en B", [{ sku: A, cant: 1 }, { sku: B, cant: 1, promoManualId: p4.id }], [{ medioId: "transferencia", monto: null }], pc(13000, "transferencia"));
    await vender("A mano sin productos: tambien en A", [{ sku: A, cant: 1, promoManualId: p4.id }], [{ medioId: "transferencia", monto: null }], pc(5000, "transferencia"));
    await promosAdmin.desactivarPromo(p4.id);
    // NxM a mano sin productos: 3x2 entre las prendas marcadas de cualquier producto (A, A, B marcadas: B, la mas barata, gratis).
    const p5 = await promosAdmin.crearPromo({ nombre: `ZZ 3x2 libre ${sello}`, tipo: "nxm", n: 3, m: 2, manual: true, sucursales: [LOCAL], desde: hoy, hasta: hoy }, { usuarioId: null, origen: "staging-probar" });
    await vender("3x2 a mano sin productos: marcadas A, A y B, la mas barata gratis", [{ sku: A, cant: 2, promoManualId: p5.id }, { sku: B, cant: 1, promoManualId: p5.id }], [{ medioId: "transferencia", monto: null }], pc(20000, "transferencia"));
    await promosAdmin.desactivarPromo(p5.id);
  });

  await paso("MCP remoto: login OAuth (PKCE) y herramientas", async () => {
    const oa = await import("../lib/oauth");
    const { createHash, randomBytes } = await import("node:crypto");
    const { procesarMcp } = await import("../lib/mcp/servidor");
    const base = "https://stock.ejemplo";
    const fallaOA = async (prueba: string, fn: () => Promise<unknown>, texto: RegExp) => {
      try { await fn(); check(prueba, false, "no dio error y tenia que darlo"); }
      catch (e) { const m = (e as Error).message; check(prueba, e instanceof oa.ErrorOAuth && texto.test(m), m); }
    };
    const adm = (await pool.query("select id::int as id, nombre, email from usuarios where rol = 'admin' and activo order by id limit 1")).rows[0];
    const enc = (await pool.query("select id::int as id from usuarios where rol <> 'admin' and activo order by id limit 1")).rows[0];
    await fallaOA("OAuth: registro con direccion de vuelta ajena", () => oa.registrarCliente({ client_name: "ZZ malo", redirect_uris: ["https://evil.example/cb"] }), /no permitida/);
    const cli = await oa.registrarCliente({ client_name: "ZZ Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
    const verif = randomBytes(32).toString("base64url"), desafio = createHash("sha256").update(verif).digest("base64url");
    const q = (extra: Record<string, string> = {}) => new URLSearchParams({ response_type: "code", client_id: cli.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_challenge: desafio, code_challenge_method: "S256", state: "zz", resource: `${base}/mcp`, ...extra });
    const sinPkce = await oa.iniciarAutorizacion(new URLSearchParams({ response_type: "code", client_id: cli.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", state: "zz" }), base);
    check("OAuth: sin PKCE vuelve con error", sinPkce.tipo === "redirigir" && sinPkce.url.includes("error=invalid_request"), JSON.stringify(sinPkce));
    await fallaOA("OAuth: direccion de vuelta distinta a la registrada", () => oa.iniciarAutorizacion(q({ redirect_uri: "https://claude.ai/otra" }), base), /no coincide/);
    const ped = await oa.iniciarAutorizacion(q(), base);
    if (ped.tipo !== "pedido") throw new Error("se esperaba un pedido");
    if (enc) await fallaOA("OAuth: alguien que no es admin no puede autorizar", () => oa.aprobarPedido(ped.id, { id: enc.id, rol: "encargado" }), /administrador/);
    const vuelta = new URL(await oa.aprobarPedido(ped.id, { id: adm.id, rol: "admin" }));
    igual("OAuth: vuelve a Claude con codigo y el mismo state", [vuelta.origin + vuelta.pathname, vuelta.searchParams.get("state"), (vuelta.searchParams.get("code") ?? "").length > 30], ["https://claude.ai/api/mcp/auth_callback", "zz", true]);
    await fallaOA("OAuth: el pedido no se puede aprobar dos veces", () => oa.aprobarPedido(ped.id, { id: adm.id, rol: "admin" }), /venció o ya se usó/);
    const codigo = vuelta.searchParams.get("code")!;
    const canje = (v: string) => oa.canjearCodigo(new URLSearchParams({ grant_type: "authorization_code", code: codigo, code_verifier: v, client_id: cli.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback" }));
    const t = await canje(verif);
    check("OAuth: canje con PKCE correcto da tokens", t.access_token.startsWith("xmo_") && t.refresh_token.startsWith("xmr_") && t.expires_in === 3600, JSON.stringify({ ...t, access_token: "x", refresh_token: "x" }));
    await fallaOA("OAuth: el codigo es de un solo uso", () => canje(verif), /no vale/);
    const acc = await oa.verificarAcceso(`Bearer ${t.access_token}`);
    igual("OAuth: el token identifica a la persona y la aplicacion", [acc?.usuario.id, acc?.cliente], [adm.id, "ZZ Claude"]);
    const ctx = { usuario: acc!.usuario, cliente: acc!.cliente, ip: null };
    const lista = await procesarMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" }, ctx) as { result: { tools: { name: string }[] } };
    check("MCP: lista las 8 herramientas y ninguna mueve plata", lista.result.tools.length === 8 && !lista.result.tools.some((x) => /cierre|retir|venta|caja_fuerte/.test(x.name)), lista.result.tools.map((x) => x.name).join(","));
    const est = await procesarMcp({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "estado_del_dia", arguments: { sucursal: LOCAL } } }, ctx) as { result: { isError?: boolean; structuredContent: { control: unknown; cajaFuerte: unknown } } };
    check("MCP: estado_del_dia responde control y caja fuerte", !est.result.isError && !!est.result.structuredContent.control && !!est.result.structuredContent.cajaFuerte);
    const noti = await procesarMcp({ jsonrpc: "2.0", method: "notifications/initialized" }, ctx);
    igual("MCP: las notificaciones no se contestan", noti, null);
    const t2 = await oa.refrescarToken(new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: cli.client_id }));
    check("OAuth: el refresco rota los tokens", t2.refresh_token !== t.refresh_token && !!(await oa.verificarAcceso(`Bearer ${t2.access_token}`)));
    await fallaOA("OAuth: reusar un refresco viejo corta la conexion", () => oa.refrescarToken(new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: cli.client_id })), /cortó la conexión/);
    igual("OAuth: despues del corte, el token nuevo ya no sirve", await oa.verificarAcceso(`Bearer ${t2.access_token}`), null);
    const fila = (await oa.listarConexiones()).find((x) => x.cliente === "ZZ Claude");
    check("OAuth: la conexion aparece cortada en Oficina con el motivo", !!fila?.revocado && /reutilizado/.test(fila.motivo ?? ""), JSON.stringify(fila));
    await pool.query("delete from oauth_clientes where nombre like 'ZZ %'");
  });

  await paso("Cuentas de clientes mayoristas (venta a cuenta, pagos, comision al cobrar)", async () => {
    const cu = await import("../lib/cuentas");
    const cierreMod = await import("../lib/cierre");
    const DEPO = "deposito";
    const yo = { id: (await pool.query("select id::int as id from usuarios where rol = 'admin' and activo order by id limit 1")).rows[0].id as number, nombre: "ZZ Staging" };
    const vend = (await pool.query("insert into vendedores (nombre, sucursal_id) values ($1, 'deposito') returning id::int as id", [`ZZ Vendedor ${sello}`])).rows[0].id as number;
    const vend2 = (await pool.query("insert into vendedores (nombre, sucursal_id) values ($1, 'deposito') returning id::int as id", [`ZZ Vendedor2 ${sello}`])).rows[0].id as number;
    const P = (await repo.cargar({ categoria: "Remera", nombre: `ZZ Mayorista ${sello}`, precio: 10000, cantidad: 30, reparto: {} })).sku;
    const cp = { pct: 0, motivo: "", autorizo: "ZZ Staging", curvaPlus: true };
    const stockDep = async () => stockDe(P, DEPO);
    await debeFallar("Cliente: nombre corto", () => cu.crearCliente({ nombre: "A", vendedorId: vend }, yo), /nombre/);
    await debeFallar("Cliente: vendedor que no es del Deposito", () => cu.crearCliente({ nombre: "ZZ Cliente X", vendedorId: 999999 }, yo), /vendedor/);
    const cli = (await cu.crearCliente({ nombre: `ZZ Cliente ${sello}`, telefono: "2915550000", vendedorId: vend, limite: 15000 }, yo)).id;
    await debeFallar("Cliente: nombre repetido", () => cu.crearCliente({ nombre: `zz cliente ${sello}`, vendedorId: vend }, yo), /ya hay un cliente/i);
    const cobradoAntes = (await cierreMod.resumenDia(DEPO, await cierreMod.hoyAR())).totalCobrado;
    const efectivoAntes = (await cierreMod.resumenDia(DEPO, await cierreMod.hoyAR())).medios.find((m) => m.id === "efectivo")?.monto ?? 0;

    // Venta a cuenta con Curva Plus acordada en EFECTIVO: 2 x $10.000 = 20.000 lista -25% = 15.000 de lista -20% efectivo = 12.000
    await debeFallar("Venta a cuenta: solo en el Deposito", () => repo.registrarVenta(LOCAL, [{ sku: A, cant: 1 }], [{ medioId: "efectivo", monto: null }], undefined, undefined, undefined, [], null, null, { clienteId: cli, medio: "efectivo" }), /solo se hace en la caja del Dep/);
    await debeFallar("Venta a cuenta: el medio acordado es efectivo o transferencia", () => repo.registrarVenta(DEPO, [{ sku: P, cant: 1 }], [], undefined, cp, undefined, [], null, null, { clienteId: cli, medio: "tarjeta" }), /efectivo o en transferencia/);
    await debeFallar("Venta a cuenta: cliente inexistente", () => repo.registrarVenta(DEPO, [{ sku: P, cant: 1 }], [], undefined, cp, undefined, [], null, null, { clienteId: 999999, medio: "efectivo" }), /No existe ese cliente/);
    // Limite: 15.000 de lista; esta compra suma 15.000 -> justo en el limite, entra.
    const stk0 = await stockDep();
    const v1 = await repo.registrarVenta(DEPO, [{ sku: P, cant: 2 }], [], undefined, cp, undefined, [], null, null, { clienteId: cli, medio: "efectivo" });
    igual("Venta a cuenta: total en el medio acordado (efectivo)", v1.total, pc(15000, "efectivo"));
    igual("Venta a cuenta: baja el stock del Deposito", await stockDep(), stk0 - 2);
    const fila1 = (await pool.query("select medio_pago_id, cliente_mayorista_id::int as c, medio_acordado from ventas where codigo = $1", [v1.codigo])).rows[0];
    igual("Venta a cuenta: queda como A CUENTA con el cliente y el medio acordado", [fila1.medio_pago_id, fila1.c, fila1.medio_acordado], ["a_cuenta", cli, "efectivo"]);
    let est = await cu.estadoDeCuenta(cli);
    igual("Cuenta: la deuda queda en valor de lista", est.cliente.saldo, 15000);
    igual("Cuenta: equivalentes por medio (efectivo -20%)", [est.cliente.equivalentes.transferencia, est.cliente.equivalentes.efectivo], [15000, pc(15000, "efectivo")]);
    const rDia = await cierreMod.resumenDia(DEPO, await cierreMod.hoyAR());
    igual("Cierre: lo vendido a cuenta NO es plata cobrada", [rDia.totalCobrado - cobradoAntes, rDia.vendidoACuenta.monto >= pc(15000, "efectivo")], [0, true]);
    // Supera el limite: hace falta autorizacion
    await debeFallar("Limite de deuda: se pasa y no hay autorizacion", () => repo.registrarVenta(DEPO, [{ sku: P, cant: 1 }], [], undefined, cp, undefined, [], null, null, { clienteId: cli, medio: "transferencia" }), /se pasa del límite/);
    const v2 = await repo.registrarVenta(DEPO, [{ sku: P, cant: 1 }], [], undefined, cp, undefined, [], null, null, { clienteId: cli, medio: "transferencia", autorizo: "ZZ Santiago" });
    igual("Venta a cuenta: transferencia acordada = valor de lista", v2.total, 7500);
    const lim = await pool.query("select 1 from auditoria where accion = 'cuenta_limite_superado' and detalle->>'venta' = $1", [v2.codigo]);
    igual("Limite superado y autorizado: queda auditado", lim.rowCount, 1);
    est = await cu.estadoDeCuenta(cli);
    igual("Cuenta: saldo = suma de movimientos", [est.cliente.saldo, est.movimientos.length], [22500, 2]);
    // Devolucion normal bloqueada
    await debeFallar("Venta a cuenta: la devolucion normal no se habilita todavia", () => repo.emitirNota(DEPO, v1.codigo, [{ itemId: 0, cant: 1, falladas: 0 }], null), /fue a cuenta de un cliente mayorista/);

    // Pagos
    await debeFallar("Pago: medio invalido", () => cu.registrarPago(cli, "tarjeta", 1000, yo), /efectivo o en transferencia/);
    await debeFallar("Pago: monto invalido", () => cu.registrarPago(cli, "efectivo", 0, yo), /número entero/);
    await debeFallar("Pago: no puede pagar mas de lo que debe", () => cu.registrarPago(cli, "transferencia", 30000, yo), /pagando más de lo que debe/i);
    const p1 = await cu.registrarPago(cli, "efectivo", pc(15000, "efectivo"), yo);
    igual("Pago en efectivo: cubre su equivalente en lista", [p1.valorLista, p1.saldo], [15000, 7500]);
    igual("Comision: 0,5% de lo que entro, para el vendedor dueno", p1.comision, Math.round(pc(15000, "efectivo") * 0.005));
    const efectivoDespues = (await cierreMod.resumenDia(DEPO, await cierreMod.hoyAR())).medios.find((m) => m.id === "efectivo")?.monto ?? 0;
    igual("Cierre: el pago en efectivo del cliente entra a la caja del dia", efectivoDespues - efectivoAntes, pc(15000, "efectivo"));
    // Paga el resto con OTRO medio (acordo transferencia 7.500 y paga transferencia): saldo 0
    const p2 = await cu.registrarPago(cli, "transferencia", 7500, yo);
    igual("Pago por transferencia: saldo en cero", [p2.valorLista, p2.saldo], [7500, 0]);
    await debeFallar("Pago: con deuda en cero no se puede pagar", () => cu.registrarPago(cli, "efectivo", 100, yo), /no debe nada/);
    const com = await cu.comisionesMayoristas(null);
    const mio = com.porVendedor.find((x) => x.vendedorId === vend);
    igual("Comision del mes: cobrado y 0,5% del vendedor dueno", [mio?.cobrado, mio?.comision], [pc(15000, "efectivo") + 7500, Math.round(pc(15000, "efectivo") * 0.005) + Math.round(7500 * 0.005)]);
    // Las ventas a cuenta no comisionan por la via semanal de los locales
    const semanal = await (await import("../lib/comisiones")).comisiones({ desde: null, hasta: null, ganador: null });
    check("Comisiones de los locales: no incluyen ventas a cuenta", !JSON.stringify(semanal).includes(`ZZ Vendedor ${sello}`));

    // Anulacion de una venta a cuenta: se saca de la deuda (si el cliente no pago de mas)
    const v3 = await repo.registrarVenta(DEPO, [{ sku: P, cant: 1 }], [], undefined, cp, undefined, [], null, null, { clienteId: cli, medio: "transferencia" });
    igual("Cuenta: nueva venta suma deuda", (await cu.estadoDeCuenta(cli)).cliente.saldo, 7500);
    await repo.anularVenta(v3.codigo, "ZZ prueba de anulacion", { soloSucursal: null, admin: true });
    igual("Anular una venta a cuenta la saca de la deuda", (await cu.estadoDeCuenta(cli)).cliente.saldo, 0);

    // Ajuste (carga de saldo inicial) solo admin con motivo; sin saldo a favor
    await debeFallar("Ajuste: hace falta motivo", () => cu.ajustarCuenta(cli, 5000, "", yo), /motivo/);
    await debeFallar("Ajuste: no deja saldo a favor", () => cu.ajustarCuenta(cli, -5000, "ZZ prueba", yo), /saldo a favor/);
    const aj = await cu.ajustarCuenta(cli, 40000, "ZZ deuda inicial de prueba", yo);
    igual("Ajuste: carga la deuda inicial", aj.saldo, 40000);
    // Cambio de dueno
    await cu.editarCliente(cli, { vendedorId: vend2 });
    const pp = await cu.registrarPago(cli, "transferencia", 1000, yo);
    const mov = (await pool.query("select vendedor_id::int as v from cuenta_movimientos where id = $1", [pp.id])).rows[0];
    igual("Cambio de dueno: el pago nuevo comisiona al vendedor nuevo", mov.v, vend2);
    // Informe para Claude
    const ic = await inf.informe("cuentas_clientes", await inf.validarParams({})) as { clientes: { cliente: string; deudaLista: number }[] };
    igual("Informe cuentas_clientes: muestra al cliente con su deuda (40.000 de ajuste - 1.000 de pago en transferencia)", ic.clientes.find((x) => x.cliente === `ZZ Cliente ${sello}`)?.deudaLista, 39000);
    // Los movimientos no se pueden borrar
    let borro = true;
    try { await pool.query("delete from cuenta_movimientos where cliente_id = $1", [cli]); } catch (e) { borro = !/no se editan ni se borran/.test((e as Error).message); }
    igual("Movimientos de la cuenta: no se pueden borrar", borro, false);
  });

  await paso("Producto unico: volver a cargarlo suma al mismo codigo", async () => {
    const nombre = `ZZ Unico ${sello}`;
    const u1 = await repo.cargar({ categoria: "Chaleco", nombre, precio: 42800, cantidad: 3, reparto: {}, efectivoUnico: 30000 });
    const u2 = await repo.cargar({ categoria: "Chaleco", nombre: `  ${nombre.toLowerCase()} `, precio: 42800, cantidad: 2, reparto: {}, efectivoUnico: 30000 });
    igual("Producto unico: la misma prenda reutiliza el codigo y suma el stock", [u2.sku, await stockDe(u1.sku, "deposito")], [u1.sku, 5]);
    const u3 = await repo.cargar({ categoria: "Chaleco", nombre, precio: 42800, cantidad: 1, reparto: {}, efectivoUnico: 28000 });
    check("Producto unico: otro precio de efectivo = otro codigo", u3.sku !== u1.sku, u3.sku);
    const u4 = await repo.cargar({ categoria: "Chaleco", nombre, precio: 45000, cantidad: 1, reparto: {}, efectivoUnico: 30000 });
    check("Producto unico: otro precio de lista = otro codigo", u4.sku !== u1.sku && u4.sku !== u3.sku, u4.sku);
    const n1 = await repo.cargar({ categoria: "Chaleco", nombre, precio: 42800, cantidad: 1, reparto: {} });
    check("Prenda normal con el mismo nombre y lista no se mezcla con la unica", n1.sku !== u1.sku, n1.sku);
    const n2 = await repo.cargar({ categoria: "Chaleco", nombre, precio: 42800, cantidad: 2, reparto: {} });
    igual("Prenda normal: volver a cargarla suma al mismo codigo", [n2.sku, await stockDe(n1.sku, "deposito")], [n1.sku, 3]);
    const vp = await repo.vistaPrevia({ categoria: "Chaleco", nombre, precio: 42800, unico: true, efectivoUnico: 30000 });
    igual("Vista previa de producto unico: muestra el codigo que ya existe (no uno nuevo)", [vp.sku, vp.existe, vp.existente?.stockTotal], [u1.sku, true, 5]);
    const vp2 = await repo.vistaPrevia({ categoria: "Chaleco", nombre, precio: 42800, unico: true, efectivoUnico: 29000 });
    igual("Vista previa de producto unico con otro efectivo: es un codigo nuevo", vp2.existe, false);
    const vp3 = await repo.vistaPrevia({ categoria: "Chaleco", nombre, precio: 42800 });
    igual("Vista previa de prenda normal: encuentra la normal, no la unica", [vp3.sku, vp3.existe], [n2.sku, true]);
    const pu = await repo.productoPorSku(u1.sku);
    igual("Producto unico: conserva su efectivo a mano", pu?.preciosMedio?.efectivo, 30000);
  });

  // ---- Etiquetas impresas y Etiquetas por lote (migracion 034) ----
  await paso("Etiquetas por lote", async () => {
    const et = await import("../lib/etiquetas");
    const E = (await repo.cargar({ categoria: "Remera", nombre: `ZZ Etiquetas ${sello}`, precio: 13000, cantidad: 5, reparto: { [LOCAL]: 3 } })).sku;
    const enLote = async (sinEtiquetar: boolean) => (await et.paraEtiquetar({ sucursalId: "deposito", tipo: E.slice(0, 3), soloConStock: true, soloSinEtiquetar: sinEtiquetar })).filas.find((f) => f.sku === E);
    const f0 = await enLote(true);
    igual("Lote: prenda sin etiquetas aparece con su stock del Deposito", [f0?.stock, f0?.impresas], [2, 0]);
    check("Lote: trae los precios de la etiqueta", !!f0 && f0.precios.length > 0 && f0.precios[0].valor === 13000, JSON.stringify(f0?.precios));
    igual("Etiquetas: se anotan las de la Carga por sucursal", (await et.registrarEtiquetas("carga", [{ sku: E, sucursalId: "deposito", cantidad: 1 }, { sku: E, sucursalId: LOCAL, cantidad: 3 }])).etiquetas, 4);
    const f1 = await enLote(true);
    igual("Lote: cuenta solo las de esa sucursal (falta 1)", [f1?.stock, f1?.impresas], [2, 1]);
    igual("Etiquetas: el lote anota las suyas", (await et.registrarEtiquetas("lote", [{ sku: E, sucursalId: "deposito", cantidad: 1 }])).etiquetas, 1);
    check("Lote: ya etiquetada no aparece en 'solo sin etiquetar'", (await enLote(true)) === undefined);
    igual("Lote: con 'solo con stock' sigue apareciendo con sus impresas", (await enLote(false))?.impresas, 2);
    igual("Etiquetas: un codigo que no existe no se anota", (await et.registrarEtiquetas("lote", [{ sku: "ZZQ999999", sucursalId: "deposito", cantidad: 2 }])).etiquetas, 0);
    await debeFallar("Etiquetas: origen invalido", () => et.registrarEtiquetas("otro" as "lote", [{ sku: E, sucursalId: null, cantidad: 1 }]), /Origen/);
    await debeFallar("Etiquetas: sucursal inexistente", () => et.registrarEtiquetas("lote", [{ sku: E, sucursalId: "marte", cantidad: 1 }]), /Sucursal inexistente/);
    await debeFallar("Lote: sucursal inexistente", () => et.paraEtiquetar({ sucursalId: "marte", soloConStock: true, soloSinEtiquetar: true }), /sucursal/);
    let inmutable = false;
    try { await pool.query("update etiquetas_impresas set cantidad = 99 where sku = $1", [E]); } catch (e) { inmutable = /no se editan/.test((e as Error).message); }
    check("Etiquetas impresas: no se editan", inmutable);
    const n = (await pool.query<{ n: number }>("select coalesce(sum(cantidad), 0)::int as n from etiquetas_impresas where sku = $1", [E])).rows[0].n;
    igual("Etiquetas impresas: quedaron 5 anotadas", n, 5);
    // Nombre largo: la segunda linea termina en "..." y entra en la etiqueta.
    const largo = etiquetaTspl({ sku: E, nombre: "ZZ Campera parka impermeable con capucha desmontable y forro polar interior", precios: preciosDe(13000, mediosBase) }, 1)
      .split("\r\n").filter((l) => l.startsWith("TEXT ")).map((l) => /^TEXT \d+,\d+,"\d",0,1,1,"(.*)"$/.exec(l)?.[1] ?? "");
    check("Etiqueta con nombre largo: la 2da linea termina en '...'", largo[1]?.endsWith("...") && largo[1].length <= Math.floor((empresa.etiquetaMm.ancho * 8 - 32) / 12), largo.slice(0, 2).join(" | "));
  });

  await paso("Control de stock, aumento de precios y comision agregada", async () => {
    const control = await import("../lib/control");
    const precios = await import("../lib/precios");
    const vv = await import("../lib/ventaVendedor");
    const com = await import("../lib/comisiones");
    const et = await import("../lib/etiquetas");
    const DEPO = "deposito";
    const cat = `Zzprecio${String(sello).slice(-6)}`;
    const A1 = (await repo.cargar({ categoria: cat, nombre: "ZZ Subida", precio: 10000, cantidad: 6, reparto: {} })).sku;
    const A2 = (await repo.cargar({ categoria: cat, nombre: "ZZ Subida", precio: 12000, cantidad: 2, reparto: {} })).sku;
    const A3 = (await repo.cargar({ categoria: cat, nombre: "ZZ Unica", precio: 20000, cantidad: 1, reparto: {}, efectivoUnico: 14000 })).sku;
    const tipo = A1.slice(0, 3);
    const fila = async (sku: string) => (await control.listarControl(DEPO)).filas.find((f) => f.sku === sku)!;
    await pool.query("update conteos set cerrado_en = now(), cerrado_por = 'ZZ' where sucursal_id = $1 and cerrado_en is null", [DEPO]);

    // Control de stock
    await control.contar(DEPO, A1, { sumar: 1 });
    await control.contar(DEPO, A1, { sumar: 1 });
    igual("Control: pickear dos veces cuenta 2 contra 6", [(await fila(A1)).contado, (await fila(A1)).diferencia], [2, -4]);
    await control.contar(DEPO, A1, { fijar: 5 });
    const vendida = await repo.registrarVenta(DEPO, [{ sku: A1, cant: 1 }], [{ medioId: "transferencia", monto: null }]);
    const c = await control.corregir(DEPO, [A1]);
    igual("Control: corregir aplica la diferencia y no pisa la venta hecha despues de contar", [c.corregidas, c.faltan, await stockDe(A1, DEPO)], [1, 1, 4]);
    igual("Control: no se corrige dos veces", (await control.corregir(DEPO, [A1])).corregidas, 0);
    await control.contar(DEPO, A2, { fijar: 3 });
    await control.contar(DEPO, A2, { fijar: null });
    igual("Control: sacar del conteo no toca el stock", [(await fila(A2)).contado, await stockDe(A2, DEPO)], [null, 2]);
    await debeFallar("Control: codigo inexistente", () => control.contar(DEPO, "ZZZ999999", { sumar: 1 }), /No existe/);
    igual("Control: terminar", (await control.terminar(DEPO)).prendas, 1);
    await debeFallar("Control: no hay dos terminar", () => control.terminar(DEPO), /No hay un control/);
    // Renovacion semanal: un control abierto de un ciclo anterior se cierra solo y lo que no entro queda "atrasada".
    await control.contar(DEPO, A1, { fijar: 3 });
    await pool.query("update conteos set creado_en = now() - interval '9 days' where sucursal_id = $1 and cerrado_en is null", [DEPO]);
    const nuevo = await control.listarControl(DEPO);
    const f1 = nuevo.filas.find((f) => f.sku === A1)!, f2 = nuevo.filas.find((f) => f.sku === A2)!;
    igual("Control semanal: el de hace 9 dias se cierra solo y arranca limpio", [nuevo.abierto, f1.contado], [null, null]);
    igual("Control semanal: lo contado no queda atrasado, lo que no entro si", [f1.atrasada, f2.atrasada], [false, true]);
    await control.contar(DEPO, A2, { fijar: 2 });
    igual("Control semanal: dentro de la semana el control sigue abierto", [(await control.listarControl(DEPO)).abierto !== null, (await fila(A2)).contado], [true, 2]);
    await control.terminar(DEPO);

    // Aumento de precios (solo la categoria de prueba): el precio nuevo corre en cada sucursal cuando reetiquetan
    const util = await import("../lib/util");
    await pool.query("update precios_pendientes set cerrado_en = now(), motivo = 'forzado' where cerrado_en is null and sku in (select sku from productos where tipo = $1)", [tipo]);
    await debeFallar("Aumento: porcentaje invalido", () => precios.vistaAumento({ pct: 0, tipo, redondeo: 100 }), /porcentaje/);
    await debeFallar("Aumento: fecha invalida", () => precios.vistaAumento({ pct: 20, tipo, redondeo: 100, antesDe: "ayer" }), /Fecha/);
    igual("Aumento: 'cargada antes del' deja afuera lo posterior", (await precios.vistaAumento({ pct: 20, tipo, redondeo: 100, antesDe: "2020-01-01" })).prendas, 0);
    igual("Aumento: la vista previa cuenta las de la categoria", (await precios.vistaAumento({ pct: 20, tipo, redondeo: 100, antesDe: "2099-01-01" })).prendas, 3);
    await debeFallar("Aumento: si la lista cambio no se aplica", () => precios.aplicarAumento({ pct: 20, tipo, redondeo: 100 }, 99), /Cambió/);
    const stockAntes = await stockDe(A1, DEPO);
    const ap = await precios.aplicarAumento({ pct: 20, tipo, redondeo: 100 }, 3);
    const p1 = (await repo.productoPorSku(A1))!, p2 = (await repo.productoPorSku(A2))!, p3 = (await repo.productoPorSku(A3))!;
    igual("Aumento 20%: mismo nombre sin chocar y producto unico sube tambien el efectivo", [p1.precio, p2.precio, p3.precio, p3.preciosMedio?.efectivo], [12000, 14400, 24000, 16800]);
    igual("Aumento: el Deposito sigue con el precio viejo hasta reetiquetar", [util.precioEn(p1, DEPO).precio, util.precioEn(p3, DEPO).preciosMedio?.efectivo], [10000, 14000]);
    const vieja = await repo.registrarVenta(DEPO, [{ sku: A1, cant: 1 }], [{ medioId: "transferencia", monto: null }]);
    igual("Aumento: la caja cobra el precio viejo mientras no se active", vieja.total, pc(10000, "transferencia"));
    await debeFallar("Aumento: no se puede aplicar dos veces seguidas", () => precios.aplicarAumento({ pct: 20, tipo, redondeo: 100 }, 3), /Recién/);
    const faltanEtiq = (await fila(A1)).faltanEtiquetas;
    igual("Control: muestra el precio que cobra y cuantas etiquetas faltan", [(await fila(A1)).cobraViejo, faltanEtiq], [10000, stockAntes - 1]);
    await debeFallar("Activar: sin imprimir las etiquetas no se puede", () => control.activar(DEPO, [A1]), /Faltan imprimir/);
    await et.registrarEtiquetas("control", [{ sku: A1, sucursalId: DEPO, cantidad: faltanEtiq }]);
    igual("Activar: con las etiquetas impresas", (await control.activar(DEPO, [A1])).prendas, 1);
    const nueva = await repo.registrarVenta(DEPO, [{ sku: A1, cant: 1 }], [{ medioId: "transferencia", monto: null }]);
    igual("Activar: desde ahi la caja cobra el precio nuevo", nueva.total, pc(12000, "transferencia"));
    // Mandar mercaderia sin reetiquetar: el pendiente viaja con la prenda
    await pool.query("delete from precios_pendientes where sku = $1 and sucursal_id = $2", [A2, LOCAL]);
    await repo.mover(A2, DEPO, { [LOCAL]: 1 });
    igual("Traslado: la sucursal que recibe queda con el precio de la etiqueta que le llega", util.precioEn((await repo.productoPorSku(A2))!, LOCAL).precio, 12000);
    const misPend = (await pool.query<{ n: number }>("select count(*)::int as n from precios_pendientes where cerrado_en is null and sucursal_id = $1 and sku = any($2)", [DEPO, [A1, A2, A3]])).rows[0].n;
    igual("Avance: quedan pendientes en el Deposito las dos prendas sin activar", misPend, 2);
    check("Avance: la oficina ve cuanto falta por sucursal", ((await precios.pendientesPorSucursal()).find((a) => a.sucursal === DEPO)?.faltan ?? 0) >= misPend);
    igual("Forzar: la oficina activa lo que falta de una sucursal", (await precios.activarPrecios(LOCAL, null, true)).prendas >= 1, true);
    check("Etiquetas por lote: despues del aumento la prenda vuelve a faltar", (await et.paraEtiquetar({ sucursalId: DEPO, tipo, soloConStock: true, soloSinEtiquetar: true })).filas.some((f) => f.sku === A2));
    const des = await precios.deshacerAumento(ap.id);
    igual("Deshacer: vuelven los precios de antes y no queda nada pendiente", [des.prendas, (await repo.productoPorSku(A1))!.precio, (await repo.productoPorSku(A3))!.preciosMedio?.efectivo, Object.keys((await repo.productoPorSku(A2))!.viejos ?? {}).length], [3, 10000, 14000, 0]);
    igual("Deshacer: lo reetiquetado con precio nuevo queda marcado otra vez", (await fila(A1)).precioNuevo, true);
    await debeFallar("Deshacer: no dos veces", () => precios.deshacerAumento(ap.id), /ya se deshizo/);

    // Cambios por seleccion: sumar pesos, precio a mano, recarga con precio nuevo y edicion
    const sel = { skus: [A1] };
    await debeFallar("Seleccion: sin prendas", () => precios.vistaCambio({ skus: [] }, { modo: "monto", valor: 500, redondeo: 100 }), /Elegí/);
    await debeFallar("Seleccion: codigo inexistente", () => precios.vistaCambio({ skus: ["ZZZ999999"] }, { modo: "monto", valor: 500, redondeo: 100 }), /No existe/);
    await precios.aplicarCambio(sel, { modo: "monto", valor: 1000, redondeo: 100 }, 1, "deposito");
    igual("Sumar $1.000: precio nuevo, el local sigue con el viejo", [(await repo.productoPorSku(A1))!.precio, util.precioEn((await repo.productoPorSku(A1))!, DEPO).precio], [11000, 10000]);
    await precios.aplicarCambio(sel, { modo: "precio", valor: 13000, redondeo: 1 }, 1, "deposito");
    igual("Precio a mano: otro cambio encima conserva el precio de la etiqueta puesta", [(await repo.productoPorSku(A1))!.precio, util.precioEn((await repo.productoPorSku(A1))!, DEPO).precio], [13000, 10000]);
    await precios.aplicarCambio(sel, { modo: "precio", valor: 10000, redondeo: 1 }, 1, "deposito");
    igual("Volver al precio de la etiqueta: no queda nada pendiente", Object.keys((await repo.productoPorSku(A1))!.viejos ?? {}).length, 0);
    await debeFallar("Precio a mano: no puede quedar igual a otra del mismo nombre", () => precios.vistaCambio(sel, { modo: "precio", valor: 12000, redondeo: 1 }), /mismo precio/);
    await repo.editar(A1, { nombre: "ZZ Subida", precio: 15000 });
    igual("Editar una prenda: los locales reetiquetan", util.precioEn((await repo.productoPorSku(A1))!, DEPO).precio, 10000);
    await repo.editar(A1, { nombre: "ZZ Subida", precio: 10500, reetiquetar: false });
    igual("Editar como correccion de error: corre enseguida", [(await repo.productoPorSku(A1))!.precio, util.precioEn((await repo.productoPorSku(A1))!, DEPO).precio], [10500, 10500]);
    const urg = await fila(A1);
    igual("Correccion de error: igual avisa para reetiquetar, marcada urgente", [urg.pendiente, urg.urgente, urg.cobraViejo, urg.precioNuevo], [true, true, null, true]);
    check("Correccion de error: cuenta en el aviso de la sucursal", ((await precios.pendientesPorSucursal()).find((a) => a.sucursal === DEPO)?.urgentes ?? 0) >= 1);
    await et.registrarEtiquetas("control", [{ sku: A1, sucursalId: DEPO, cantidad: urg.faltanEtiquetas }]);
    await control.activar(DEPO, [A1]);
    igual("Correccion de error: con 'Ya las pegue' se cierra el aviso", (await fila(A1)).pendiente, false);
    await repo.editar(A1, { nombre: "ZZ Subida", precio: 10600, reetiquetar: false });
    await repo.editar(A1, { nombre: "ZZ Subida", precio: 11600 });
    const tras = await fila(A1);
    igual("Aumento sobre una correccion sin reetiquetar: sigue cobrando el corregido hasta reetiquetar", [util.precioEn((await repo.productoPorSku(A1))!, DEPO).precio, tras.urgente, tras.cobraViejo], [10600, false, 10600]);
    await repo.editar(A1, { nombre: "ZZ Subida", precio: 10500, reetiquetar: false });
    const antesRec = await stockDe(A1, DEPO);
    const rec = await repo.cargar({ categoria: cat, nombre: "ZZ Subida", precio: 16000, cantidad: 4, reparto: {}, actualizarSku: A1 });
    igual("Recarga con precio nuevo: mismo codigo, suma stock y actualiza el precio", [rec.sku, await stockDe(A1, DEPO), rec.precio, util.precioEn(rec, DEPO).precio], [A1, antesRec + 4, 16000, 10500]);
    await debeFallar("Recarga: el codigo a actualizar tiene que ser esa prenda", () => repo.cargar({ categoria: cat, nombre: "ZZ Otra", precio: 9000, cantidad: 1, reparto: {}, actualizarSku: A1 }), /no coincide/);
    check("Historial: guarda de donde vino cada cambio", (await precios.historialAumentos()).some((h) => h.origen === "carga") && (await precios.historialAumentos()).some((h) => h.origen === "buscar"));
    check("Buscar para precio: encuentra por nombre", (await precios.buscarParaPrecio("zz subida", tipo)).some((x) => x.sku === A1 && x.pendiente));

    // Comision agregada despues
    const vend = (await pool.query<{ id: number }>("insert into vendedores (nombre, sucursal_id) values ($1, $2) returning id::int as id", [`ZZ Papel ${sello}`, DEPO])).rows[0].id;
    const lista = await vv.ventasParaVendedor(DEPO, "", vendida.codigo);
    igual("Comision: la venta sin vendedor aparece por su codigo", lista.length, 1);
    await debeFallar("Comision: venta de otro local", () => vv.asignarVendedor([vendida.codigo], vend, LOCAL), /es de/);
    await vv.asignarVendedor([vendida.codigo], vend, DEPO);
    const r = await com.comisiones({});
    igual("Comision: suma en la semana del vendedor", r.porVendedor.find((x) => x.vendedorId === vend)?.neto, vendida.total);
    const a = await pool.query("select 1 from auditoria where accion = 'comision_agregada' and detalle->>'venta' = $1", [vendida.codigo]);
    igual("Comision: queda en la auditoria", a.rowCount, 1);
    const vend2 = (await pool.query<{ id: number }>("insert into vendedores (nombre, sucursal_id) values ($1, $2) returning id::int as id", [`ZZ Compartida ${sello}`, DEPO])).rows[0].id;
    const netos = async () => { const x = await com.comisiones({}); return [vend, vend2].map((id) => x.porVendedor.find((y) => y.vendedorId === id)?.neto ?? 0); };
    const mitad = Math.floor(vendida.total / 2);
    await vv.asignarVendedor([vendida.codigo], null, DEPO, vend2);
    igual("Compartida: mitad para cada uno y las dos suman el total", await netos(), [vendida.total - mitad, mitad]);
    igual("Compartida: se ve en la lista", (await vv.ventasParaVendedor(DEPO, "", vendida.codigo))[0].compartido, `ZZ Compartida ${sello}`);
    await debeFallar("Compartida: no se puede con la misma persona", () => vv.asignarVendedor([vendida.codigo], vend, DEPO, vend), /distintos/);
    await debeFallar("Compartida: no con quien ya la tiene", () => vv.asignarVendedor([vendida.codigo], null, DEPO, vend), /ya es de/);
    await vv.quitarCompartida(vendida.codigo, DEPO);
    igual("Compartida: al quitarla vuelve todo al primero", await netos(), [vendida.total, 0]);
    const paraVender = (await repo.cargar({ categoria: cat, nombre: "ZZ Compartida", precio: 9999, cantidad: 2, reparto: {} })).sku;
    const enCaja = await repo.registrarVenta(DEPO, [{ sku: paraVender, cant: 1 }], [{ medioId: "transferencia", monto: null }], `zz-comp-${sello}`, undefined, undefined, [], null, vend, null, vend2);
    const m2 = Math.floor(enCaja.total / 2);
    igual("Compartida al cobrar: mitad para cada uno", await netos(), [vendida.total + enCaja.total - m2, m2]);
    await debeFallar("Compartida al cobrar: el vendedor de la caja no se cambia", () => vv.asignarVendedor([enCaja.codigo], vend2, DEPO), /ya tiene vendedor/);
    await debeFallar("Compartida al cobrar: hacen falta dos distintos", () => repo.registrarVenta(DEPO, [{ sku: paraVender, cant: 1 }], [{ medioId: "transferencia", monto: null }], `zz-comp2-${sello}`, undefined, undefined, [], null, vend, null, vend), /distintos/);
    await pool.query("update vendedores set activo = false where id = $1", [vend2]);
    await pool.query("update vendedores set activo = false where id = $1", [vend]);
  });

  await paso("Checklist del Deposito", async () => {
    const { listaReparto } = await import("../lib/reparto");
    const DEPO = "deposito";
    const cat = `Zzrepar${String(sello).slice(-6)}`;
    const sku = (await repo.cargar({ categoria: cat, nombre: "ZZ Reparto", precio: 12345, cantidad: 10, reparto: {} })).sku;
    const fila = async () => (await listaReparto("hoy")).find((f) => f.sku === sku)!;
    const antes = await fila();
    igual("Reparto: lo cargado hoy aparece para separar", [antes.llego, antes.hay, antes.enviado], [10, 10, {}]);
    await repo.mover(sku, DEPO, { [LOCAL]: 4 });
    const despues = await fila();
    igual("Reparto: despues de guardar queda lo enviado", [despues.hay, despues.enviado], [6, { [LOCAL]: 4 }]);
    const t = (await repo.listarPendientes(LOCAL)).find((x) => x.sku === sku)!;
    await repo.devolverTraslado(t.id);
    igual("Reparto: un envio devuelto no cuenta como separado", [(await fila()).hay, (await fila()).enviado], [10, {}]);
    check("Reparto: la vista de todo el deposito la incluye", (await listaReparto("todo")).some((f) => f.sku === sku));
  });

  await paso("Entrada desde la ficha para separar", async () => {
    const sep = await import("../lib/separadores");
    const { puede, sucursalFija, permisosDe } = await import("../lib/seguridad/permisos");
    const { createHmac, randomBytes } = await import("node:crypto");
    const antes = process.env.PASE_SEPARAR_SECRET;
    const clave = randomBytes(32).toString("hex");
    process.env.PASE_SEPARAR_SECRET = clave;
    const ahora = () => Math.floor(Date.now() / 1000);
    const idFicha = 900000 + (Number(String(sello).slice(-5)) || 1);
    const pase = (extra: Record<string, unknown> = {}, k = clave) => {
      const d = Buffer.from(JSON.stringify({ destino: "separar", empleadoId: idFicha, nombre: "ZZ Separa", exp: ahora() + 60, nonce: randomBytes(16).toString("hex"), ...extra })).toString("base64url");
      return `${d}.${createHmac("sha256", k).update(d).digest("base64url")}`;
    };
    const motivo = async (p: string) => { const r = await sep.recibirPase(p, null); return "error" in r ? r.error : "entra"; };
    check("Pase: sin estar habilitado no entra", /habilitado/.test(await motivo(pase())));
    await sep.ponerSeparador({ fichaId: idFicha, nombre: `ZZ Separa ${sello}`, sucursal: "Zelarrayan", habilitado: true });
    const bueno = pase();
    const r = await sep.recibirPase(bueno, null);
    check("Pase: habilitado, entrega codigo de entrada", "entrada" in r);
    const entrada = "entrada" in r ? r.entrada : "";
    const uid = await sep.canjearEntrada(entrada);
    const u = (await pool.query<{ rol: string; hash: string }>("select rol, password_hash as hash from usuarios where id = $1", [uid])).rows[0];
    igual("Pase: entra con un usuario de solo separar y sin contrasena", [u?.rol, u?.hash], ["separador", "sin-clave"]);
    igual("Pase: el codigo de entrada sirve una sola vez", await sep.canjearEntrada(entrada), null);
    check("Pase: no se puede usar dos veces", /ya se usó/.test(await motivo(bueno)));
    check("Pase: firmado con otra clave no vale", /no es válido/.test(await motivo(pase({}, randomBytes(32).toString("hex")))));
    check("Pase: vencido no vale", /venció/.test(await motivo(pase({ exp: ahora() - 60 }))));
    check("Pase: con vencimiento lejano no vale", /venció/.test(await motivo(pase({ exp: ahora() + 3600 }))));
    check("Pase: para otra cosa no vale", /no es válido/.test(await motivo(pase({ destino: "caja" }))));
    check("Pase: datos cambiados despues de firmar no valen", /no es válido/.test(await motivo(`x${pase()}`)));
    process.env.PASE_SEPARAR_SECRET = "";
    check("Pase: sin la clave en el servidor no entra nadie", /Falta configurar/.test(await motivo(pase())));
    process.env.PASE_SEPARAR_SECRET = clave;
    await sep.ponerSeparador({ fichaId: idFicha, nombre: `ZZ Separa ${sello}`, sucursal: "Zelarrayan", habilitado: false });
    check("Pase: al destildarlo ya no entra", /habilitado/.test(await motivo(pase())));
    igual("Separador: lo UNICO que puede es separar", permisosDe("separador"), ["separar"]);
    igual("Separador: queda fijo en el Deposito; los locales no separan", [sucursalFija("separador", null), puede("encargado", "separar"), puede("vendedor", "separar"), puede("deposito", "separar")], ["deposito", false, false, true]);
    process.env.PASE_SEPARAR_SECRET = antes ?? "";
  });

  await paso("Feria: producto sin stock, 5 por $10.000 por tanda", async () => {
    const F = empresa.feria;
    // La prueba apaga las promos reales al empezar: la de la feria se prende para probarla (al final se vuelven a prender las reales).
    await pool.query("update promos set activa = true where nombre = 'Feria: 5 por $10.000'");
    const vf = (cant: number, medioId: string, extra: { sku: string; cant: number }[] = []) =>
      repo.registrarVenta(LOCAL, [{ sku: F.sku, cant }, ...extra], [{ medioId, monto: null }]);
    const hayFilas = async () => (await pool.query("select count(*)::int n from stock where sku = $1", [F.sku])).rows[0].n;
    const movs = async () => (await pool.query("select count(*)::int n from movimientos where sku = $1", [F.sku])).rows[0].n;
    igual("Feria: el producto y la promo existen (la promo solo en White y en efectivo)", [!!(await repo.productoPorSku(F.sku)), (await repo.promosVigentes(LOCAL)).some((p) => p.skus.includes(F.sku) && p.n === 5 && p.m === 4 && p.medios.join() === "efectivo"), (await repo.promosVigentes("zelarrayan")).some((p) => p.skus.includes(F.sku))], [true, true, false]);
    const unas = await vf(1, "efectivo"); ventas.push({ nombre: "Feria 1", v: unas });
    igual("Feria: 1 unidad = 2.500 en efectivo (sin descuento de efectivo)", [unas.total, unas.subtotal], [2500, 2500]);
    await debeFallar("Feria: no se paga con transferencia", () => vf(1, "transferencia"), /SOLO en efectivo/);
    await debeFallar("Feria: no se paga con tarjeta", () => vf(1, "tarjeta"), /SOLO en efectivo/);
    await debeFallar("Feria: no se paga con dos medios", () => repo.registrarVenta(LOCAL, [{ sku: F.sku, cant: 1 }], [{ medioId: "efectivo", monto: 1000 }, { medioId: "transferencia", monto: null }]), /SOLO en efectivo/);
    await debeFallar("Feria: solo se vende en White", () => repo.registrarVenta("zelarrayan", [{ sku: F.sku, cant: 1 }], [{ medioId: "efectivo", monto: null }]), /solo en White/);
    igual("Feria: 4 unidades = 10.000 (todavia no hay tanda)", (await vf(4, "efectivo")).total, 10000);
    const cinco = await vf(5, "efectivo");
    igual("Feria: 5 unidades = 10.000 (2.000 cada una)", [cinco.total, cinco.promo?.monto], [10000, 2500]);
    igual("Feria: 10 unidades = 20.000", (await vf(10, "efectivo")).total, 20000);
    const trece = await vf(13, "efectivo");
    igual("Feria: 13 unidades = 2 tandas + 3 sueltas = 27.500", trece.total, 27500);
    igual("Feria: sin cambio y sin stock (no crea stock ni movimientos)", [trece.items.every((i) => i.sinCambio), await hayFilas(), await movs()], [true, 0, 0]);
    // Mezclada con una prenda comun: la prenda baja su stock y paga su medio; la feria no toca nada.
    await repo.ajustarStock(A, LOCAL, 5, "prueba feria");
    const antes = await stockDe(A, LOCAL);
    const mezcla = await vf(5, "efectivo", [{ sku: A, cant: 1 }]);
    igual("Feria: mezclada con otra prenda", [await stockDe(A, LOCAL), mezcla.items.length, await hayFilas()], [antes - 1, 2, 0]);
    // Anular: la feria no vuelve a ningun stock.
    await repo.anularVenta(trece.codigo, "prueba de anulacion feria", { soloSucursal: LOCAL, admin: false });
    igual("Feria: anular no crea stock", [await hayFilas(), await movs()], [0, 0]);
    ventas.push({ nombre: "Feria mezcla", v: mezcla });
  });
  await paso("Pack Regalo", async () => {
    const P = empresa.packRegalo;
    // La prueba no depende del stock real de la copia: si el local no tiene de alguna prenda del pack, se le cargan.
    for (const [sku, minimo] of [[P.remera, 10], [P.boxer, 10], [P.docena, 6]] as [string, number][]) {
      if ((await stockDe(sku, LOCAL)) < minimo) await repo.ajustarStock(sku, LOCAL, minimo, "prueba Pack Regalo");
    }
    const hay = async () => Promise.all([P.remera, P.boxer, P.docena, P.porcion].map((k) => stockDe(k, LOCAL)));
    const efectivo = [{ medioId: "efectivo", monto: null }];
    const vp = (items: { sku: string; cant: number }[], pagos: { medioId: string; monto: number | null }[], packs: number, suc = LOCAL) =>
      repo.registrarVenta(suc, items, pagos, undefined, undefined, undefined, [], null, null, null, null, packs);
    const [r0, b0, d0, p0] = await hay();
    const v1 = await vp([], efectivo, 1);
    ventas.push({ nombre: "Pack solo", v: v1 });
    igual("Pack: total 20.000 en efectivo", [v1.total, v1.subtotal, v1.pagos.map((x) => [x.medioId, x.monto])], [20000, 25000, [["efectivo", 20000]]]);
    const abre = p0 >= 1 ? 0 : 1;
    igual("Pack: baja remera, boxer y abre la docena si no hay porciones", await hay(), [r0 - 1, b0 - 1, d0 - abre, p0 + abre * 4 - 1]);
    const [, , d1, p1] = await hay();
    await vp([], efectivo, p1);
    igual("Pack: usa las porciones sueltas sin abrir otra docena", (await hay()).slice(2), [d1, 0]);
    await vp([], efectivo, 2);
    igual("Pack: sin porciones abre una sola docena", (await hay()).slice(2), [d1 - 1, 2]);
    // Con otra prenda en la misma venta: lo demas conserva su descuento de efectivo.
    const antesMix = await stockDe(P.remera, LOCAL);
    const mix = await vp([{ sku: P.remera, cant: 1 }], efectivo, 1);
    const sola = await vp([{ sku: P.remera, cant: 1 }], efectivo, 0);
    igual("Pack + prenda suelta: 20.000 + la prenda como siempre", mix.total, 20000 + sola.total);
    igual("Pack + la misma remera suelta: bajan las dos", await stockDe(P.remera, LOCAL), antesMix - 3);
    await debeFallar("Pack: no se paga con tarjeta", () => vp([], [{ medioId: "tarjeta", monto: null }], 1), /SOLO en efectivo/);
    await debeFallar("Pack: no se paga con transferencia", () => vp([], [{ medioId: "transferencia", monto: null }], 1), /SOLO en efectivo/);
    await debeFallar("Pack: no se divide el pago", () => vp([], [{ medioId: "efectivo", monto: 10000 }, { medioId: "transferencia", monto: null }], 1), /SOLO en efectivo/);
    await debeFallar("Pack: no se vende en Deposito", () => vp([], efectivo, 1, "deposito"), /solo en los locales/);
    await debeFallar("Pack: los soquetes x3 no se venden sueltos", () => vp([{ sku: P.porcion, cant: 1 }], efectivo, 0), /solo para el/);
    await debeFallar("Pack: sin stock no deja", () => vp([], efectivo, 50), /alcanz/);
    // Cambio: solo la remera.
    const dev = await repo.ventaParaDevolucion(v1.codigo);
    igual("Pack: solo la remera tiene cambio", dev.items.map((i) => [i.sku, i.sinCambio]), [[P.remera, false], [P.boxer, true], [P.porcion, true]]);
    await debeFallar("Pack: el boxer no se cambia", () => repo.emitirNota(LOCAL, v1.codigo, [{ itemId: dev.items[1].id, cant: 1, falladas: 0 }]), /SIN CAMBIO/);
    const nota = await repo.emitirNota(LOCAL, v1.codigo, [{ itemId: dev.items[0].id, cant: 1, falladas: 0 }]);
    const lista = (await repo.productoPorSku(P.remera))!.precio;
    const cambioRemera = await vp([{ sku: P.remera, cant: 1 }], [{ medioId: `nota:${nota.codigo}`, monto: Math.round(lista * 0.8) }, { medioId: "efectivo", monto: null }], 0);
    igual("Pack: cambiar la remera por otra no cuesta nada", cambioRemera.total - Math.round(lista * 0.8), 0);
    // Anular devuelve las tres cosas (la docena queda abierta).
    const antes = await hay();
    const v2 = await vp([], efectivo, 1);
    const medio = await hay();
    await repo.anularVenta(v2.codigo, "prueba del pack", { soloSucursal: null, admin: true });
    const luego = await hay();
    igual("Pack: anular devuelve remera, boxer y porcion", [luego[0], luego[1], luego[3]], [antes[0], antes[1], medio[3] + 1]);
    const t = await repo.ticketPorCodigo(v1.codigo);
    igual("Pack: el ticket reimpreso cierra", [t.total, t.subtotal, t.items.length], [20000, 25000, 3]);
  });

  await paso("Controles de toda la base", async () => {
    const q = async (sql: string) => (await pool.query<{ n: number }>(sql)).rows[0].n;
    igual("Toda venta: pagos = total", await q(`select count(*)::int as n from ventas v
      where v.total <> (select coalesce(sum(monto), 0) from venta_pagos p where p.venta_id = v.id)`), 0);
    igual("Toda venta: lista = suma de prendas", await q(`select count(*)::int as n from ventas v
      where v.subtotal_lista <> (select coalesce(sum(precio_lista * cantidad), 0) from venta_items i where i.venta_id = v.id)`), 0);
    igual("Toda nota: saldo entre 0 y lo emitido", await q("select count(*)::int as n from notas_credito where saldo < 0 or saldo > monto_inicial"), 0);
    igual("Ningun stock negativo", await q("select count(*)::int as n from stock where cantidad < 0"), 0);
    igual("Traslados: recibido <= enviado", await q("select count(*)::int as n from traslados where cantidad_recibida > cantidad"), 0);
  });
} catch (e) {
  check("Pruebas", false, `ERROR: ${(e as Error).message}`);
} finally {
  if (promosReales.length) await pool.query("update promos set activa = true where id = any($1)", [promosReales]).catch(() => {});
}
await pool.end();

// ---- Resultado ----
const mal = filas.filter((f) => !f.ok);
const ancho = Math.max(...filas.map((f) => f.prueba.length));
console.log(`\nPruebas contra la copia de pruebas (${hoy}, local ${LOCAL}, prendas ZZ Prueba ... ${sello})\n`);
for (const f of filas) console.log(`${f.ok ? " OK " : " MAL"}  ${f.prueba.padEnd(ancho)}${f.ok ? "" : "  -> " + f.detalle}`);
console.log(`\n${filas.length - mal.length} OK, ${mal.length} MAL.`);
console.log("La copia quedo con datos ZZ de prueba: para dejarla igual a la real, npm run staging:refrescar\n");
process.exit(mal.length ? 1 : 0);
