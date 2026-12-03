import { cookies } from "next/headers";
import { recibirPase } from "@/lib/separadores";
import { ipDelPedido } from "@/lib/seguridad/sesion";
import { aviso, COOKIE_ENTRADA, ir } from "../pagina";

// Llega el formulario de la ficha (POST desde otro sitio, sin cookie): se verifica el pase y se pasa a /separar/listo.
export async function POST(req: Request) {
  if (Number(req.headers.get("content-length") ?? 0) > 4000) return aviso("El pase no es válido.", 400);
  const pase = await req.formData().then((f) => f.get("pase")).catch(() => null);
  if (typeof pase !== "string") return aviso("Entrá desde el botón de la ficha.", 400);
  try {
    const r = await recibirPase(pase, await ipDelPedido());
    if ("error" in r) return aviso(r.error);
    (await cookies()).set(COOKIE_ENTRADA, r.entrada, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/separar", maxAge: 60 });
    return ir("/separar/listo");
  } catch (e) {
    console.error("[separar]", e instanceof Error ? e.message : e);
    return aviso("No se pudo entrar. Probá de nuevo en un momento.", 500);
  }
}
