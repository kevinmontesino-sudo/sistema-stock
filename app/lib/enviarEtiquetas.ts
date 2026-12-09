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

// Freno contra la impresion repetida: si la impresora tarda o se traba y se vuelve a tocar "Imprimir", cada toque se suma a la cola de
// la PC y despues salen todas juntas. Si en esta PC ya se mandaron esas mismas etiquetas hace poco, se pregunta antes.
const ULTIMOS_ENVIOS = "etiquetas-enviadas";
const REPETIDA_MINUTOS = 5;
export function confirmarSiRepite(filas: { sku: string; cantidad: number }[]) {
  const firma = filas.filter((f) => f.cantidad > 0).map((f) => `${f.sku}x${f.cantidad}`).sort().join(",");
  if (!firma) return true;
  const ahora = Date.now();
  let envios: Record<string, number> = {};
  try { envios = JSON.parse(localStorage.getItem(ULTIMOS_ENVIOS) ?? "{}"); } catch { envios = {}; }
  for (const k of Object.keys(envios)) if (ahora - envios[k] > REPETIDA_MINUTOS * 60_000) delete envios[k];
  if (envios[firma]) {
    const seg = Math.max(1, Math.round((ahora - envios[firma]) / 1000));
    const hace = seg < 90 ? `${seg} segundos` : `${Math.round(seg / 60)} minutos`;
    if (!window.confirm(`OJO: estas mismas etiquetas ya se mandaron a imprimir hace ${hace}.\n\nSi no salieron, NO las mandes de nuevo: se acumulan y después salen todas juntas. Revisá la impresora (rollo, tapa, que esté encendida) y la cola de impresión.\n\n¿Mandarlas igual otra vez?`)) return false;
  }
  envios[firma] = ahora;
  try { localStorage.setItem(ULTIMOS_ENVIOS, JSON.stringify(envios)); } catch { /* sin lugar: se imprime igual */ }
  return true;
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
