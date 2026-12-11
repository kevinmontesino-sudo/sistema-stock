"use server";
import * as repo from "@/lib/repo";
import * as giftcards from "@/lib/giftcards";
import * as cierre from "@/lib/cierre";
import * as ficha from "@/lib/ficha";
import * as cuentas from "@/lib/cuentas";
import * as etiquetas from "@/lib/etiquetas";
import * as control from "@/lib/control";
import * as precios from "@/lib/precios";
import * as ventaVendedor from "@/lib/ventaVendedor";
import { listaReparto } from "@/lib/reparto";
import { nombreSucursal, preciosDe, type Reparto } from "@/lib/util";
import { DEPOSITO, empresa } from "@/lib/empresa.config";
import type { DatosEtiqueta } from "@/components/Etiqueta";
import { imprimirEtiquetasEnServidor } from "@/lib/impresoraServidor";
import { auditar } from "@/lib/seguridad/auditoria";
import { conUsuario, type UsuarioSesion } from "@/lib/seguridad/contexto";
import { origenesStock, puede, sucursalFija, type Permiso } from "@/lib/seguridad/permisos";
import { ipDelPedido, usuarioActual } from "@/lib/seguridad/sesion";

// sesion:false = no hay sesion valida (la pantalla vuelve al login). cambiarClave = hay sesion pero falta elegir una contrasena propia.
type Ok<T> = ({ ok: true } & T) | { ok: false; motivo: string; sesion?: false; cambiarClave?: true };

// Toda accion del servidor pasa por aca: las Server Functions se pueden invocar por POST directo, no solo desde las
// pantallas, asi que SIEMPRE se verifica la sesion, el permiso del rol y (en `suc`) la sucursal. Esconder botones no alcanza.
async function seguro<T extends object>(permiso: Permiso, fn: (u: UsuarioSesion) => Promise<T>): Promise<Ok<T>> {
  // Si la base no responde, ni la sesion se puede verificar: se avisa claro en vez de romper la pantalla.
  const u = await usuarioActual().catch((e) => {
    console.error("[acciones] sin base:", e instanceof Error ? e.message : e);
    return undefined;
  });
  if (u === undefined) return { ok: false, motivo: "No hay conexión con el sistema. Revisá internet y probá de nuevo en unos segundos." };
  if (!u) return { ok: false, motivo: "Tu sesión venció. Volvé a iniciar sesión.", sesion: false };
  if (u.debeCambiarClave) return { ok: false, motivo: "Tenés que cambiar tu contraseña antes de seguir.", cambiarClave: true };
  const ip = await ipDelPedido();
  if (!puede(u.rol, permiso)) {
    await auditar("acceso_denegado", { permiso }, { usuarioId: u.id, email: u.email, ip }).catch(() => {});
    return { ok: false, motivo: "No tenés permiso para hacer esto." };
  }
  try {
    return { ok: true, ...(await conUsuario(u, ip, () => fn(u))) };
  } catch (e) {
    if (e instanceof repo.ErrorNegocio) return { ok: false, motivo: e.message };
    console.error("[acciones]", e);
    // Falta una tabla o columna: se desplego el codigo nuevo sin correr la migracion de la base. No es un problema de conexion.
    const codigo = (e as { code?: string }).code;
    if (codigo === "42P01" || codigo === "42703") return { ok: false, motivo: "El sistema se actualizó pero falta actualizar la base de datos (migración). No se registró nada: avisá a quien administra el sistema." };
    return { ok: false, motivo: "No se pudo completar la operación. Revisá la conexión e intentá de nuevo." };
  }
}

// Sucursal en la que se puede operar: el administrador elige; los demas quedan fijos en la suya (lo que mande el navegador no cuenta).
function suc(u: UsuarioSesion, pedida?: string) {
  const fija = sucursalFija(u.rol, u.sucursalId);
  if (fija === null) return pedida ?? "";
  if (!fija) throw new repo.ErrorNegocio("Tu usuario no tiene un local asignado. Pedile a un administrador que lo configure.");
  if (pedida && pedida !== fija) throw new repo.ErrorNegocio(`No tenés permiso para operar en ${nombreSucursal(pedida)}.`);
  return fija;
}

const txt = (v: unknown) => (typeof v === "string" ? v : "");
const ent = (v: unknown) => (typeof v === "number" ? v : Number(v));
const reparto = (r: unknown): Reparto => {
  const out: Reparto = {};
  if (r && typeof r === "object") for (const [k, v] of Object.entries(r)) out[k] = ent(v);
  return out;
};

// ---- Consulta ----
export async function buscarProductos(f: { q?: string; sucursalConStock?: string }) {
  return seguro("catalogo", async () => ({ productos: await repo.listar({ q: txt(f.q), sucursalConStock: f.sucursalConStock ? txt(f.sucursalConStock) : undefined }) }));
}

export async function sugerirProductos(q: string) {
  return seguro("catalogo", async () => ({ productos: txt(q).trim().length < 2 ? [] : await repo.listar({ q: txt(q), limite: 6 }) }));
}

// Prenda que no esta cargada y se vende igual (la crea sin stock; el stock se corrige al cobrar). Ver repo.productoSinCargar.
export async function productoSinCargar(nombre: string, precio: number) {
  return seguro("vender", async () => ({ producto: await repo.productoSinCargar({ nombre: txt(nombre), precio: ent(precio) }) }));
}

// Varias prendas juntas (para actualizar stock y precio de una venta que se esta cargando).
export async function obtenerProductos(skus: string[]) {
  return seguro("catalogo", async () => {
    const productos = [];
    for (const s of [...new Set((Array.isArray(skus) ? skus : []).slice(0, 500).map(txt))]) {
      const p = await repo.productoPorSku(s);
      if (p) productos.push(p);
    }
    return { productos };
  });
}

export async function obtenerProducto(sku: string) {
  return seguro("catalogo", async () => {
    const producto = await repo.productoPorSku(txt(sku));
    if (!producto) throw new repo.ErrorNegocio(`No existe la prenda ${txt(sku).trim().toUpperCase()}`);
    return { producto };
  });
}

export async function obtenerTipos() {
  return seguro("catalogo", async () => ({ tipos: await repo.listarTipos() }));
}

export async function obtenerMediosPago() {
  return seguro("catalogo", async () => ({ medios: await repo.listarMediosPago() }));
}

export async function ingresosProducto(sku: string) {
  return seguro("catalogo", async () => ({ ingresos: await repo.ingresosDe(txt(sku)) }));
}

// ---- Carga y movimientos de mercaderia ----
export async function vistaPreviaCarga(a: { categoria: string; nombre: string; precio: number; unico?: boolean; efectivoUnico?: number }) {
  return seguro("cargar", () => repo.vistaPrevia({ categoria: txt(a.categoria), nombre: txt(a.nombre), precio: ent(a.precio) || 0, unico: a.unico === true, efectivoUnico: ent(a.efectivoUnico) || undefined }));
}

export async function cargarProducto(a: {
  categoria: string; nombre: string; precio: number; cantidad: number; foto?: string | null; reparto: Reparto; efectivoUnico?: number | null; actualizarSku?: string | null;
}) {
  return seguro("cargar", async (u) => {
    if (a.actualizarSku && !puede(u.rol, "cambiar_precios")) throw new repo.ErrorNegocio("Tu usuario no puede cambiar precios.");
    // La foto solo puede ser una imagen embebida (data:image): nada de direcciones externas ni otros tipos de dato.
    if (a.foto && !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]{20,}$/.test(txt(a.foto))) throw new repo.ErrorNegocio("La foto no es una imagen válida.");
    const producto = await repo.cargar({
      categoria: txt(a.categoria), nombre: txt(a.nombre), precio: ent(a.precio), cantidad: ent(a.cantidad),
      foto: a.foto ? txt(a.foto).slice(0, 60000) : null, reparto: reparto(a.reparto),
      efectivoUnico: a.efectivoUnico == null ? null : ent(a.efectivoUnico),
      actualizarSku: a.actualizarSku ? txt(a.actualizarSku) : null,
    });
    await auditar("carga", { sku: producto.sku, nombre: producto.nombre, precio: producto.precio, cantidad: ent(a.cantidad), reparto: reparto(a.reparto), ...(producto.preciosMedio ? { preciosMedio: producto.preciosMedio } : {}) });
    return { producto };
  });
}

// Checklist del Deposito (lo que ingreso, para separarlo por local).
export async function listarReparto(periodo: string) {
  return seguro("separar", async () => ({ filas: await listaReparto(periodo === "semana" || periodo === "todo" ? periodo : "hoy") }));
}

// Guardar del checklist: SIEMPRE sale del Deposito y va solo a los locales (es lo unico que puede hacer un separador).
export async function separarPrenda(sku: string, r: Reparto) {
  return seguro("separar", async () => {
    const destinos = reparto(r);
    if (Object.keys(destinos).some((k) => k === DEPOSITO)) throw new repo.ErrorNegocio("Se separa solo para los locales.");
    await repo.mover(txt(sku), DEPOSITO, destinos);
    await auditar("envio", { sku: txt(sku), desde: DEPOSITO, reparto: destinos, via: "checklist" });
    return {};
  });
}

export async function moverStock(sku: string, desde: string, r: Reparto) {
  return seguro("mover", async (u) => {
    const origen = suc(u, txt(desde));
    const producto = await repo.mover(txt(sku), origen, reparto(r));
    await auditar("envio", { sku: txt(sku), desde: origen, reparto: reparto(r) });
    return { producto };
  });
}

export async function ingresarProducto(sucursal: string, sku: string) {
  return seguro("recibir", async (u) => ({ recepcion: await repo.recibirPrenda(suc(u, txt(sucursal)), txt(sku)) }));
}

export async function deshacerIngresoLocal(sku: string, sucursal: string) {
  return seguro("deshacer_recepcion", async (u) => {
    const s = suc(u, txt(sucursal));
    await repo.deshacerRecepcion(txt(sku), s);
    await auditar("recepcion_deshecha", { sku: txt(sku), sucursal: s });
    return {};
  });
}

export async function obtenerPendientes(sucursal?: string) {
  return seguro("recibir", async (u) => {
    const s = suc(u, sucursal ? txt(sucursal) : undefined);
    return { traslados: await repo.listarPendientes(s || undefined) };
  });
}

export async function pendientesDe(sucursal: string) {
  return seguro("recibir", async (u) => ({ pendientes: await repo.contarPendientes(suc(u, txt(sucursal))) }));
}

export async function avisosEnvios(sucursal: string) {
  return seguro("recibir", async (u) => ({ avisos: await repo.avisosDe(suc(u, txt(sucursal))) }));
}

export async function recibirTodoElTraslado(id: number, sucursal: string) {
  return seguro("recibir", async (u) => ({ recepcion: await repo.recibirTraslado(ent(id), suc(u, txt(sucursal))) }));
}

// Recibir con la cantidad que realmente llego. Si no coincide con lo enviado, queda auditado.
export async function recibirCantidadTraslado(id: number, sucursal: string, cantidad: number) {
  return seguro("recibir", async (u) => {
    const s = suc(u, txt(sucursal));
    const recepcion = await repo.recibirCantidad(ent(id), s, ent(cantidad));
    if (recepcion.faltan > 0 || recepcion.deMas > 0) {
      await auditar("recepcion_con_diferencia", { traslado: ent(id), sucursal: s, sku: recepcion.producto.sku, recibidas: recepcion.recibidas, faltan: recepcion.faltan, deMas: recepcion.deMas });
    }
    return { recepcion };
  });
}
export async function diferenciaVista(id: number) {
  return seguro("cancelar_envio", async () => { await repo.verDeMas(ent(id)); return {}; });
}

export async function devolverEnvio(id: number) {
  return seguro("cancelar_envio", async () => {
    const devolucion = await repo.devolverTraslado(ent(id));
    await auditar("envio_cancelado", { traslado: ent(id), ...devolucion });
    return { devolucion };
  });
}

export async function totalSucursal(sucursal: string) {
  return seguro("ver_totales", async (u) => ({ total: await repo.totalEnSucursal(suc(u, txt(sucursal))) }));
}

export async function resumenDeSucursal(sucursal: string) {
  return seguro("ver_totales", async (u) => ({ resumen: await repo.resumenSucursal(suc(u, txt(sucursal))) }));
}

// ---- Ventas, devoluciones y notas de credito ----
export async function cobrarVenta(
  sucursal: string,
  items: { sku: string; cant: number; origen?: string; faltante?: repo.Faltante | null; promoManualId?: number | null }[],
  pagos: { medioId: string; monto: number | null }[],
  clave?: string,
  especial?: { pct: number; motivo: string; autorizo: string; curvaPlus?: boolean } | null,
  totalEsperado?: number,
  regalos?: { sku: string; cant: number; origen?: string }[],
  vendedorId?: number | null,
  cuenta?: { clienteId: number; medio: string; autorizo?: string } | null,
  compartidoId?: number | null,
  packs?: number,
) {
  return seguro("vender", async (u) => {
    // Venta A CUENTA de un cliente mayorista (solo Deposito): hace falta el permiso de cuentas; el servidor controla el local, el cliente, el medio y el limite.
    if (cuenta && !puede(u.rol, "cuentas_mayoristas")) throw new repo.ErrorNegocio("Tu usuario no puede vender a cuenta.");
    const regalosOk = (Array.isArray(regalos) ? regalos : []).map((g) => ({ sku: txt(g.sku), cant: ent(g.cant), origen: g.origen ? txt(g.origen) : undefined }));
    if (regalosOk.length && !puede(u.rol, "retiro_empresa")) throw new repo.ErrorNegocio("Tu usuario no puede hacer regalos de la empresa.");
    // Curva Plus: la puede aplicar cualquiera que cobre en Deposito (el servidor controla el local y el porcentaje).
    if (especial && !especial.curvaPlus && !puede(u.rol, "descuento_especial")) throw new repo.ErrorNegocio("Tu usuario no puede hacer descuentos especiales.");
    const venta = await repo.registrarVenta(
      suc(u, txt(sucursal)),
      (Array.isArray(items) ? items : []).map((i) => ({
        sku: txt(i.sku), cant: ent(i.cant), origen: i.origen ? txt(i.origen) : undefined, promoManualId: i.promoManualId ? ent(i.promoManualId) : null,
        faltante: i.faltante?.modo === "traer" ? { modo: "traer" as const, desde: txt(i.faltante.desde) } : i.faltante?.modo === "sin_cargar" ? { modo: "sin_cargar" as const } : null,
      })),
      (Array.isArray(pagos) ? pagos : []).map((p) => ({ medioId: txt(p.medioId), monto: p.monto === null ? null : ent(p.monto) })),
      txt(clave).slice(0, 80) || undefined,
      especial?.curvaPlus ? { pct: 0, motivo: "", autorizo: u.nombre, curvaPlus: true }
        : especial ? { pct: ent(especial.pct), motivo: txt(especial.motivo), autorizo: txt(especial.autorizo) } : undefined,
      typeof totalEsperado === "number" && Number.isInteger(totalEsperado) ? totalEsperado : undefined,
      regalosOk,
      origenesStock(u.rol, u.sucursalId),
      Number.isInteger(vendedorId) && (vendedorId as number) > 0 ? (vendedorId as number) : null,
      cuenta ? { clienteId: ent(cuenta.clienteId), medio: txt(cuenta.medio), autorizo: txt(cuenta.autorizo).slice(0, 80) } : null,
      Number.isInteger(compartidoId) && (compartidoId as number) > 0 ? (compartidoId as number) : null,
      Number.isInteger(packs) && (packs as number) > 0 ? (packs as number) : 0,
    );
    const { nueva: _nueva, ...datos } = venta;
    void _nueva;
    return { venta: datos };
  });
}

// ---- Clientes mayoristas del Deposito (cuentas, pagos, comision 0,5% al cobrar) ----
export async function datosMayoristas() {
  return seguro("cuentas_mayoristas", async (u) => ({
    clientes: await cuentas.listarClientes(), vendedores: await cuentas.vendedoresDeposito(), comisiones: await cuentas.comisionesMayoristas(null), esAdmin: u.rol === "admin",
  }));
}
export async function estadoCuentaMayorista(clienteId: number) {
  return seguro("cuentas_mayoristas", async () => ({ cuenta: await cuentas.estadoDeCuenta(ent(clienteId)) }));
}
export async function comisionesMayoristasMes(mes: string) {
  return seguro("cuentas_mayoristas", async () => ({ comisiones: await cuentas.comisionesMayoristas(txt(mes) || null) }));
}
export async function crearClienteMayorista(d: { nombre: string; telefono?: string; nota?: string; vendedorId: number; limite?: number | string | null }) {
  return seguro("cuentas_mayoristas", async (u) => {
    const r = await cuentas.crearCliente({ nombre: d.nombre, telefono: d.telefono, nota: d.nota, vendedorId: d.vendedorId, limite: d.limite }, { id: u.id, nombre: u.nombre });
    await auditar("cliente_mayorista_creado", { id: r.id, nombre: txt(d.nombre), vendedorId: d.vendedorId, limite: d.limite ?? null });
    return r;
  });
}
// Telefono, nota y limite los puede cambiar el Deposito; pasar el cliente a otro vendedor, el nivel de precio y dar de baja, solo un administrador.
export async function editarClienteMayorista(clienteId: number, d: { telefono?: string; nota?: string; limite?: number | string | null; nivelPrecio?: string; activo?: boolean; vendedorId?: number }, motivo = "") {
  return seguro("cuentas_mayoristas", async (u) => {
    const soloAdmin = d.vendedorId !== undefined || d.nivelPrecio !== undefined || d.activo !== undefined;
    if (soloAdmin && u.rol !== "admin") throw new repo.ErrorNegocio("Cambiar el vendedor del cliente, el nivel de precio o dar de baja lo hace un administrador.");
    if (d.vendedorId !== undefined && txt(motivo).length < 5) throw new repo.ErrorNegocio("Escribí el motivo del cambio de vendedor (5 letras o más).");
    const r = await cuentas.editarCliente(ent(clienteId), d);
    if (r.cambiado) await auditar("cliente_mayorista_editado", { id: ent(clienteId), ...d, motivo: txt(motivo), vendedorAnterior: r.vendedorAnterior });
    return {};
  });
}
// Entra plata de un cliente: baja su deuda, entra a la caja del dia del Deposito y le suma comision (0,5%) al vendedor dueño del cliente.
export async function cobrarACliente(clienteId: number, medio: string, monto: unknown, motivo = "") {
  return seguro("cuentas_mayoristas", async (u) => {
    const r = await cuentas.registrarPago(ent(clienteId), txt(medio), ent(monto), { id: u.id, nombre: u.nombre }, txt(motivo));
    await auditar("cuenta_pago", { clienteId: ent(clienteId), cliente: r.cliente, medio: txt(medio), monto: ent(monto), valorLista: r.valorLista, comision: r.comision, saldo: r.saldo });
    return r;
  });
}
export async function ajustarCuentaMayorista(clienteId: number, valorLista: unknown, motivo: string) {
  return seguro("cuentas_mayoristas", async (u) => {
    if (u.rol !== "admin") throw new repo.ErrorNegocio("Los ajustes de una cuenta los hace un administrador.");
    const r = await cuentas.ajustarCuenta(ent(clienteId), Number(valorLista), txt(motivo), { id: u.id, nombre: u.nombre });
    await auditar("cuenta_ajuste", { clienteId: ent(clienteId), valorLista: Number(valorLista), motivo: txt(motivo), saldo: r.saldo });
    return r;
  });
}

// Quienes pueden figurar como vendedor en la caja: primero los de este local, despues los de las otras sucursales.
export async function vendedoresDeCaja(sucursal: string) {
  return seguro("vender", async (u) => ({ ...(await repo.vendedoresParaCaja(suc(u, txt(sucursal)))) }));
}

// Promos que valen hoy en el local (la caja las usa para mostrar el total antes de cobrar; al cobrar, el servidor recalcula).
export async function promosDeHoy(sucursal: string) {
  return seguro("vender", async (u) => {
    const s = suc(u, txt(sucursal));
    return { promos: await repo.promosVigentes(s), especial: puede(u.rol, "descuento_especial"), curvaPlus: s === DEPOSITO };
  });
}

export async function cajaDeHoy(sucursal: string) {
  return seguro("vender", async (u) => ({ caja: await repo.ventasDeHoy(suc(u, txt(sucursal))) }));
}

export async function ventaParaDevolver(codigo: string) {
  return seguro("devolver", async (u) => ({ venta: await repo.ventaParaDevolucion(txt(codigo), null) }));
}

// Ventas por dia o mes para encontrar la compra de un cliente que perdio el ticket.
export async function listarVentas(sucursal: string, desde: string, hasta: string) {
  return seguro("devolver", async (u) => ({ ventas: await repo.ventasListado(suc(u, txt(sucursal)), txt(desde), txt(hasta)) }));
}

// Se imprime un ticket de regalo: la compra queda con 30 dias de cambio. Devuelve los dias que van en el ticket.
export async function marcarRegaloAccion(codigo: string) {
  return seguro("vender", async (u) => {
    const r = await repo.marcarRegalo(txt(codigo), sucursalFija(u.rol, u.sucursalId), u.id);
    if (r.nueva) await auditar("ticket_regalo", { venta: txt(codigo), dias: r.dias });
    return { dias: r.dias };
  });
}

// ---- Compras de empleados (cuenta corriente en el sistema de ficha) ----
// Lista de empleados activos de la ficha, cuantas cargas faltan enviarle y las ultimas compras.
export async function datosCompraEmpleado() {
  return seguro("compra_empleado", async () => {
    const configurada = ficha.fichaConfigurada();
    let empleados: ficha.EmpleadoFicha[] = [];
    let aviso = "";
    if (configurada) {
      try { empleados = await ficha.empleadosActivos(); } catch (e) { aviso = e instanceof repo.ErrorNegocio ? e.message : "No se pudo consultar a la ficha."; }
    }
    return { configurada, empleados, aviso, pendientes: await ficha.contarPendientes(), ultimas: await ficha.ultimasCompras(15) };
  });
}

export async function comprarComoEmpleado(sucursal: string, empleadoId: number, items: { sku: string; cant: number }[]) {
  return seguro("compra_empleado", async (u) => {
    if (!ficha.fichaConfigurada()) throw new repo.ErrorNegocio("Falta configurar la conexión con la ficha. Avisale a un administrador.");
    // El empleado tiene que estar en la lista de activos de la ficha (no se confia en el nombre que manda la pantalla).
    const emp = (await ficha.empleadosActivos()).find((e) => e.id === ent(empleadoId));
    if (!emp) throw new repo.ErrorNegocio("Ese empleado no figura entre los activos de la ficha.");
    const compra = await repo.compraEmpleado(
      suc(u, txt(sucursal)), { id: emp.id, nombre: emp.nombre },
      (Array.isArray(items) ? items : []).map((i) => ({ sku: txt(i.sku), cant: ent(i.cant) })),
      origenesStock(u.rol, u.sucursalId), u.id,
    );
    // Se intenta cargar en la ficha ya; si no responde, queda pendiente y se reenvia solo (el stock ya bajó).
    const envio = await ficha.enviarPendientes().catch(() => null);
    return { compra, enviados: envio?.enviados ?? 0, pendientes: envio?.pendiente ?? (await ficha.contarPendientes()).pendiente };
  });
}

export async function reintentarFicha() {
  return seguro("compra_empleado", async () => {
    const r = await ficha.enviarPendientes();
    return { enviados: r.enviados, pendientes: r.pendiente, conError: r.error };
  });
}

export async function reimprimirTicketVenta(codigo: string) {
  return seguro("devolver", async (u) => {
    const venta = await repo.ticketPorCodigo(txt(codigo), sucursalFija(u.rol, u.sucursalId));
    await auditar("ticket_reimpreso", { venta: venta.codigo, sucursal: venta.sucursal });
    return { venta };
  });
}

// Anula un ticket de venta equivocado (queda registrado con el motivo; el stock vuelve). Ver repo.anularVenta para las reglas.
// Retiro de la empresa (regalo): las prendas salen sin cobrar. Ver repo.retiroEmpresa.
export async function retiroEmpresaAccion(sucursal: string, items: { sku: string; cant: number; origen?: string }[], motivo: string) {
  return seguro("retiro_empresa", async (u) => ({
    retiro: await repo.retiroEmpresa(
      suc(u, txt(sucursal)),
      (Array.isArray(items) ? items : []).map((i) => ({ sku: txt(i.sku), cant: ent(i.cant), origen: i.origen ? txt(i.origen) : undefined })),
      txt(motivo),
      origenesStock(u.rol, u.sucursalId),
    ),
  }));
}

export async function anularVentaAccion(codigo: string, motivo: string) {
  return seguro("anular_venta", async (u) => ({
    anulacion: await repo.anularVenta(txt(codigo), txt(motivo), { soloSucursal: sucursalFija(u.rol, u.sucursalId), admin: u.rol === "admin" }),
  }));
}

export async function emitirNotaCredito(sucursal: string, ventaCodigo: string, items: { itemId: number; cant: number; falladas: number }[]) {
  return seguro("devolver", async (u) => {
    const nota = await repo.emitirNota(
      suc(u, txt(sucursal)), txt(ventaCodigo),
      (Array.isArray(items) ? items : []).map((i) => ({ itemId: ent(i.itemId), cant: ent(i.cant), falladas: ent(i.falladas) || 0 })),
      null, // cambios y devoluciones valen en cualquier local: la prenda vuelve al stock del local donde se hace
    );
    await auditar("nota_emitida", { nota: nota.codigo, venta: nota.ventaCodigo, monto: nota.montoInicial, sucursal: nota.sucursal, items: nota.items });
    return { nota };
  });
}

export async function obtenerNota(codigo: string) {
  return seguro("vender", async () => ({ nota: await repo.notaPorCodigo(txt(codigo)) }));
}

// ---- Gift cards ----
export async function venderGiftCard(sucursal: string, a: { monto: number; medioId: string; comprador?: string; clave?: string }) {
  return seguro("vender", async (u) => ({
    gift: await giftcards.vender(suc(u, txt(sucursal)), { monto: ent(a.monto), medioId: txt(a.medioId), comprador: txt(a.comprador), clave: txt(a.clave) }),
  }));
}
export async function buscarGiftCards(texto: string) {
  return seguro("vender", async () => ({ lista: await giftcards.buscar(txt(texto)) }));
}
export async function anularGiftCard(codigo: string, motivo: string) {
  return seguro("vender", async (u) => giftcards.anular(txt(codigo), txt(motivo), { soloSucursal: sucursalFija(u.rol, u.sucursalId) === null ? null : suc(u), admin: u.rol === "admin" }));
}

// ---- Cambios sensibles (solo administrador): todos quedan en la auditoria con el valor anterior y el nuevo ----
export async function editarProducto(sku: string, a: { nombre: string; precio: number; reetiquetar?: boolean }) {
  return seguro("editar_producto", async () => {
    const antes = await repo.productoPorSku(txt(sku));
    const producto = await repo.editar(txt(sku), { nombre: txt(a.nombre), precio: ent(a.precio), reetiquetar: a.reetiquetar !== false });
    await auditar("producto_editado", { sku: txt(sku), antes: antes && { nombre: antes.nombre, precio: antes.precio }, despues: { nombre: producto.nombre, precio: producto.precio } });
    return { producto };
  });
}

export async function ajustarStockProducto(sku: string, sucursal: string, nueva: number, motivo: string) {
  return seguro("ajustar_stock", async () => {
    const antes = await repo.productoPorSku(txt(sku));
    const producto = await repo.ajustarStock(txt(sku), txt(sucursal), ent(nueva), txt(motivo));
    await auditar("stock_ajustado", { sku: txt(sku), sucursal: txt(sucursal), antes: antes?.stock[txt(sucursal)] ?? 0, despues: ent(nueva), motivo: txt(motivo) });
    return { producto };
  });
}

export async function ajustarEnCaminoProducto(sku: string, hasta: string, nueva: number, motivo: string) {
  return seguro("ajustar_stock", async () => {
    const antes = await repo.productoPorSku(txt(sku));
    const producto = await repo.ajustarEnCamino(txt(sku), txt(hasta), ent(nueva), txt(motivo));
    await auditar("en_camino_ajustado", { sku: txt(sku), hasta: txt(hasta), antes: antes?.enCamino?.[txt(hasta)] ?? 0, despues: ent(nueva), motivo: txt(motivo) });
    return { producto };
  });
}

export async function eliminarProducto(sku: string) {
  return seguro("eliminar_producto", async () => {
    const antes = await repo.productoPorSku(txt(sku));
    await repo.eliminar(txt(sku));
    await auditar("producto_eliminado", { sku: txt(sku), nombre: antes?.nombre, precio: antes?.precio, stock: antes?.stock });
    return {};
  });
}

// ---- Impresion ----
// Reimprime etiquetas de una prenda que ya existe (se perdio o salio mal): NO toca el stock. El precio sale de la base, no de la pantalla.
// Devuelve las etiquetas y las imprime la PC (agente de impresion), porque el servidor no tiene impresora.
export async function reimprimirEtiqueta(sku: string, cantidad: number) {
  return seguro("imprimir_etiquetas", async () => {
    const n = ent(cantidad);
    if (!(n >= 1 && n <= 100)) throw new repo.ErrorNegocio("Elegí entre 1 y 100 etiquetas.");
    const p = await repo.productoPorSku(txt(sku));
    if (!p) throw new repo.ErrorNegocio("No existe esa prenda.");
    const medios = await repo.listarMediosPago();
    const etiqueta = { sku: p.sku, nombre: p.nombre, precios: preciosDe(p.precio, medios, p.preciosMedio) };
    await auditar("etiqueta_reimpresa", { sku: p.sku, nombre: p.nombre, precio: p.precio, cantidad: n });
    return { etiquetas: Array.from({ length: n }, () => etiqueta) };
  });
}

// Anota etiquetas que YA salieron (la pantalla la llama cuando la impresora o el agente aceptaron el pedido). Si esto falla,
// la impresion no se deshace: solo queda sin anotar. Carga: cada etiqueta va para la sucursal a la que se reparte la prenda.
// Buscar y Etiquetas por lote: la sucursal de la cuenta (el administrador elige).
export async function registrarEtiquetasImpresas(origen: string, filas: { sku: string; cantidad: number; sucursal?: string | null }[], sucursal?: string) {
  return seguro("imprimir_etiquetas", async (u) => {
    const o = txt(origen) as etiquetas.OrigenEtiquetas;
    if (!etiquetas.ORIGENES_ETIQUETAS.includes(o)) throw new repo.ErrorNegocio("Origen de etiquetas inválido.");
    const lista = Array.isArray(filas) ? filas.slice(0, 5000) : [];
    if (o === "carga") {
      if (!puede(u.rol, "cargar")) throw new repo.ErrorNegocio("No tenés permiso para hacer esto.");
      return etiquetas.registrarEtiquetas(o, lista.map((f) => ({ sku: txt(f?.sku), cantidad: ent(f?.cantidad), sucursalId: txt(f?.sucursal) || DEPOSITO })));
    }
    const sucId = suc(u, txt(sucursal) || undefined) || null;
    return etiquetas.registrarEtiquetas(o, lista.map((f) => ({ sku: txt(f?.sku), cantidad: ent(f?.cantidad), sucursalId: sucId })));
  });
}

// Prendas para "Etiquetas por lote" (filtros de la pantalla). Cada cuenta ve solo su sucursal; el administrador elige.
export async function etiquetasParaLote(f: { sucursal?: string; tipo?: string; soloConStock?: boolean; soloSinEtiquetar?: boolean }) {
  return seguro("imprimir_etiquetas", async (u) => {
    const sucId = suc(u, txt(f?.sucursal) || undefined);
    if (!sucId) throw new repo.ErrorNegocio("Elegí una sucursal.");
    return { sucursal: sucId, max: etiquetas.MAX_FILAS_LOTE, ...(await etiquetas.paraEtiquetar({ sucursalId: sucId, tipo: txt(f?.tipo), soloConStock: f?.soloConStock !== false, soloSinEtiquetar: f?.soloSinEtiquetar !== false })) };
  });
}

export async function imprimirEtiquetasServidor(cola: DatosEtiqueta[]) {
  return seguro("imprimir_etiquetas", async () => {
    const limpia = (Array.isArray(cola) ? cola : []).slice(0, 500).map((e) => ({
      sku: txt(e?.sku).slice(0, 40),
      nombre: txt(e?.nombre).slice(0, 120),
      marco: !!e?.marco,
      ...((empresa.etiquetaAltos as readonly number[]).includes(ent(e?.altoMm)) ? { altoMm: ent(e.altoMm) } : {}),
      precios: (Array.isArray(e?.precios) ? e.precios : []).slice(0, 4).map((p) => ({ nombre: txt(p?.nombre).slice(0, 30), valor: ent(p?.valor) || 0, ...(ent(p?.cuotas) > 0 ? { cuotas: Math.min(ent(p.cuotas), 24) } : {}) })),
    }));
    await imprimirEtiquetasEnServidor(limpia);
    return { enviadas: limpia.length };
  });
}

// ---- Cierre de caja ----
// Lo que el sistema cobró en el local ese día (y el cierre, si ya se hizo). Cada local ve solo el suyo.
export async function datosCierre(sucursal: string, dia: string) {
  return seguro("vender", async (u) => {
    const d = txt(dia) || (await cierre.hoyAR());
    return { hoy: await cierre.hoyAR(), resumen: await cierre.resumenDia(suc(u, txt(sucursal)), d) };
  });
}

export async function cerrarCajaAccion(sucursal: string, dia: string, d: { fondoInicial: unknown; retiros: unknown; retirosMotivo: unknown; efectivoContado: unknown; fondoSiguiente: unknown; otrosContados: unknown; observaciones: unknown }) {
  return seguro("vender", async (u) => {
    const otros: Record<string, number> = {};
    if (d.otrosContados && typeof d.otrosContados === "object") for (const [k, v] of Object.entries(d.otrosContados)) if (v !== "" && v !== null && v !== undefined) otros[k] = ent(v);
    const c = await cierre.cerrarCaja(suc(u, txt(sucursal)), txt(dia), {
      fondoInicial: ent(d.fondoInicial || 0), retiros: ent(d.retiros || 0), retirosMotivo: txt(d.retirosMotivo),
      efectivoContado: d.efectivoContado === "" || d.efectivoContado === null || d.efectivoContado === undefined ? (undefined as unknown as number) : ent(d.efectivoContado),
      fondoSiguiente: d.fondoSiguiente === "" || d.fondoSiguiente === null || d.fondoSiguiente === undefined ? (undefined as unknown as number) : ent(d.fondoSiguiente),
      otrosContados: otros, observaciones: txt(d.observaciones),
    }, { id: u.id, nombre: u.nombre });
    await auditar("caja_cerrada", { sucursal: c.sucursal, dia: c.dia, efectivoEsperado: c.efectivoEsperado, efectivoContado: c.efectivoContado, fondoSiguiente: c.fondoSiguiente, diferencia: c.diferencia, ventas: c.ventas });
    return { cierre: c };
  });
}

// Retiro de efectivo: sale plata de la CAJA FUERTE hacia donde se diga (Depósito, banco...). Cada local anota solo los suyos.
export async function retirarEfectivoAccion(sucursal: string, monto: unknown, retiradoPor: string, destino: string, motivo: string) {
  return seguro("vender", async (u) => {
    const sucId = suc(u, txt(sucursal));
    const r = await cierre.retirarEfectivo(sucId, "caja_fuerte", ent(monto), txt(retiradoPor), txt(destino), txt(motivo), { id: u.id, nombre: u.nombre });
    await auditar("retiro_efectivo", { sucursal: sucId, origen: "caja_fuerte", monto: ent(monto), retiradoPor: txt(retiradoPor), destino: txt(destino), motivo: txt(motivo) });
    return r;
  });
}

// Cierre parcial: la plata que sale de la caja durante el día y se guarda en la caja fuerte (suma a la caja fuerte; se descuenta del cierre de ese día).
export async function cierreParcialAccion(sucursal: string, monto: unknown, retiradoPor: string, motivo: string) {
  return seguro("vender", async (u) => {
    const sucId = suc(u, txt(sucursal));
    const r = await cierre.retirarEfectivo(sucId, "caja", ent(monto), txt(retiradoPor), "Caja fuerte", txt(motivo), { id: u.id, nombre: u.nombre });
    await auditar("cierre_parcial", { sucursal: sucId, monto: ent(monto), retiradoPor: txt(retiradoPor), motivo: txt(motivo) });
    return r;
  });
}

// Informe de control del día (solo administradores): lo imprime la oficina en A4.
export async function controlDelDia(dia: string) {
  return seguro("admin", async () => ({ control: await cierre.controlDiario(txt(dia) || (await cierre.hoyAR())) }));
}

// ---- Control de stock (cada cuenta, el de SU sucursal; el administrador elige) ----
const sucControl = (u: UsuarioSesion, pedida: string) => {
  const s = suc(u, txt(pedida) || undefined);
  if (!s) throw new repo.ErrorNegocio("Elegí una sucursal.");
  return s;
};
export async function datosControl(sucursal: string) {
  return seguro("control_stock", async (u) => {
    const s = sucControl(u, sucursal);
    return { sucursal: s, ...(await control.listarControl(s)) };
  });
}
export async function contarPrenda(sucursal: string, sku: string, d: { sumar?: number; fijar?: number | null }) {
  return seguro("control_stock", async (u) =>
    control.contar(sucControl(u, sucursal), txt(sku), { sumar: d?.sumar === undefined ? undefined : ent(d.sumar), fijar: d?.fijar === undefined ? undefined : d.fijar === null ? null : ent(d.fijar) }));
}
export async function corregirControl(sucursal: string, skus?: string[] | null) {
  return seguro("control_stock", async (u) => control.corregir(sucControl(u, sucursal), Array.isArray(skus) ? skus.slice(0, 2000).map(txt) : null));
}
export async function activarPrecioNuevo(sucursal: string, skus: string[]) {
  return seguro("control_stock", async (u) => control.activar(sucControl(u, sucursal), Array.isArray(skus) ? skus.slice(0, 2000).map(txt) : []));
}
export async function terminarControl(sucursal: string) {
  return seguro("control_stock", async (u) => control.terminar(sucControl(u, sucursal)));
}

// ---- Agregar el vendedor a ventas cobradas sin vendedor (comisiones en papel). No hace falta admin: queda en la auditoria. ----
export async function ventasSinVendedor(sucursal: string, dia: string, codigo?: string) {
  return seguro("vender", async (u) => {
    const s = sucControl(u, sucursal);
    return { sucursal: s, ventas: await ventaVendedor.ventasParaVendedor(s, txt(dia), txt(codigo)), vendedores: (await repo.vendedoresParaCaja(s)).vendedores };
  });
}
export async function agregarVendedorAVentas(codigos: string[], vendedorId: number | null, compartidoId?: number | null) {
  return seguro("vender", async (u) => ventaVendedor.asignarVendedor(Array.isArray(codigos) ? codigos.map(txt) : [], vendedorId ? ent(vendedorId) : null, sucursalFija(u.rol, u.sucursalId), compartidoId ? ent(compartidoId) : null));
}
export async function quitarComisionCompartida(codigo: string) {
  return seguro("vender", async (u) => ventaVendedor.quitarCompartida(txt(codigo), sucursalFija(u.rol, u.sucursalId)));
}

// ---- Cambiar precios (Deposito y Oficina). A toda la ropa de una: solo un administrador. ----
const seleccion = (u: UsuarioSesion, s: precios.Seleccion): precios.Seleccion => {
  if (s?.todo) {
    if (u.rol !== "admin") throw new repo.ErrorNegocio("Cambiar toda la ropa de una vez lo hace la oficina. Elegí las prendas.");
    return { todo: true, tipo: txt(s.tipo), antesDe: txt(s.antesDe) };
  }
  const skus = Array.isArray(s?.skus) ? s.skus.map(txt) : [];
  if (skus.length > precios.MAX_SELECCION) throw new repo.ErrorNegocio(`Elegí hasta ${precios.MAX_SELECCION} prendas por vez.`);
  return { skus };
};
const regla = (r: precios.Regla): precios.Regla => ({ modo: r?.modo, valor: Number(r?.valor), redondeo: Number(r?.redondeo) });
export async function buscarPrendasPrecio(q: string, tipo: string) {
  return seguro("cambiar_precios", async () => ({ prendas: await precios.buscarParaPrecio(txt(q).slice(0, 80), txt(tipo).slice(0, 8)) }));
}
export async function vistaCambioPrecios(s: precios.Seleccion, r: precios.Regla) {
  return seguro("cambiar_precios", async (u) => ({ vista: await precios.vistaCambio(seleccion(u, s), regla(r)) }));
}
export async function aplicarCambioPrecios(s: precios.Seleccion, r: precios.Regla, esperadas: number) {
  return seguro("cambiar_precios", async (u) => precios.aplicarCambio(seleccion(u, s), regla(r), ent(esperadas), u.rol === "admin" ? "oficina" : "deposito"));
}
export async function datosPrecios() {
  return seguro("cambiar_precios", async (u) => ({
    esAdmin: u.rol === "admin", cambios: await precios.historialAumentos(), pendientes: await precios.pendientesPorSucursal(),
    categorias: (await repo.listarTipos()).filter((t) => t.usos > 0).map((t) => ({ codigo: t.codigo, nombre: t.nombre })),
  }));
}
export async function deshacerCambioPrecios(id: number) {
  return seguro("admin", async () => precios.deshacerAumento(ent(id)));
}
export async function activarSucursalForzado(sucursal: string) {
  return seguro("admin", async () => precios.activarPrecios(txt(sucursal), null, true));
}
// Cartel de arriba: cuantas prendas tiene que reetiquetar esta sucursal.
export async function avisoPrecios(sucursal: string) {
  return seguro("control_stock", async (u) => {
    const s = sucControl(u, sucursal);
    return { pendientes: (await precios.pendientesPorSucursal()).find((x) => x.sucursal === s) ?? null };
  });
}
