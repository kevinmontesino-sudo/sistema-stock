import { randomBytes } from "node:crypto";
import { pool, tx } from "./db";
import { DEPOSITO } from "./empresa.config";
import { leerPase, secretoPase } from "./pase";
import { ErrorNegocio } from "./repo";
import { auditar } from "./seguridad/auditoria";
import { usuarioEnCurso } from "./seguridad/contexto";
import { cerrarSesionesDe, huella } from "./seguridad/sesion";

// Quien puede entrar desde la ficha a separar mercaderia. Cada persona habilitada tiene su usuario con rol "separador" (sin contrasena:
// solo se entra con el pase de la ficha), asi cada envio queda a su nombre.
export type Separador = { fichaId: number; nombre: string; sucursal: string; habilitado: boolean };

export async function separadores() {
  const r = await pool.query<Separador>(
    `select s.ficha_id::int as "fichaId", s.nombre, s.sucursal, s.habilitado and u.activo as habilitado
     from separadores s join usuarios u on u.id = s.usuario_id order by s.nombre`);
  return r.rows;
}

export async function ponerSeparador(a: { fichaId: number; nombre: string; sucursal: string; habilitado: boolean }) {
  const nombre = a.nombre.trim().replace(/\s+/g, " ").slice(0, 80);
  if (!Number.isInteger(a.fichaId) || a.fichaId < 1 || nombre.length < 2) throw new ErrorNegocio("Datos del empleado inválidos.");
  const sucursal = a.sucursal.trim().slice(0, 60);
  const quien = usuarioEnCurso()?.nombre ?? "sistema";
  const usuarioId = await tx(async (c) => {
    await c.query("select pg_advisory_xact_lock(hashtext('separadores'))");
    let uid = (await c.query<{ uid: number }>("select usuario_id::int as uid from separadores where ficha_id = $1", [a.fichaId])).rows[0]?.uid;
    if (!uid) {
      if (!a.habilitado) return null;
      uid = (await c.query<{ id: number }>(
        `insert into usuarios (nombre, email, password_hash, rol, sucursal_id, debe_cambiar_clave) values ($1, $2, 'sin-clave', 'separador', $3, false)
         on conflict (email) do update set nombre = excluded.nombre returning id::int as id`, [nombre, `ficha-${a.fichaId}@separar.interno`, DEPOSITO])).rows[0].id;
    }
    await c.query(
      `insert into separadores (ficha_id, nombre, sucursal, usuario_id, habilitado, cambiado_por) values ($1, $2, $3, $4, $5, $6)
       on conflict (ficha_id) do update set nombre = excluded.nombre, sucursal = excluded.sucursal, habilitado = excluded.habilitado, cambiado_en = now(), cambiado_por = excluded.cambiado_por`,
      [a.fichaId, nombre, sucursal, uid, a.habilitado, quien]);
    if (a.habilitado) await c.query("update usuarios set activo = true, nombre = $2 where id = $1 and rol = 'separador'", [uid, nombre]);
    await auditar(a.habilitado ? "separador_habilitado" : "separador_quitado", { fichaId: a.fichaId, nombre }, { db: c });
    return uid;
  });
  if (usuarioId && !a.habilitado) await cerrarSesionesDe(usuarioId); // sale en el momento
  return { fichaId: a.fichaId, habilitado: a.habilitado };
}

// Paso 1: llega el pase de la ficha. Si vale y la persona esta habilitada, se entrega un codigo de entrada de un solo uso (1 minuto).
export async function recibirPase(pase: string, ip: string | null): Promise<{ entrada: string } | { error: string }> {
  const secreto = secretoPase();
  if (secreto.length < 32) return { error: "Falta configurar la entrada desde la ficha. Avisale a un administrador." };
  const p = leerPase(pase, secreto);
  if (p === "vencido") return { error: "El pase venció. Volvé a la ficha y tocá «Separar mercadería» otra vez." };
  if (p === "invalido") {
    await auditar("separar_pase_rechazado", { motivo: "invalido" }, { ip }).catch(() => {});
    return { error: "El pase no es válido. Entrá desde el botón de la ficha." };
  }
  await pool.query("delete from pases_usados where usado_en < now() - interval '1 day'");
  const nuevo = await pool.query("insert into pases_usados (nonce) values ($1) on conflict do nothing", [p.nonce]);
  if (!nuevo.rowCount) return { error: "Ese pase ya se usó. Volvé a la ficha y tocá el botón otra vez." };
  const s = (await pool.query<{ uid: number; ok: boolean }>(
    "select u.id::int as uid, s.habilitado and u.activo and u.rol = 'separador' as ok from separadores s join usuarios u on u.id = s.usuario_id where s.ficha_id = $1", [p.empleadoId])).rows[0];
  if (!s?.ok) {
    await auditar("separar_no_habilitado", { fichaId: p.empleadoId, nombre: p.nombre }, { ip }).catch(() => {});
    return { error: "Todavía no estás habilitado para separar mercadería. Pedíselo a un administrador." };
  }
  const entrada = randomBytes(32).toString("base64url");
  await pool.query("update pases_usados set usuario_id = $2, entrada_hash = $3, entrada_vence = now() + interval '1 minute' where nonce = $1", [p.nonce, s.uid, huella(entrada)]);
  return { entrada };
}

// Paso 2: se canjea el codigo de entrada (una sola vez) por el usuario que va a quedar con la sesion.
export async function canjearEntrada(entrada: string): Promise<number | null> {
  const r = await pool.query<{ uid: number }>(
    `update pases_usados p set entrada_hash = null from usuarios u
     where p.entrada_hash = $1 and p.entrada_vence > now() and u.id = p.usuario_id and u.activo and u.rol = 'separador' returning u.id::int as uid`, [huella(entrada)]);
  return r.rows[0]?.uid ?? null;
}
