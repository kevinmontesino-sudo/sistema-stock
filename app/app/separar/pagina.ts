// Pantalla minima para los avisos de la entrada desde la ficha (sin datos del sistema).
const escapar = (t: string) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
export const aviso = (mensaje: string, status = 403) =>
  new Response(
    `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Separar mercadería</title>` +
    `<body style="font:16px/1.5 system-ui,sans-serif;max-width:420px;margin:48px auto;padding:0 16px"><h1 style="font-size:20px">Separar mercadería</h1><p>${escapar(mensaje)}</p></body></html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
export const ir = (ruta: string) => new Response(null, { status: 303, headers: { Location: ruta, "Cache-Control": "no-store" } });
export const COOKIE_ENTRADA = "separar_entrada";
