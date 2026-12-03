"use server";
import { randomInt } from "node:crypto";
import { pool } from "@/lib/db";
import { ErrorNegocio } from "@/lib/repo";
import { auditar } from "@/lib/seguridad/auditoria";
import { conUsuario } from "@/lib/seguridad/contexto";
import { hashClave } from "@/lib/seguridad/clave";
import { cerrarSesionesDe, ipDelPedido, usuarioActual } from "@/lib/seguridad/sesion";
import { puede, ROLES, type Rol } from "@/lib/seguridad/permisos";
import { empresa } from "@/lib/empresa.config";
import { panelCompleto, validarParams } from "@/lib/informes";
import { crearToken } from "@/lib/seguridad/token";
import { listarConexiones, revocarConexion } from "@/lib/oauth";
import { crearPromo, desactivarPromo, descuentosEspeciales, listarPromos, type PromoNueva } from "@/lib/promosAdmin";
import { listarTipos, retirosEmpresa } from "@/lib/repo";
import * as repo from "@/lib/repo";
import { comisiones } from "@/lib/comisiones";
import { retirarEfectivo, contarCajaFuerte } from "@/lib/cierre";

// Acciones del panel de administracion: SOLO administradores (se verifica en cada una, no en la pantalla).
type Resultado<T> = ({ ok: true } & T) | { ok: false; motivo: string };
const txt = (v: unknown) => (typeof v === "string" ? v : "");

async function admin<T extends object>(fn: (yo: NonNullable<Awaited<ReturnType<typeof usuarioActual>>>) => Promise<T>): Promise<Resultado<T>> {
  const yo = await usuarioActual().catch(() => undefined); // sin base: mensaje claro en vez de romper la pantalla
  if (yo === undefined) return { ok: false, motivo: "No hay conexión con el sistema. Revisá internet y probá de nuevo en unos segundos." };
  if (!yo) return { ok: false, motivo: "Tu sesión venció. Volvé a iniciar sesión." };
  if (!puede(yo.rol, "admin")) {
    await auditar("acceso_denegado", { permiso: "admin" }, { usuarioId: yo.id, email: yo.email }).catch(() => {});
    return { ok: false, motivo: "No tenés permiso para hacer esto." };
  }
  try {
    return { ok: true, ...(await conUsuario(yo, await ipDelPedido(), () => fn(yo))) }; // asi la auditoria sabe quien fue
  } catch (e) {
    if (e instanceof ErrorNegocio) return { ok: false, motivo: e.message };
    console.error("[admin]", e);
    return { ok: false, motivo: "No se pudo completar la operación." };
  }
}

// Contrasena temporal al azar (sin caracteres que se confundan). Se muestra una sola vez y obliga a cambiarla al entrar.
function claveTemporal() {
  const a = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const pick = (s: string) => s[randomInt(s.length)];
  const base = Array.from({ length: 12 }, () => pick(a));
  base.splice(randomInt(13), 0, pick("23456789"), pick("ABCDEFGHJKLMNPQRSTUVWXYZ"));
  return `${base.join("")}-${pick("!#$%&*+?")}`;
}

export type UsuarioFila = {
  id: number; nombre: string; email: string; rol: Rol; sucursalId: string | null; activo: boolean; totpActivo: boolean;
  ultimoLogin: string | null; debeCambiarClave: boolean;
};

export async function listarUsuarios() {
  return admin(async () => {
    const r = await pool.query<UsuarioFila>(
      `select id::int as id, nombre, email, rol, sucursal_id as "sucursalId", activo, totp_activo as "totpActivo",
         ultimo_login as "ultimoLogin", debe_cambiar_clave as "debeCambiarClave"
       from usuarios order by activo desc, rol, nombre`,
    );
    return { usuarios: r.rows.map((u) => ({ ...u, ultimoLogin: u.ultimoLogin ? new Date(u.ultimoLogin).toISOString() : null })) };
  });
}

function validarDatos(a: { nombre: string; email: string; rol: string; sucursalId: string }) {
  const nombre = a.nombre.trim();
  const email = a.email.trim().toLowerCase();
  if (nombre.length < 2 || nombre.length > 80) throw new ErrorNegocio("Escribí el nombre de la persona.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) throw new ErrorNegocio("El email no es válido.");
  if (!ROLES.includes(a.rol as Rol)) throw new ErrorNegocio("Elegí un rol válido.");
  const rol = a.rol as Rol;
  let sucursalId: string | null = a.sucursalId || null;
  if (rol === "vendedor" || rol === "encargado") {
    if (!sucursalId || !empresa.sucursales.some((s) => s.id === sucursalId && s.id !== "deposito")) throw new ErrorNegocio("Elegí el local en el que trabaja.");
  } else if (rol === "deposito") {
    // Deposito con local asignado: vende como Deposito pero descuenta el stock de ese local (ver origenesStock). Vacio = lo de siempre.
    if (sucursalId && !empresa.sucursales.some((s) => s.id === sucursalId && s.id !== "deposito")) throw new ErrorNegocio("Elegí un local válido para el stock.");
  } else sucursalId = null;
  return { nombre, email, rol, sucursalId };
}

export async function crearUsuario(a: { nombre: string; email: string; rol: string; sucursalId: string }) {
  return admin(async () => {
    const d = validarDatos({ nombre: txt(a.nombre), email: txt(a.email), rol: txt(a.rol), sucursalId: txt(a.sucursalId) });
    const existe = await pool.query("select 1 from usuarios where lower(email) = $1", [d.email]);
    if (existe.rows.length) throw new ErrorNegocio("Ya existe un usuario con ese email.");
    const clave = claveTemporal();
    const r = await pool.query<{ id: number }>(
      "insert into usuarios (nombre, email, password_hash, rol, sucursal_id, debe_cambiar_clave) values ($1, $2, $3, $4, $5, true) returning id::int as id",
      [d.nombre, d.email, await hashClave(clave), d.rol, d.sucursalId],
    );
    await auditar("usuario_creado", { id: r.rows[0].id, email: d.email, rol: d.rol, sucursal: d.sucursalId });
    return { clave, email: d.email };
  });
}

export async function actualizarUsuario(id: number, a: { nombre: string; rol: string; sucursalId: string; activo: boolean }) {
  return admin(async (yo) => {
    const antes = (await pool.query<{ nombre: string; email: string; rol: Rol; sucursal_id: string | null; activo: boolean }>("select nombre, email, rol, sucursal_id, activo from usuarios where id = $1", [id])).rows[0];
    if (!antes) throw new ErrorNegocio("No existe ese usuario.");
    const d = validarDatos({ nombre: txt(a.nombre), email: antes.email, rol: txt(a.rol), sucursalId: txt(a.sucursalId) });
    const activo = !!a.activo;
    if (id === yo.id && (d.rol !== "admin" || !activo)) throw new ErrorNegocio("No podés sacarte a vos mismo el rol de administrador ni desactivarte.");
    if (antes.rol === "admin" && (d.rol !== "admin" || !activo)) {
      const otros = await pool.query("select 1 from usuarios where rol = 'admin' and activo and id <> $1", [id]);
      if (!otros.rows.length) throw new ErrorNegocio("Tiene que quedar al menos un administrador activo.");
    }
    await pool.query("update usuarios set nombre = $2, rol = $3, sucursal_id = $4, activo = $5 where id = $1", [id, d.nombre, d.rol, d.sucursalId, activo]);
    if (!activo || d.rol !== antes.rol || d.sucursalId !== antes.sucursal_id) await cerrarSesionesDe(id); // se aplica en el momento
    await auditar("usuario_actualizado", { id, email: antes.email, antes: { nombre: antes.nombre, rol: antes.rol, sucursal: antes.sucursal_id, activo: antes.activo }, despues: { nombre: d.nombre, rol: d.rol, sucursal: d.sucursalId, activo } });
    return {};
  });
}

export async function restablecerClave(id: number) {
  return admin(async () => {
    const u = (await pool.query<{ email: string }>("select email from usuarios where id = $1", [id])).rows[0];
    if (!u) throw new ErrorNegocio("No existe ese usuario.");
    const clave = claveTemporal();
    await pool.query("update usuarios set password_hash = $2, debe_cambiar_clave = true where id = $1", [id, await hashClave(clave)]);
    await cerrarSesionesDe(id);
    await auditar("clave_restablecida", { id, email: u.email });
    return { clave, email: u.email };
  });
}

export async function restablecerDobleVerificacion(id: number) {
  return admin(async (yo) => {
    if (id === yo.id) throw new ErrorNegocio("Tu propia doble verificación la reinicia otro administrador.");
    const u = (await pool.query<{ email: string }>("select email from usuarios where id = $1", [id])).rows[0];
    if (!u) throw new ErrorNegocio("No existe ese usuario.");
    await pool.query("update usuarios set totp_secreto = null, totp_activo = false, totp_ultimo_paso = null where id = $1", [id]);
    await cerrarSesionesDe(id);
    await auditar("2fa_reiniciado", { id, email: u.email });
    return {};
  });
}

export type FilaAuditoria = { id: number; fecha: string; usuario: string | null; accion: string; detalle: Record<string, unknown>; ip: string | null };

export async function listarAuditoria(f: { accion?: string; q?: string; pagina?: number }) {
  return admin(async () => {
    const params: unknown[] = [];
    const cond: string[] = [];
    if (txt(f.accion)) { params.push(txt(f.accion)); cond.push(`accion = $${params.length}`); }
    if (txt(f.q).trim()) { params.push(`%${txt(f.q).trim().toLowerCase()}%`); cond.push(`(lower(usuario_email) like $${params.length} or lower(detalle::text) like $${params.length})`); }
    const pagina = Math.max(0, Math.floor(Number(f.pagina) || 0));
    params.push(100, pagina * 100);
    const r = await pool.query<{ id: number; fecha: Date; usuario: string | null; accion: string; detalle: Record<string, unknown>; ip: string | null }>(
      `select id::int as id, creado_en as fecha, usuario_email as usuario, accion, detalle, ip from auditoria
       ${cond.length ? "where " + cond.join(" and ") : ""} order by id desc limit $${params.length - 1} offset $${params.length}`,
      params,
    );
    const acciones = await pool.query<{ accion: string }>("select distinct accion from auditoria order by 1");
    return { filas: r.rows.map((x) => ({ ...x, fecha: new Date(x.fecha).toISOString() })) as FilaAuditoria[], acciones: acciones.rows.map((a) => a.accion) };
  });
}

// ---- Informes ----
export async function obtenerPanel(f: { desde?: string; hasta?: string; sucursal?: string; agrupar?: string; limite?: number }) {
  return admin(async () => {
    const parametros = await validarParams({ desde: txt(f.desde), hasta: txt(f.hasta), sucursal: txt(f.sucursal), agrupar: txt(f.agrupar), limite: f.limite });
    return { parametros, panel: await panelCompleto(parametros) };
  });
}

// ---- Llaves de acceso a la API de informes ----
export type TokenFila = { id: number; nombre: string; alcance: string; prefijo: string; creado: string; vence: string; ultimoUso: string | null; usos: number; estado: "activa" | "vencida" | "revocada" };

export async function listarTokens() {
  return admin(async () => {
    const r = await pool.query<{ id: number; nombre: string; alcance: string; prefijo: string; creado: Date; vence: Date; ultimo: Date | null; usos: number; revocado: Date | null }>(
      `select id::int as id, nombre, alcance, prefijo, creado_en as creado, vence_en as vence, ultimo_uso as ultimo, usos::int as usos, revocado_en as revocado
       from tokens_api order by id desc`,
    );
    const ahora = Date.now();
    return {
      tokens: r.rows.map((t): TokenFila => ({
        id: t.id, nombre: t.nombre, alcance: t.alcance, prefijo: t.prefijo, creado: new Date(t.creado).toISOString(), vence: new Date(t.vence).toISOString(),
        ultimoUso: t.ultimo ? new Date(t.ultimo).toISOString() : null, usos: t.usos,
        estado: t.revocado ? "revocada" : new Date(t.vence).getTime() < ahora ? "vencida" : "activa",
      })),
    };
  });
}

export async function crearTokenApi(a: { nombre: string; dias: number; alcance?: string }) {
  return admin(async (yo) => {
    const nombre = txt(a.nombre).trim();
    if (nombre.length < 3 || nombre.length > 60) throw new ErrorNegocio("Ponele un nombre a la llave (por ejemplo: Cesar - Claude).");
    const dias = [30, 90, 180, 3650].includes(Number(a.dias)) ? Number(a.dias) : 90;
    const alcance = a.alcance === "promos" ? "promos" : a.alcance === "stock" ? "stock" : a.alcance === "precios" ? "precios" : "informes";
    const t = await crearToken(nombre, dias, yo.id, alcance);
    await auditar("llave_api_creada", { id: t.id, nombre, dias, alcance });
    return { token: t.token, vence: t.vence, nombre };
  });
}

// Sube o baja el permiso de una llave sin cambiarla: quien ya la tiene configurada no tiene que tocar nada.
export async function cambiarAlcanceToken(id: number, alcance: string) {
  return admin(async () => {
    const nuevo = alcance === "promos" ? "promos" : "informes";
    // Una llave de stock no cambia de alcance (ni se le puede dar acceso a informes o promos): si hace falta otra cosa, se crea otra llave.
    const r = await pool.query<{ nombre: string }>(
      "update tokens_api set alcance = $2 where id = $1 and revocado_en is null and vence_en > now() and alcance not in ('stock', 'precios') returning nombre", [Number(id), nuevo]);
    if (!r.rows[0]) throw new ErrorNegocio("No existe esa llave, está vencida o revocada, o es una llave de stock (esas no cambian de alcance).");
    await auditar("llave_api_alcance", { id: Number(id), nombre: r.rows[0].nombre, alcance: nuevo });
    return {};
  });
}

export async function revocarToken(id: number) {
  return admin(async () => {
    const r = await pool.query<{ nombre: string }>("update tokens_api set revocado_en = now() where id = $1 and revocado_en is null returning nombre", [Number(id)]);
    if (!r.rows[0]) throw new ErrorNegocio("No existe esa llave o ya estaba revocada.");
    await auditar("llave_api_revocada", { id: Number(id), nombre: r.rows[0].nombre });
    return {};
  });
}

// ---- Conexiones del conector remoto (Claude / ChatGPT con login OAuth) ----
export async function conexionesConector() {
  return admin(async () => ({ conexiones: await listarConexiones() }));
}
export async function revocarConexionConector(id: number) {
  return admin(async (yo) => {
    if (!(await revocarConexion(Number(id), yo.id))) throw new ErrorNegocio("No existe esa conexión o ya estaba cortada.");
    await auditar("conexion_claude_revocada", { id: Number(id) });
    return {};
  });
}

// ---- Promos ----
export async function promosAdmin() {
  return admin(async () => ({
    promos: await listarPromos(),
    especiales: await descuentosEspeciales(50),
    regalos: await retirosEmpresa(100),
    tipos: (await listarTipos()).map((t) => ({ codigo: t.codigo, nombre: t.nombre })),
  }));
}

// Buscador de productos para elegir a cuales vale una promo (hasta 80 resultados).
export async function buscarProductosPromo(q: string) {
  return admin(async () => ({ productos: (await repo.listar({ q: txt(q), limite: 80 })).map((p) => ({ sku: p.sku, nombre: p.nombre, precio: p.precio })) }));
}
export async function crearPromoAdmin(a: PromoNueva) {
  return admin(async (yo) => {
    const promo = await crearPromo(a, { usuarioId: yo.id, origen: "sistema" });
    await auditar("promo_creada", { promo });
    return { promo };
  });
}

export async function desactivarPromoAdmin(id: number) {
  return admin(async () => {
    const r = await desactivarPromo(Number(id));
    await auditar("promo_desactivada", r);
    return {};
  });
}

// ---- Vendedores (comisiones) ----
export async function obtenerComisiones(desde: string, hasta: string, ganador: string) {
  return admin(async () => comisiones({ desde: txt(desde), hasta: txt(hasta), ganador: txt(ganador) }));
}
export async function listarVendedoresAdmin() {
  return admin(async () => ({ vendedores: await repo.vendedoresListado(false) }));
}
export async function cargarVendedores(sucursalId: string, nombres: string) {
  return admin(async () => {
    const r = await repo.vendedoresCargar(txt(sucursalId), txt(nombres).split(/[\n,;]+/));
    await auditar("vendedores_cargados", { sucursal: txt(sucursalId), ...r });
    return r;
  });
}
export async function actualizarVendedor(id: number, datos: { nombre: string; sucursalId: string; activo: boolean }) {
  return admin(async () => {
    await repo.vendedorActualizar(Number(id), { nombre: txt(datos.nombre), sucursalId: txt(datos.sucursalId), activo: !!datos.activo });
    await auditar("vendedor_actualizado", { id: Number(id), nombre: txt(datos.nombre), sucursal: txt(datos.sucursalId), activo: !!datos.activo });
    return {};
  });
}

// Trae los empleados activos de la ficha (con su sucursal) y los deja como vendedores. Se puede repetir sin duplicar.
export async function importarVendedoresDeFicha() {
  return admin(async () => {
    const { empleadosActivos } = await import("@/lib/ficha");
    const lista = await empleadosActivos(true);
    const r = await repo.vendedoresImportar(lista);
    await auditar("vendedores_importados", { desdeFicha: lista.length, nuevos: r.nuevos, actualizados: r.actualizados, sinSucursal: r.sinSucursal.length });
    return { ...r, total: lista.length };
  });
}

// ---- Caja fuerte: retiros de efectivo ----
export async function cajaFuerteDatos(sucursal: string) {
  return admin(async () => ({ resumen: await repo.cajaFuerteResumen(), movimientos: await repo.retirosEfectivoLista(txt(sucursal) || null, 100), conteos: await repo.ajustesCajaFuerteLista(30) }));
}
export async function retirarDeCajaFuerte(sucursal: string, _origen: string, monto: number, retiradoPor: string, destino: string, motivo: string) {
  return admin(async (yo) => {
    const r = await retirarEfectivo(txt(sucursal), "caja_fuerte", Number(monto), txt(retiradoPor), txt(destino), txt(motivo), { id: yo.id, nombre: yo.nombre });
    await auditar("retiro_efectivo", { sucursal: txt(sucursal), origen: "caja_fuerte", monto: Number(monto), retiradoPor: txt(retiradoPor), destino: txt(destino), motivo: txt(motivo) });
    return r;
  });
}
export async function contarCajaFuerteAccion(sucursal: string, contado: number, motivo: string) {
  return admin(async (yo) => {
    const r = await contarCajaFuerte(txt(sucursal), Number(contado), txt(motivo), { id: yo.id, nombre: yo.nombre });
    await auditar("conteo_caja_fuerte", { sucursal: txt(sucursal), contado: Number(contado), diferencia: r.diferencia, motivo: txt(motivo) });
    return r;
  });
}

// ---- Quien separa mercaderia entrando desde la ficha ----
export async function listarSeparadores() {
  return admin(async () => {
    const { separadores } = await import("@/lib/separadores");
    const { empleadosActivos } = await import("@/lib/ficha");
    const { secretoPase } = await import("@/lib/pase");
    const puestos = new Map((await separadores()).map((s) => [s.fichaId, s]));
    let aviso: string | null = null;
    let empleados: { id: number; nombre: string; sucursal: string }[] = [];
    try { empleados = await empleadosActivos(true); } catch (e) { aviso = e instanceof Error ? e.message : "No se pudo consultar la ficha."; }
    const filas = empleados.map((e) => ({ fichaId: e.id, nombre: e.nombre, sucursal: e.sucursal, habilitado: puestos.get(e.id)?.habilitado ?? false }));
    // Los que ya estaban tildados y no vienen en la ficha (baja o sin conexion) siguen a la vista para poder sacarlos.
    for (const s of puestos.values()) if (s.habilitado && !empleados.some((e) => e.id === s.fichaId)) filas.push(s);
    filas.sort((a, b) => Number(b.habilitado) - Number(a.habilitado) || a.sucursal.localeCompare(b.sucursal) || a.nombre.localeCompare(b.nombre));
    return { filas, aviso, configurada: secretoPase().length >= 32 };
  });
}
export async function ponerSeparadorAccion(a: { fichaId: number; nombre: string; sucursal: string; habilitado: boolean }) {
  return admin(async () => {
    const { ponerSeparador } = await import("@/lib/separadores");
    return ponerSeparador({ fichaId: Number(a?.fichaId), nombre: String(a?.nombre ?? ""), sucursal: String(a?.sucursal ?? ""), habilitado: a?.habilitado === true });
  });
}
