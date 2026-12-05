import { puede, type Permiso, type Rol } from "./seguridad/permisos";

// El sistema se organiza en 3 momentos de la mercaderia (mas la oficina). Cada cuenta ve solo lo que puede usar,
// en el orden que mas le sirve. Es solo navegacion: los permisos los exige siempre el servidor.
export type ItemMenu = { href: string; texto: string; ayuda: string; permiso: Permiso };
export type Momento = { id: "cargar" | "distribuir" | "control" | "vender" | "oficina"; titulo: string; icono: string; items: ItemMenu[] };

export const MOMENTOS: Momento[] = [
  {
    id: "cargar", titulo: "Cargar", icono: "📦",
    items: [
      { href: "/carga", texto: "Cargar mercadería", ayuda: "Prendas nuevas y sus etiquetas", permiso: "cargar" },
      { href: "/buscar", texto: "Buscar prenda", ayuda: "Precio y stock de cada prenda", permiso: "catalogo" },
      { href: "/precios", texto: "Cambiar precios", ayuda: "Subir %, sumar pesos o poner precio a las prendas que elijas", permiso: "cambiar_precios" },
    ],
  },
  {
    id: "distribuir", titulo: "Distribuir", icono: "🚚",
    items: [
      { href: "/reparto", texto: "Depósito", ayuda: "Separar lo que ingresó para cada local", permiso: "separar" },
      { href: "/mover", texto: "Enviar", ayuda: "Mandar prendas a otro local", permiso: "mover" },
      { href: "/ingreso", texto: "Recibir", ayuda: "Confirmar lo que te mandaron", permiso: "recibir" },
      // Pantalla del deposito (stock guardado y envios que salieron de ahi): no es para los locales.
      { href: "/deposito", texto: "Stock y envíos", ayuda: "Lo que hay y lo que está en camino", permiso: "cancelar_envio" },
    ],
  },
  {
    id: "control", titulo: "Control", icono: "📋",
    items: [
      { href: "/control-stock", texto: "Control de stock", ayuda: "Contar, corregir y reetiquetar prenda por prenda", permiso: "control_stock" },
      { href: "/etiquetas", texto: "Etiquetas por lote", ayuda: "Imprimir de una vez las etiquetas que faltan", permiso: "imprimir_etiquetas" },
    ],
  },
  {
    id: "vender", titulo: "Vender", icono: "💵",
    items: [
      { href: "/venta", texto: "Venta", ayuda: "Escanear y cobrar", permiso: "vender" },
      { href: "/ventas", texto: "Ventas", ayuda: "Buscar una venta por día o mes", permiso: "devolver" },
      { href: "/giftcard", texto: "Gift card", ayuda: "Vender una gift card, buscarla y ver su saldo", permiso: "vender" },
      { href: "/devolucion", texto: "Cambio o devolución", ayuda: "Nota de crédito con el ticket", permiso: "devolver" },
      { href: "/empleado", texto: "Compra de empleado", ayuda: "Prendas que se lleva un empleado: a su cuenta", permiso: "compra_empleado" },
      { href: "/mayoristas", texto: "Clientes mayoristas", ayuda: "Cuentas de los clientes por teléfono (a cuenta): deuda, cobros y comisión", permiso: "cuentas_mayoristas" },
      { href: "/agregar-comision", texto: "Agregar comisión", ayuda: "Poner o compartir el vendedor de ventas ya hechas", permiso: "vender" },
      { href: "/cierre-parcial", texto: "Guardar en caja fuerte", ayuda: "Cierre parcial: la plata sale de la caja del día y va a la caja fuerte; también la salida de caja fuerte", permiso: "vender" },
      { href: "/cierre", texto: "Cierre de caja", ayuda: "Contar la plata y cerrar el día", permiso: "vender" },
    ],
  },
  {
    id: "oficina", titulo: "Oficina", icono: "🏢",
    items: [
      { href: "/admin/informes", texto: "Informes", ayuda: "Ventas, prendas más vendidas, caja", permiso: "admin" },
      { href: "/admin/control", texto: "Control diario", ayuda: "Cierres de caja y alertas, para imprimir en A4", permiso: "admin" },
      { href: "/admin/usuarios", texto: "Usuarios", ayuda: "Cuentas y contraseñas", permiso: "admin" },
      { href: "/admin/auditoria", texto: "Auditoría", ayuda: "Quién hizo qué", permiso: "admin" },
      { href: "/admin/vendedores", texto: "Vendedores", ayuda: "Quién vende y comisiones", permiso: "admin" },
      { href: "/admin/caja-fuerte", texto: "Caja fuerte", ayuda: "Cuánta plata hay y quién retiró efectivo", permiso: "admin" },
      { href: "/admin/comisiones", texto: "Comisiones", ayuda: "Cuánto lleva cada vendedor por semana", permiso: "admin" },
      { href: "/admin/promos", texto: "Promos", ayuda: "3x2 y descuentos por local y fecha", permiso: "admin" },
      { href: "/admin/precios", texto: "Precios", ayuda: "Aumentar toda la ropa o prendas elegidas", permiso: "admin" },
      { href: "/admin/separar", texto: "Quién separa", ayuda: "Empleados que entran desde la ficha a separar mercadería", permiso: "admin" },
      { href: "/admin/accesos", texto: "Accesos API", ayuda: "Llaves para informes y promos", permiso: "admin" },
    ],
  },
];

// Un local arranca por vender; el deposito y la oficina, por cargar.
const ORDEN: Record<Rol, Momento["id"][]> = {
  admin: ["cargar", "distribuir", "control", "vender", "oficina"],
  deposito: ["cargar", "distribuir", "control", "vender", "oficina"],
  encargado: ["vender", "distribuir", "control", "cargar", "oficina"],
  vendedor: ["vender", "distribuir", "control", "cargar", "oficina"],
  separador: ["distribuir"],
};

export function menuDe(rol: Rol, permisos?: Permiso[]): Momento[] {
  const tiene = (p: Permiso) => (permisos ? permisos.includes(p) : puede(rol, p));
  // Quien no carga mercaderia (un local) busca prendas mientras vende: "Buscar prenda" pasa a Vender.
  const carga = tiene("cargar");
  const items = (m: Momento) => [
    ...(m.id === "cargar" && !carga ? [] : m.items),
    ...(m.id === "vender" && !carga ? MOMENTOS[0].items.filter((i) => i.href === "/buscar") : []),
  ].filter((i) => tiene(i.permiso));
  return ORDEN[rol]
    .map((id) => MOMENTOS.find((m) => m.id === id)!)
    .map((m) => ({ ...m, items: items(m) }))
    .filter((m) => m.items.length > 0);
}

// Momento de la pantalla actual, dentro del menu de esa cuenta.
export function momentoDe(pathname: string, menu: Momento[] = MOMENTOS): Momento["id"] | null {
  for (const m of menu) if (m.items.some((i) => pathname === i.href || pathname.startsWith(i.href + "/"))) return m.id;
  return null;
}
