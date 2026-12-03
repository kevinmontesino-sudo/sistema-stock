import { createHmac, timingSafeEqual } from "node:crypto";

// Pase firmado que arma la FICHA para entrar a separar mercaderia: datos(base64url).firma(HMAC-SHA256 de los datos).
// Dura 60 segundos y sirve una sola vez (el uso unico se controla en la base). El secreto es compartido con la ficha.
export type Pase = { empleadoId: number; nombre: string; exp: number; nonce: string };

export const secretoPase = () => (process.env.PASE_SEPARAR_SECRET ?? "").trim();

export function leerPase(pase: string, secreto: string, ahora = Math.floor(Date.now() / 1000)): Pase | "invalido" | "vencido" {
  if (secreto.length < 32 || pase.length > 1000 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(pase)) return "invalido";
  const [datos, firma] = pase.split(".");
  const esperada = createHmac("sha256", secreto).update(datos).digest();
  const dada = Buffer.from(firma, "base64url");
  if (dada.length !== esperada.length || !timingSafeEqual(dada, esperada)) return "invalido";
  let x: Record<string, unknown>;
  try { x = JSON.parse(Buffer.from(datos, "base64url").toString("utf8")); } catch { return "invalido"; }
  const empleadoId = Number(x?.empleadoId), exp = Number(x?.exp), nonce = String(x?.nonce ?? "");
  if (x?.destino !== "separar" || !Number.isInteger(empleadoId) || empleadoId < 1 || !Number.isInteger(exp) || !/^[0-9a-f]{32}$/i.test(nonce)) return "invalido";
  // Margen por relojes distintos; un pase "para dentro de una hora" no vale.
  if (exp < ahora - 5 || exp > ahora + 180) return "vencido";
  return { empleadoId, nombre: String(x.nombre ?? "").slice(0, 80), exp, nonce: nonce.toLowerCase() };
}
