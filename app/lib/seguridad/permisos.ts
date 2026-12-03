import { DEPOSITO } from "../empresa.config";

// Roles: admin (Kevin y Cesar), encargado (jefe de un local), vendedor (cajero de un local), deposito.
export type Rol = "admin" | "encargado" | "vendedor" | "deposito" | "separador";
export const ROLES: Rol[] = ["admin", "encargado", "vendedor", "deposito", "separador"];
export const NOMBRE_ROL: Record<Rol, string> = { admin: "Administrador", encargado: "Encargado de local", vendedor: "Vendedor", deposito: "Depósito", separador: "Solo separar mercadería" };

// Que puede hacer cada rol. TODA accion del servidor pide uno de estos permisos: es el unico lugar para ajustarlos.
export type Permiso =
  | "catalogo" | "vender" | "recibir" | "devolver" | "deshacer_recepcion" | "cargar" | "imprimir_etiquetas"
  | "mover" | "cancelar_envio" | "ver_totales" | "remito" | "editar_producto" | "ajustar_stock" | "eliminar_producto" | "descuento_especial" | "anular_venta" | "retiro_empresa" | "compra_empleado" | "cuentas_mayoristas" | "control_stock" | "cambiar_precios" | "separar" | "admin";

const TODOS: Rol[] = ["admin", "encargado", "vendedor", "deposito"];
export const PERMISOS: Record<Permiso, Rol[]> = {
  catalogo: TODOS,                                    // buscar prendas, precios y medios de pago
  vender: TODOS,                                      // cobrar, caja del dia, usar notas (el deposito tambien vende por telefono)
  recibir: TODOS,                                     // recibir envios en su sucursal
  devolver: ["admin", "encargado", "deposito"],       // emitir notas de credito (el vendedor solo las usa al cobrar)
  deshacer_recepcion: ["admin", "encargado"],
  cargar: ["admin", "deposito"],                      // cargar mercaderia nueva
  imprimir_etiquetas: TODOS,                           // los locales tienen etiquetadora: reetiquetan lo suyo
  control_stock: TODOS,                                // contar y corregir el stock de SU sucursal (queda como ajuste y en la auditoria)
  mover: ["admin", "deposito", "encargado"],          // enviar stock a otras sucursales
  cancelar_envio: ["admin", "deposito"],
  ver_totales: ["admin", "encargado", "deposito"],    // stock y totales de una sucursal
  remito: ["admin", "deposito", "encargado"],
  editar_producto: ["admin", "deposito"],             // cambiar nombre o precio de una prenda
  cambiar_precios: ["admin", "deposito"],             // cambiar precios de varias prendas (toda la ropa de una: solo admin, se controla en la accion)
  ajustar_stock: ["admin", "deposito"],               // corregir la cantidad de una sucursal (queda con motivo y usuario)
  eliminar_producto: ["admin", "deposito"],           // dar de baja una prenda cargada por error (baja logica: las ventas viejas se conservan)
  descuento_especial: ["admin", "encargado", "deposito"], // descuento a mano en la caja, con motivo y quien lo autorizo (lo ve la oficina)
  anular_venta: ["admin", "encargado", "deposito"], // anular un ticket equivocado (los locales, solo de hoy; la oficina, cualquier dia con la caja abierta)
  retiro_empresa: TODOS,                              // sacar prendas sin cobrar como regalo de la empresa (no es venta; lo ve la oficina)
  compra_empleado: TODOS,                             // prendas que se lleva un empleado: baja del stock de SU local y se carga a su cuenta corriente en la ficha (cualquier cuenta)
  cuentas_mayoristas: ["admin", "deposito"],          // clientes mayoristas del Deposito: venta a cuenta, pagos, estado de cuenta (los locales no lo ven)
  separar: ["admin", "deposito", "separador"],        // checklist del Deposito: separar lo que ingreso (el separador no puede NADA mas)
  admin: ["admin"],                                   // usuarios, auditoria, informes, promos
};

export const puede = (rol: Rol, permiso: Permiso) => PERMISOS[permiso].includes(rol);
export const permisosDe = (rol: Rol) => (Object.keys(PERMISOS) as Permiso[]).filter((p) => puede(rol, p));

// Sucursal en la que puede operar. El administrador elige cualquiera; los demas quedan fijos en la suya.
// Cuenta de deposito con un local asignado (ej. "Depósito Zelarrayan", el chico de pedidos que trabaja alla): vende y cobra como
// Deposito (la plata va a la caja de Deposito) pero el stock sale de ese local. null = la regla de siempre (Deposito o San Lorenzo).
export function origenesStock(rol: Rol, sucursalId: string | null): string[] | null {
  return rol === "deposito" && sucursalId && sucursalId !== DEPOSITO ? [sucursalId] : null;
}

export function sucursalFija(rol: Rol, sucursalId: string | null): string | null {
  if (rol === "admin") return null;
  if (rol === "deposito" || rol === "separador") return DEPOSITO;
  return sucursalId;
}
