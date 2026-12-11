// Pack Regalo: codigo puro (sin base) que usan la caja y el servidor para calcular lo mismo.
import { empresa } from "./empresa.config";
import type { PagoCalculado } from "./util";

export const PACK = empresa.packRegalo;
export const PREFIJO_PACK = `${PACK.nombre}: `;
export const MOTIVO_DOCENA = `${PREFIJO_PACK}se abrió una docena de medias`;
export const esItemPack = (nombre: string) => nombre.startsWith(PREFIJO_PACK);
export const esDelPackSolo = (sku: string) => sku === PACK.porcion;
export const MAX_PACKS = 50;
// Lo que se paga sobre lo que vale de lista (20.000 / 25.000 = 0,8).
export const FACTOR_PACK = PACK.precio / PACK.lista;

// Como se reparten los $25.000 de lista entre los tres renglones. La remera va a su precio completo: si despues se cambia,
// la nota alcanza justo para llevarse otra. Devuelve null si los precios no cierran.
export function repartirPack(precioRemera: number, precioBoxer: number) {
  const boxer = Math.min(precioBoxer, PACK.lista - precioRemera);
  const medias = PACK.lista - precioRemera - boxer;
  return boxer > 0 && medias > 0 ? { remera: precioRemera, boxer, medias } : null;
}

// Docenas que hay que abrir para sacar `packs` porciones habiendo `porciones` sueltas.
export const docenasAAbrir = (packs: number, porciones: number) => Math.max(0, Math.ceil((packs - porciones) / PACK.porcionesPorDocena));
// Cuantos packs se pueden armar con lo que hay (lo que ya esta cargado aparte en la venta se descuenta antes de llamar).
export const packsPosibles = (h: { remera: number; boxer: number; porciones: number; docenas: number }) =>
  Math.max(0, Math.min(h.remera, h.boxer, Math.max(0, h.porciones) + Math.max(0, h.docenas) * PACK.porcionesPorDocena));

// Suma los packs (precio fijo, en efectivo) a los pagos de lo demas que lleva el cliente.
export function sumarPacks(pagos: PagoCalculado[], packs: number, pctEfectivo: number): PagoCalculado[] {
  if (!packs) return pagos;
  const base = pagos.find((p) => p.medioId === "efectivo") ?? { medioId: "efectivo", nombre: "Efectivo", pct: pctEfectivo, monto: 0, valorLista: 0 };
  return [{ ...base, monto: base.monto + packs * PACK.precio, valorLista: base.valorLista + packs * PACK.lista }];
}
