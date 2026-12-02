import { imprimirEtiquetasServidor, registrarEtiquetasImpresas } from "@/app/actions";
import type { DatosEtiqueta } from "@/components/Etiqueta";
import { imprimirConAgente } from "./agenteImpresion";
import type { ModoEtiquetas } from "./hooks";
import { imprimirDirecto } from "./qz";
import { trabajosTspl } from "./tspl";

// Envio de etiquetas a la impresora, igual para Carga, Buscar y Etiquetas por lote. La "ventana del navegador" no pasa por
// aca: necesita dibujar las etiquetas en la pagina y la maneja cada pantalla.
export class FalloImpresion extends Error {
  comando: string;
  constructor(mensaje: string, comando = "") { super(mensaje); this.comando = comando; }
}

// Devuelve el nombre de la impresora (o "la impresora") cuando el pedido fue aceptado; si no, tira FalloImpresion.
export async function enviarEtiquetas(cola: DatosEtiqueta[], modo: Exclude<ModoEtiquetas, "ventana">): Promise<string> {
  if (cola.length === 0) return "la impresora";
  if (modo === "agente") {
    try { return await imprimirConAgente(cola); }
    catch (e) { throw new FalloImpresion(e instanceof Error ? e.message : "No se pudo imprimir."); }
  }
  if (modo === "servidor") {
    const r = await imprimirEtiquetasServidor(cola);
    if (!r.ok) throw new FalloImpresion(r.motivo);
    return "la impresora";
  }
  const trabajos = trabajosTspl(cola);
  try { return await imprimirDirecto(trabajos); }
  catch (e) { throw new FalloImpresion(e instanceof Error ? e.message : "No se pudo imprimir.", trabajos.join("\n---\n")); }
}

// Anota las etiquetas que ya salieron (tabla etiquetas_impresas). Nunca tira error: si no se pudo anotar, la impresion
// igual quedo hecha; devuelve false para que la pantalla pueda avisar.
export async function anotarEtiquetas(origen: "carga" | "buscar" | "lote" | "control", filas: { sku: string; cantidad: number; sucursal?: string | null }[], sucursal?: string) {
  if (filas.length === 0) return true;
  try {
    const r = await registrarEtiquetasImpresas(origen, filas, sucursal);
    if (!r.ok) console.warn("[etiquetas] no se anotaron:", r.motivo);
    return r.ok;
  } catch (e) {
    console.warn("[etiquetas] no se anotaron:", e);
    return false;
  }
}
