import { aplicarCambio, buscarParaPrecio, MAX_SELECCION, vistaCambio, type Regla } from "@/lib/precios";
import { ErrorNegocio } from "@/lib/repo";
import { auditar } from "@/lib/seguridad/auditoria";
import { ipDelPedido } from "@/lib/seguridad/sesion";
import { permitirPedido, verificarToken } from "@/lib/seguridad/token";

// API para CAMBIAR PRECIOS de prendas elegidas. Solo la abre una llave de alcance "precios" (Oficina > Accesos API).
// Igual que en la pantalla: cada sucursal sigue cobrando el precio de su etiqueta hasta que reetiqueta. No cambia "toda la ropa".
//   GET  /api/precios?q=remera miche            busca prendas (codigo, precio, stock)
//   POST /api/precios {"skus":["REM000001"],"modo":"porcentaje|monto|precio","valor":10,"redondeo":100}          -> SIMULA
//   POST ... el mismo pedido con "confirmar": true y "esperadas": <prendas de la simulacion>                      -> APLICA
const json = (cuerpo: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(cuerpo, null, 1), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra } });

async function llave(req: Request) {
  const t = await verificarToken(req.headers.get("authorization"));
  if (!t) return { error: json({ error: "Llave inválida, vencida o revocada." }, 401, { "WWW-Authenticate": "Bearer" }) };
  if (t.alcance !== "precios") return { error: json({ error: "Esta llave no puede cambiar precios. Creá una de alcance \"precios\" (Oficina > Accesos API)." }, 403) };
  if (!permitirPedido(t.id)) return { error: json({ error: "Demasiados pedidos: esperá un minuto." }, 429, { "Retry-After": "60" }) };
  return { t };
}
const fallo = (e: unknown) => {
  if (e instanceof ErrorNegocio) return json({ error: e.message }, 400);
  if (e instanceof SyntaxError) return json({ error: "El cuerpo tiene que ser JSON válido." }, 400);
  console.error("[api/precios]", e);
  return json({ error: "No se pudo completar el pedido." }, 500);
};

export async function GET(req: Request) {
  const { error } = await llave(req);
  if (error) return error;
  const q = new URL(req.url).searchParams;
  if (!q.get("q") && !q.get("categoria")) {
    return json({
      descripcion: "Cambiar precios de prendas elegidas. Cada local sigue cobrando el precio de su etiqueta hasta que reetiqueta.",
      buscar: "GET /api/precios?q=<texto>&categoria=<codigo>",
      cambiar: { metodo: "POST con JSON", campos: { skus: `lista de códigos (hasta ${MAX_SELECCION})`, modo: "porcentaje | monto (sumar pesos) | precio (poner ese precio)", valor: "número", redondeo: "1, 100 o 500", confirmar: "sin esto solo simula", esperadas: "al confirmar: la cantidad de prendas que mostró la simulación" } },
    });
  }
  try { return json({ prendas: await buscarParaPrecio((q.get("q") ?? "").slice(0, 80), (q.get("categoria") ?? "").slice(0, 8)) }); }
  catch (e) { return fallo(e); }
}

export async function POST(req: Request) {
  const { t, error } = await llave(req);
  if (error) return error;
  try {
    const texto = await req.text();
    if (texto.length > 20_000) return json({ error: "Pedido demasiado grande." }, 413);
    const d = JSON.parse(texto || "{}") as Record<string, unknown>;
    const skus = Array.isArray(d.skus) ? d.skus.filter((x): x is string => typeof x === "string") : [];
    if (!skus.length || skus.length > MAX_SELECCION) return json({ error: `Mandá "skus": de 1 a ${MAX_SELECCION} códigos.` }, 400);
    const regla: Regla = { modo: d.modo as Regla["modo"], valor: Number(d.valor), redondeo: d.redondeo === undefined ? 100 : Number(d.redondeo) };
    if (d.confirmar !== true) return json({ simulacion: true, ...(await vistaCambio({ skus }, regla)), aviso: "No se cambió nada. Para aplicar: confirmar=true y esperadas=<prendas>." });
    const r = await aplicarCambio({ skus }, regla, Number(d.esperadas), "api", `API: ${t!.nombre}`.slice(0, 80));
    await auditar("cambio_precios_api", { id: r.id, llave: t!.nombre, prendas: r.prendas }, { usuarioId: null, email: `llave:${t!.nombre}`, ip: await ipDelPedido() }).catch(() => {});
    return json({ ok: true, ...r, aviso: "Cada local sigue cobrando el precio viejo hasta que reetiquete." });
  } catch (e) {
    return fallo(e);
  }
}
