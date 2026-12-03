import { cookies } from "next/headers";
import { pool } from "@/lib/db";
import { canjearEntrada } from "@/lib/separadores";
import { auditar } from "@/lib/seguridad/auditoria";
import { puede } from "@/lib/seguridad/permisos";
import { cerrarSesion, crearSesion, ipDelPedido, usuarioActual } from "@/lib/seguridad/sesion";
import { aviso, COOKIE_ENTRADA, ir } from "../pagina";

// Ya en el mismo sitio (el navegador manda su cookie): se abre la sesion de "solo separar" sin pisar una cuenta que este abierta.
export async function GET() {
  const jar = await cookies();
  const entrada = jar.get(COOKIE_ENTRADA)?.value;
  jar.set(COOKIE_ENTRADA, "", { path: "/separar", maxAge: 0 });
  if (!entrada) return aviso("El pase venció. Volvé a la ficha y tocá el botón otra vez.");
  const actual = await usuarioActual();
  // Si este navegador ya tiene una cuenta abierta, no se la cierra: Deposito o admin usan la suya; la caja de un local no se pisa.
  if (actual && actual.rol !== "separador") {
    if (puede(actual.rol, "separar")) return ir("/reparto");
    return aviso(`En este navegador está abierta la cuenta «${actual.nombre}». Usá tu celular (o salí de esa cuenta) para separar.`);
  }
  const uid = await canjearEntrada(entrada);
  if (!uid) return aviso("El pase venció. Volvé a la ficha y tocá el botón otra vez.");
  await cerrarSesion();
  await crearSesion(uid, "separador", "activa");
  await pool.query("update usuarios set ultimo_login = now() where id = $1", [uid]);
  await auditar("separar_entrada", {}, { usuarioId: uid, ip: await ipDelPedido() });
  return ir("/reparto");
}
