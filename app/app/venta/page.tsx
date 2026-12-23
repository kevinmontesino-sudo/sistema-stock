"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buscarProductos, cajaDeHoy, cobrarVenta, datosMayoristas, marcarRegaloAccion, obtenerMediosPago, obtenerNota, obtenerProducto, obtenerProductos, productoSinCargar, promosDeHoy, retiroEmpresaAccion, vendedoresDeCaja } from "@/app/actions";
import type { Vendedor } from "@/lib/repo";
import { Ticket, TicketCortesia, type DatosTicket } from "@/components/Ticket";
import { DEPOSITO, empresa } from "@/lib/empresa.config";
import { ticketCortesiaEscpos, ticketsVentaEscpos } from "@/lib/escpos";
import type { DatosCortesia } from "@/lib/ticketRenglones";
import { imprimirTicketPreferido } from "@/lib/imprimirTicket";
import { compartirTicketPdf } from "@/lib/ticketPdf";
import { usePuede, useSesion } from "@/components/SesionContext";
import { aplicaManual, automaticas, descripcionPromo, descuentoEspecial, esManualNxm, manualesDe, mediosParaPromo, mejorPromoConManuales, precioConManual, promosParaMedios, sugerenciaPromo, textoMedios, textoPromo, TOPE_PCT, valeConMedios, type Promo } from "@/lib/promos";
import { useAutoTicket, useDebounced, useSucursal, useEscaner } from "@/lib/hooks";
import { esDelPackSolo, MAX_PACKS, PACK, packsPosibles, sumarPacks } from "@/lib/pack";
import {
  calcularPagos, precioEn, fmtMonto, mediosDelCarrito, ES_CODIGO_NOTA, ES_CODIGO_VENTA, aplicarVales, nombreVale, nombreSucursal, pctTexto, pesos, precioMedio, soloDigitos,
  type MedioPago, type NotaCredito, type PagoEntrada, type Producto,
} from "@/lib/util";

// origen: de que stock sale la prenda. Casi siempre es el propio local; el deposito tambien puede vender con el stock de San Lorenzo.
// faltante: la prenda esta en el local pero el sistema no la tiene; al cobrar se corrige el stock (traer de otra sucursal o sumarla).
type Faltante = { modo: "traer"; desde: string } | { modo: "sin_cargar" };
// regalo: cuantas unidades de este renglon van como cortesia empresarial (sin cobrar). Las demas se cobran.
type Linea = { producto: Producto; cant: number; origen: string; faltante?: Faltante; regalo?: number; promoManual?: number };
// Cuantas se pueden vender en una linea: lo que hay en su stock, mas lo que se puede pasar de la otra sucursal (o sin tope si no estaba cargada).
const topeLinea = (l: Linea) => (l.faltante?.modo === "sin_cargar" ? 999 : (l.producto.stock[l.origen] ?? 0) + (l.faltante?.modo === "traer" ? l.producto.stock[l.faltante.desde] ?? 0 : 0));
const ORIGEN_SL = "sanlorenzo";
const claveLinea = (l: { producto: { sku: string }; origen: string }) => `${l.producto.sku}|${l.origen}`;
type Caja = { id: string; nombre: string; ventas: number; total: number };

// Hash corto del contenido de la venta: la misma clave solo vale para el mismo carrito y los mismos pagos.
const hashTexto = (t: string) => { let h = 5381; for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0; return h.toString(36); };
const ES_SKU = /^[a-z]{3}\d{6}$/i;
const SIN_LINEAS: Linea[] = [];
// La venta que se esta cargando se guarda en esta PC: si se recarga la pagina, se corta internet o se cierra sola, no se pierde.
const claveBorrador = (suc: string) => `venta-en-curso:${suc}`;
const BORRADOR_HORAS = 24;
type Borrador = {
  cuando: number; clave: string; items: Linea[]; esRegalo: boolean; vendedorId: number | null; vendedor2Id: number | null; compartida: boolean;
  medioSel: string | null; mixto: boolean; pago1: string; pago2: string; entrega1: string;
  especial: { pct: number; motivo: string; autorizo: string; curvaPlus?: boolean } | null; clienteCuenta: number | null; packs?: number;
};

// Stocks de los que puede vender un local: el deposito puede usar tambien el de San Lorenzo.
// De que stocks vende este local. Una cuenta de deposito con local asignado (ej. Depósito Zelarrayan) vende solo de ese local.
const origenesDe = (sucursal: string, fijo?: string[] | null) => (fijo?.length ? fijo : sucursal === DEPOSITO ? [DEPOSITO, ORIGEN_SL] : [sucursal]);

const etiquetaPct = (pct: number) => (pct === 0 ? "precio de lista" : `${pct > 0 ? "+" : "−"}${pctTexto(pct)}`);

export default function VentaPage() {
  const [sucursal] = useSucursal();
  const esAdmin = usePuede("admin");
  const origenFijoTxt = useSesion()?.origenStock?.join(",") ?? "";
  const origenFijo = useMemo(() => (origenFijoTxt ? origenFijoTxt.split(",") : null), [origenFijoTxt]);
  // Cortesia empresarial: prendas que no se cobran (algunas de una compra, o todas: ahi no hay venta y sale un comprobante).
  const puedeRetiro = usePuede("retiro_empresa");
  const [cortesiaPara, setCortesiaPara] = useState("");
  const [registrandoCortesia, setRegistrandoCortesia] = useState(false);
  const [ultimaCortesia, setUltimaCortesia] = useState<DatosCortesia | null>(null);
  const [autoTicket, setAutoTicket] = useAutoTicket();
  // El carrito pertenece a una sucursal: si se cambia de local, no queda nada del otro.
  const [carrito, setCarrito] = useState<{ suc: string; items: Linea[] }>({ suc: sucursal, items: [] });
  const lineas = useMemo(() => (carrito.suc === sucursal ? carrito.items : SIN_LINEAS), [carrito, sucursal]);
  const setLineas = useCallback(
    (fn: (l: Linea[]) => Linea[]) => setCarrito((c) => ({ suc: sucursal, items: fn(c.suc === sucursal ? c.items : []) })),
    [sucursal],
  );
  // Pack Regalo: cuantos van en la venta (tambien pertenecen a una sucursal) y las prendas del pack, para mostrar el stock.
  const [packsEst, setPacksEst] = useState<{ suc: string; n: number }>({ suc: sucursal, n: 0 });
  const packs = packsEst.suc === sucursal ? packsEst.n : 0;
  const ponerPacks = useCallback((n: number) => setPacksEst({ suc: sucursal, n: Math.max(0, n) }), [sucursal]);
  const [textoPacks, setTextoPacks] = useState<string | null>(null); // mientras se escribe la cantidad de packs
  const packsPedidos = useRef(0);
  const pedidoPacks = useRef(0);
  const [manual, setManual] = useState("");
  const [aviso, setAviso] = useState("");
  const [pregunta, setPregunta] = useState<Producto | null>(null); // prenda sin stock en el sistema: se pregunta si esta igual en el local
  const [sinCargar, setSinCargar] = useState<{ nombre: string; precio: string } | null>(null); // vender una prenda que no esta cargada
  const [avisoOrigen, setAvisoOrigen] = useState(""); // el deposito vendiendo con stock de San Lorenzo: se avisa (no es un error)
  const [ultimoSku, setUltimoSku] = useState<string | null>(null); // la ultima prenda escaneada se resalta en la lista
  const [notas, setNotas] = useState<NotaCredito[]>([]); // notas de credito y gift cards con las que paga (se usan en orden)
  const [codigoGift, setCodigoGift] = useState<string | null>(null); // campo abierto para escribir el codigo de una gift card
  const [saldoNota, setSaldoNota] = useState<{ codigo: string; saldo: number }[]>([]);
  const [ultima, setUltima] = useState<DatosTicket | null>(null);
  const [cobrando, setCobrando] = useState(false);
  const [aImprimir, setAImprimir] = useState(false);
  // Regalo: tildado antes de cobrar, se imprimen DOS tickets cortados (el del que compro y el de regalo, sin precios).
  const [esRegalo, setEsRegalo] = useState(false);
  const [imprimirComo, setImprimirComo] = useState<"normal" | "ambos" | "regalo">("normal");
  const [verTicket, setVerTicket] = useState(false);
  const [medios, setMedios] = useState<MedioPago[]>([]);
  const [medioSel, setMedioSel] = useState<string | null>(null);
  const [mixto, setMixto] = useState(false);
  // Pago con dos medios: primero lo que entrega el cliente (pago1) y el resto lo paga el otro medio (pago2).
  const [pago1, setPago1] = useState("efectivo");
  const [pago2, setPago2] = useState("transferencia");
  const [entrega1, setEntrega1] = useState("");
  const [recibido, setRecibido] = useState("");
  const [caja, setCaja] = useState<{ filas: Caja[]; ventas: number }>({ filas: [], ventas: 0 });
  const [version, setVersion] = useState(0);
  const [sugeridas, setSugeridas] = useState<Producto[]>([]);
  // Promos de hoy en este local (se aplican solas) y descuento especial (a mano, con motivo y quien lo autorizo).
  const [promosHoy, setPromosHoy] = useState<{ suc: string; promos: Promo[]; especial: boolean; curvaPlus: boolean }>({ suc: "", promos: [], especial: false, curvaPlus: false });
  const [formEsp, setFormEsp] = useState({ pct: "", motivo: "", autorizo: "" });
  // Venta a cuenta de un cliente mayorista (solo la caja del Deposito): se elige el cliente, se acuerda el medio y la plata queda como deuda del cliente.
  const [mayoristas, setMayoristas] = useState<{ id: number; nombre: string; vendedor: string; saldo: number; limite: number | null; nivelPrecio: string }[]>([]);
  const [clienteCuenta, setClienteCuenta] = useState<number | null>(null);
  const [autorizoCuenta, setAutorizoCuenta] = useState("");
  const [especialSel, setEspecial] = useState<{ pct: number; motivo: string; autorizo: string; curvaPlus?: boolean } | null>(null);
  // Curva Plus es solo de Deposito: si se cambia de local, no cuenta.
  const especial = especialSel?.curvaPlus && sucursal !== DEPOSITO ? null : especialSel;
  const [verEsp, setVerEsp] = useState(false);
  const [errEsp, setErrEsp] = useState("");
  const [recargaPromos, setRecargaPromos] = useState(0);
  // Vendedor (comision): los de este local primero. Es opcional (sin vendedor = el cliente se atendio solo) y se borra despues de cada venta,
  // para que la comision de una venta nunca le caiga a quien no la hizo.
  const [vend, setVend] = useState<{ suc: string; lista: Vendedor[] } | null>(null);
  const [vendedorId, setVendedorId] = useState<number | null>(null);
  // Comision compartida (mitad y mitad): se tilda y se eligen dos.
  const [compartida, setCompartida] = useState(false);
  const [vendedor2Id, setVendedor2Id] = useState<number | null>(null);
  const [verOtros, setVerOtros] = useState(false);
  const [sel, setSel] = useState(-1);
  const lineasRef = useRef<Linea[]>([]);
  // Identifica este intento de cobro: si hay que reintentarlo tras un corte, el servidor no duplica la venta.
  const claveCobro = useRef(crypto.randomUUID());

  useEffect(() => { lineasRef.current = lineas; }, [lineas]);
  useEffect(() => { packsPedidos.current = packs; }, [packs]);

  // Vuelve a pedir el stock y el precio de las prendas cargadas (pudieron venderse o mandarse a otro local mientras se cargaba la venta).
  const refrescarStock = useCallback(async (items: Linea[]) => {
    if (!items.length) return;
    const r = await obtenerProductos(items.map((l) => l.producto.sku)).catch(() => null);
    if (!r?.ok) return;
    const nuevos = new Map(r.productos.map((p) => [p.sku, p]));
    setCarrito((c) => ({ ...c, items: c.items.map((l) => ({ ...l, producto: nuevos.get(l.producto.sku) ?? l.producto })) }));
  }, []);

  const [borradorDe, setBorradorDe] = useState(""); // local del que ya se leyo la venta guardada
  const [recuperada, setRecuperada] = useState(false);
  const vendedoresGuardados = useRef<{ suc: string; v: number | null; v2: number | null; comp: boolean } | null>(null);
  useEffect(() => {
    let d: Borrador | null = null;
    try { d = JSON.parse(localStorage.getItem(claveBorrador(sucursal)) ?? "null"); } catch { d = null; }
    if ((d?.items?.length || d?.packs) && Date.now() - d.cuando < BORRADOR_HORAS * 3_600_000) {
      vendedoresGuardados.current = { suc: sucursal, v: d.vendedorId, v2: d.vendedor2Id, comp: d.compartida };
      claveCobro.current = d.clave;
      setCarrito({ suc: sucursal, items: d.items });
      setPacksEst({ suc: sucursal, n: d.packs ?? 0 });
      setVendedorId(d.vendedorId); setVendedor2Id(d.vendedor2Id); setCompartida(d.compartida);
      setEsRegalo(d.esRegalo); setMedioSel(d.medioSel); setMixto(d.mixto); setPago1(d.pago1); setPago2(d.pago2); setEntrega1(d.entrega1);
      setEspecial(d.especial); setClienteCuenta(d.clienteCuenta);
      setRecuperada(true);
      refrescarStock(d.items);
    } else setRecuperada(false);
    setBorradorDe(sucursal);
  }, [sucursal, refrescarStock]);
  useEffect(() => {
    if (borradorDe !== sucursal || carrito.suc !== sucursal) return;
    try {
      if (!carrito.items.length && !packs) return localStorage.removeItem(claveBorrador(sucursal));
      const d: Borrador = { cuando: Date.now(), clave: claveCobro.current, items: carrito.items, esRegalo, vendedorId, vendedor2Id, compartida, medioSel, mixto, pago1, pago2, entrega1, especial: especialSel, clienteCuenta, packs };
      localStorage.setItem(claveBorrador(sucursal), JSON.stringify(d));
    } catch { /* sin lugar en el navegador: se sigue vendiendo igual */ }
  }, [borradorDe, sucursal, carrito, esRegalo, vendedorId, vendedor2Id, compartida, medioSel, mixto, pago1, pago2, entrega1, especialSel, clienteCuenta, packs]);
  function empezarDeCero() {
    setLineas(() => []);
    quitarPacks();
    setRecuperada(false);
    setVendedorId(null); setVendedor2Id(null); setCompartida(false); setEsRegalo(false); setMedioSel(null); setMixto(false); setEntrega1(""); setEspecial(null); setClienteCuenta(null); setAviso("");
    claveCobro.current = crypto.randomUUID();
  }

  useEffect(() => {
    let vivo = true;
    vendedoresDeCaja(sucursal).then((r) => {
      if (!vivo || !r.ok) return;
      setVend({ suc: sucursal, lista: r.vendedores });
      const g = vendedoresGuardados.current?.suc === sucursal ? vendedoresGuardados.current : null;
      setVendedorId(g?.v ?? null);
      setVendedor2Id(g?.v2 ?? null);
      setCompartida(g?.comp ?? false);
      setVerOtros(false);
    });
    return () => { vivo = false; };
  }, [sucursal]);
  function elegirVendedor(id: number | null) {
    if (id !== null && id === vendedorId) { setVendedorId(vendedor2Id); setVendedor2Id(null); }
    else if (id !== null && id === vendedor2Id) setVendedor2Id(null);
    else if (!compartida || vendedorId === null) setVendedorId(id);
    else setVendedor2Id(id);
  }
  const vendedoresCaja = vend && vend.suc === sucursal ? vend : null;

  useEffect(() => {
    let vivo = true;
    obtenerMediosPago().then((r) => vivo && r.ok && setMedios(r.medios));
    return () => { vivo = false; };
  }, []);

  // Al elegir un cliente con precio Curva Plus (lo habitual) se aplica solo en cuanto hay prendas: el precio mayorista del cliente.
  useEffect(() => {
    if (!clienteCuenta || sucursal !== DEPOSITO) return;
    const c = mayoristas.find((x) => x.id === clienteCuenta);
    if (c && c.nivelPrecio === "curva_plus" && lineas.length > 0 && !especialSel) setEspecial({ pct: empresa.curvaPlus.pct, motivo: empresa.curvaPlus.nombre, autorizo: "", curvaPlus: true });
  }, [clienteCuenta, mayoristas, lineas.length, especialSel, sucursal]);

  useEffect(() => {
    let vivo = true;
    if (sucursal !== DEPOSITO) { setMayoristas([]); setClienteCuenta(null); return; }
    datosMayoristas().then((r) => { if (vivo) setMayoristas(r.ok ? r.clientes.filter((c) => c.activo) : []); });
    return () => { vivo = false; };
  }, [sucursal, version]);

  useEffect(() => {
    let vivo = true;
    const cargar = () => promosDeHoy(sucursal).then((r) => vivo && r.ok && setPromosHoy({ suc: sucursal, promos: r.promos, especial: r.especial, curvaPlus: r.curvaPlus }));
    cargar();
    // Las promos pueden cambiar durante el dia (la oficina las crea o las saca): se vuelven a pedir cada 2 minutos y al volver a la pestaña.
    const t = setInterval(cargar, 120_000);
    window.addEventListener("focus", cargar);
    return () => { vivo = false; clearInterval(t); window.removeEventListener("focus", cargar); };
  }, [sucursal, version, recargaPromos]);

  useEffect(() => {
    let vivo = true;
    cajaDeHoy(sucursal).then((r) => vivo && r.ok && setCaja(r.caja));
    return () => { vivo = false; };
  }, [sucursal, version]);

  // Solo se puede vender lo que hay en esta sucursal.
  const agregarProducto = useCallback((p: Producto) => {
    if (p.sku === empresa.feria.sku && !empresa.feria.locales.includes(sucursal)) return setAviso(`El ${empresa.feria.nombre} se vende solo en ${empresa.feria.locales.map(nombreSucursal).join(" o ")}.`);
    if (esDelPackSolo(p.sku)) return setAviso(`Los soquetes x3 sueltos son solo para el ${PACK.nombre}: usá el botón «${PACK.nombre}».`);
    const origenes = origenesDe(sucursal, origenFijo);
    const hayEn = (o: string) => p.stock[o] ?? 0;
    const usadas = (o: string) => lineasRef.current.filter((x) => x.producto.sku === p.sku && x.origen === o).reduce((s, x) => s + x.cant, 0);
    // Si la prenda ya esta en el carrito y ese stock tiene lugar, se suma ahi; si no, sale del primero que tenga (el deposito antes que San Lorenzo).
    const existente = lineasRef.current.find((x) => x.producto.sku === p.sku && usadas(x.origen) + 1 <= hayEn(x.origen));
    const origen = existente?.origen ?? origenes.find((o) => usadas(o) + 1 <= hayEn(o));
    if (!origen) {
      // Si ya hay una linea de esta prenda vendiendose sin stock y todavia entra, se suma ahi.
      const conFaltante = lineasRef.current.find((x) => x.producto.sku === p.sku && x.faltante && x.cant + 1 <= topeLinea(x));
      if (conFaltante) {
        setAviso("");
        setUltimoSku(claveLinea(conFaltante));
        setLineas((l) => l.map((x) => (claveLinea(x) === claveLinea(conFaltante) ? { ...x, cant: x.cant + 1 } : x)));
        return;
      }
      // El sistema no tiene mas: se pregunta si la prenda esta igual en el local (de otra sucursal o sin cargar).
      setAviso("");
      setPregunta(p);
      return;
    }
    setAviso("");
    // El aviso solo cuando el origen se eligio solo para una linea nueva (si se suma a una linea que ya estaba, no cambia).
    if (!existente) setAvisoOrigen(origen !== origenesDe(sucursal, origenFijo)[0] ? `${p.nombre}: no hay en ${nombreSucursal(sucursal)}, se descuenta del stock de ${nombreSucursal(origen)}. Si en realidad está en ${nombreSucursal(sucursal)}, cambialo en la línea ("Sale del stock de").` : "");
    setUltima(null);
    setUltimoSku(`${p.sku}|${origen}`);
    setLineas((l) => {
      const i = l.findIndex((x) => x.producto.sku === p.sku && x.origen === origen);
      if (i >= 0) return l.map((x, j) => (j === i ? { ...x, cant: x.cant + 1 } : x));
      return [...l, { producto: p, cant: 1, origen }];
    });
  }, [sucursal, origenFijo, setLineas]);

  // Botones + y − de cada renglon: no se puede pasar del stock de este local ni bajar de 1 (para sacarla esta "Quitar").
  const cambiarCantidad = useCallback((clave: string, delta: number) => {
    const f = lineasRef.current.find((x) => claveLinea(x) === clave);
    if (!f) return;
    if (delta > 0 && f.cant + 1 > topeLinea(f)) {
      if (!f.faltante) return setPregunta(f.producto);
      return setAviso(`De ${f.producto.nombre} no se pueden vender más de ${topeLinea(f)}`);
    }
    setAviso("");
    setUltimoSku(clave);
    setLineas((l) => l.map((x) => (claveLinea(x) === clave ? { ...x, cant: Math.max(1, x.cant + delta) } : x)));
  }, [setLineas]);

  // Solo el deposito: elegir de que stock sale la prenda (Deposito o San Lorenzo). Si ya hay otra linea de esa prenda con el otro stock, se juntan.
  const cambiarOrigen = useCallback((clave: string, nuevo: string) => {
    const f = lineasRef.current.find((x) => claveLinea(x) === clave);
    if (!f || f.origen === nuevo) return;
    if (f.faltante) return setAviso("Esta línea se vende sin stock en el sistema: para cambiar de dónde sale, quitala y volvé a agregarla.");
    const otra = lineasRef.current.find((x) => x.producto.sku === f.producto.sku && x.origen === nuevo);
    const total = f.cant + (otra?.cant ?? 0);
    const hay = f.producto.stock[nuevo] ?? 0;
    if (total > hay) return setAviso(`De ${f.producto.nombre} solo hay ${hay} en ${nombreSucursal(nuevo)}`);
    setAviso("");
    setAvisoOrigen(nuevo !== sucursal ? `${f.producto.nombre}: se descuenta del stock de ${nombreSucursal(nuevo)}.` : "");
    setUltimoSku(`${f.producto.sku}|${nuevo}`);
    setLineas((l) => otra
      ? l.filter((x) => claveLinea(x) !== clave).map((x) => (claveLinea(x) === claveLinea(otra) ? { ...x, cant: total } : x))
      : l.map((x) => (claveLinea(x) === clave ? { ...x, origen: nuevo } : x)));
  }, [sucursal, setLineas]);

  // Respuesta a la pregunta: la prenda esta en el local. Se agrega (o se suma) en la linea del propio stock, marcada para corregir al cobrar.
  const elegirFaltante = useCallback((p: Producto, f: Faltante) => {
    const origen = origenesDe(sucursal, origenFijo)[0];
    setPregunta(null);
    setAviso("");
    setUltima(null);
    setUltimoSku(`${p.sku}|${origen}`);
    setLineas((l) => {
      const i = l.findIndex((x) => x.producto.sku === p.sku && x.origen === origen);
      if (i >= 0) return l.map((x, j) => (j === i ? { ...x, cant: x.cant + 1, faltante: f } : x));
      return [...l, { producto: p, cant: 1, origen, faltante: f }];
    });
  }, [sucursal, origenFijo, setLineas]);

  async function agregarSinCargar() {
    if (!sinCargar) return;
    const precio = parseInt(sinCargar.precio) || 0;
    if (sinCargar.nombre.trim().length < 3) return setAviso("Escribí el nombre de la prenda");
    if (precio <= 0) return setAviso("Escribí el precio de lista (el de transferencia)");
    const r = await productoSinCargar(sinCargar.nombre, precio);
    if (!r.ok) return setAviso(r.motivo);
    setSinCargar(null);
    // Si resulta que ya estaba cargada y tiene stock aca, se vende normal; si no, sin stock (se suma al cobrar).
    const p = r.producto;
    if (origenesDe(sucursal, origenFijo).some((o) => (p.stock[o] ?? 0) > 0)) agregarProducto(p);
    else elegirFaltante(p, { modo: "sin_cargar" });
  }

  async function agregarFeria() {
    const r = await obtenerProducto(empresa.feria.sku);
    if (!r.ok) return setAviso(`No está cargado el ${empresa.feria.nombre}. Avisá a la oficina.`);
    agregarProducto(r.producto);
  }

  const agregar = useCallback(async (codigo: string) => {
    const texto = codigo.trim();
    if (!texto) return;
    if (ES_CODIGO_VENTA.test(texto)) return setAviso("Ese es el ticket de una venta. Para devolver prendas usá «Devolución».");
    if (ES_CODIGO_NOTA.test(texto)) {
      const n = await obtenerNota(texto);
      if (!n.ok) return setAviso(n.motivo);
      if (n.nota.estado === "usada") return setAviso(`La ${nombreVale(n.nota.codigo).toLowerCase()} ${n.nota.codigo} no tiene saldo`);
      setAviso("");
      setUltima(null);
      setSaldoNota([]);
      setCodigoGift(null);
      setNotas((l) => (l.some((x) => x.codigo === n.nota.codigo) ? l : [...l, n.nota]));
      return;
    }
    const r = await obtenerProducto(texto);
    if (!r.ok) return setAviso(r.motivo);
    agregarProducto(r.producto);
  }, [agregarProducto]);

  // Sugerencias por nombre: solo prendas con stock en este local, las que mas tienen arriba.
  const dManual = useDebounced(manual, 200);
  const consulta = dManual.trim().length >= 2 && ![ES_SKU, ES_CODIGO_NOTA, ES_CODIGO_VENTA].some((r) => r.test(dManual.trim())) ? dManual : "";
  const stockTotal = useCallback((p: Producto) => origenesDe(sucursal, origenFijo).reduce((s, o) => s + (p.stock[o] ?? 0), 0), [sucursal, origenFijo]);
  const ordenar = useCallback((ps: Producto[]) => [...ps].sort((a, b) => stockTotal(b) - stockTotal(a)).slice(0, 8), [stockTotal]);
  useEffect(() => {
    if (!consulta) return;
    let vivo = true;
    // Primero las que tienen stock aca; si no hay ninguna, todas (la prenda puede estar en el local aunque el sistema no la tenga).
    buscarProductos({ q: consulta, sucursalConStock: origenesDe(sucursal, origenFijo).join(",") }).then(async (r) => {
      if (!vivo || !r.ok) return;
      if (r.productos.length) return setSugeridas(ordenar(r.productos));
      const t = await buscarProductos({ q: consulta });
      if (vivo && t.ok) setSugeridas(t.productos.slice(0, 8));
    });
    return () => { vivo = false; };
  }, [consulta, sucursal, origenFijo, ordenar]);
  const lista = consulta ? sugeridas.filter((p) => !esDelPackSolo(p.sku)) : [];

  // Pack Regalo: se vende en los locales. Antes de agregarlo se mira que alcancen la remera, el boxer y las medias.
  const origenPack = origenesDe(sucursal, origenFijo)[0];
  const hayPack = PACK.locales.includes(origenPack);
  // Deja `n` packs en la venta (se puede escribir la cantidad o usar + y −). Si no alcanza el stock, deja los que se pueden armar.
  // Con toques o teclas seguidos solo vale el ultimo pedido (las respuestas viejas se descartan).
  async function pedirPacks(n: number) {
    const pedido = ++pedidoPacks.current;
    packsPedidos.current = n;
    const r = await obtenerProductos([PACK.remera, PACK.boxer, PACK.porcion, PACK.docena]).catch(() => null);
    if (pedido !== pedidoPacks.current) return;
    if (!r?.ok) { packsPedidos.current = packs; return setAviso("No se pudo consultar el stock del pack. Probá de nuevo."); }
    const hay = (sku: string) => r.productos.find((p) => p.sku === sku)?.stock[origenPack] ?? 0;
    // Lo que ya esta cargado suelto en esta venta no se puede usar dos veces.
    const suelto = (sku: string) => lineasRef.current.filter((l) => l.producto.sku === sku && l.origen === origenPack).reduce((s, l) => s + l.cant, 0);
    const h = { remera: hay(PACK.remera) - suelto(PACK.remera), boxer: hay(PACK.boxer) - suelto(PACK.boxer), porciones: hay(PACK.porcion), docenas: hay(PACK.docena) - suelto(PACK.docena) };
    const posibles = Math.min(packsPosibles(h), MAX_PACKS);
    const quedan = Math.min(n, posibles);
    if (quedan < n) {
      const falta = posibles === MAX_PACKS ? "" : h.remera <= posibles ? ": no alcanzan las remeras" : h.boxer <= posibles ? ": no alcanzan los bóxer" : ": no alcanzan las medias";
      setAviso(posibles === 0 ? `No se puede armar el ${PACK.nombre}${falta} en ${nombreSucursal(origenPack)}.` : `En esta venta se pueden poner hasta ${posibles} packs${falta}.`);
    } else setAviso("");
    packsPedidos.current = quedan;
    if (!quedan) return ponerPacks(0);
    setUltima(null);
    ponerPacks(quedan);
    // Solo efectivo: se deja elegido y se limpia lo que no va con un pack.
    setMedioSel("efectivo"); setMixto(false); setEntrega1(""); setNotas([]); setCodigoGift(null); setClienteCuenta(null);
  }
  // + y −: parten del ultimo pedido, asi varios toques rapidos suman todos.
  const sumarPack = (delta: number) => pedirPacks(Math.max(1, Math.max(packsPedidos.current, 0) + delta));
  function quitarPacks() { pedidoPacks.current++; packsPedidos.current = 0; setTextoPacks(null); ponerPacks(0); }

  // Con un pack en la venta no corren gift cards ni notas (se paga solo en efectivo).
  // La feria tambien se paga solo en efectivo (toda la compra).
  const hayFeria = lineas.some((l) => l.producto.sku === empresa.feria.sku);
  const soloEfvo = packs > 0 || hayFeria;
  const soloEfvoDe = packs > 0 ? PACK.nombre : empresa.feria.nombre;
  useEffect(() => {
    if (!soloEfvo) return;
    setMixto(false);
    setMedioSel((m) => (m === "efectivo" ? m : "efectivo"));
    if (!notas.length) return;
    setNotas([]);
    setCodigoGift(null);
    setAviso(`${soloEfvoDe === PACK.nombre ? `El ${PACK.nombre}` : "El producto de feria"} se paga solo en efectivo: en esta venta no se puede usar gift card ni nota de crédito.`);
  }, [soloEfvo, soloEfvoDe, notas.length]);

  async function confirmar() {
    const t = manual.trim();
    if (!t) return;
    setManual("");
    setSel(-1);
    if (sel >= 0 && lista[sel]) return agregarProducto(lista[sel]);
    // SKU, nota de credito o ticket escaneados con el cursor en el buscador: se tratan igual que escaneados fuera (no se buscan como nombre).
    if (ES_SKU.test(t) || ES_CODIGO_NOTA.test(t) || ES_CODIGO_VENTA.test(t)) return agregar(t);
    const r = await buscarProductos({ q: t, sucursalConStock: origenesDe(sucursal, origenFijo).join(",") });
    const primero = r.ok ? ordenar(r.productos)[0] : undefined;
    if (primero) return agregarProducto(primero);
    const todas = await buscarProductos({ q: t });
    if (todas.ok && todas.productos[0]) return agregarProducto(todas.productos[0]);
    setAviso(`No hay ninguna prenda cargada que coincida con "${t}". Si no está cargada, tocá «Vender una prenda que no está cargada» (debajo del buscador).`);
    setSinCargar({ nombre: t, precio: "" });
  }

  function teclaBuscador(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown" && lista.length) {
      e.preventDefault();
      setSel((s) => Math.min(s + 1, lista.length - 1));
    } else if (e.key === "ArrowUp" && lista.length) {
      e.preventDefault();
      setSel((s) => Math.max(s - 1, -1));
    } else if (e.key === "Escape") {
      setManual("");
      setSel(-1);
    }
  }

  useEscaner(agregar);

  // Lo que se cobra: cada renglon menos lo que va de regalo (mismo orden que `lineas`, puede quedar en 0).
  // Cada renglon con el precio que se cobra segun de donde sale la prenda (si ahi todavia no reetiquetaron, el viejo).
  const conPrecio = useMemo(() => lineas.map((l) => ({ ...l, producto: precioEn(l.producto, l.origen) })), [lineas]);
  const pagas = useMemo(() => conPrecio.map((l) => ({ ...l, cant: l.cant - Math.min(l.regalo ?? 0, l.cant) })), [conPrecio]);
  const regalosCarrito = lineas.filter((l) => (l.regalo ?? 0) > 0).map((l) => ({ sku: l.producto.sku, cant: Math.min(l.regalo!, l.cant), origen: l.origen }));
  const unidadesRegalo = regalosCarrito.reduce((s, g) => s + g.cant, 0);
  const soloCortesia = lineas.length > 0 && unidadesRegalo > 0 && pagas.every((l) => l.cant === 0) && !packs;
  const hayCarrito = lineas.length > 0 || packs > 0;
  const cantidadTotal = pagas.reduce((s, f) => s + f.cant, 0);
  // Promo: la mejor de las de hoy (no se acumulan). El descuento especial la reemplaza. Al cobrar, el servidor recalcula todo.
  const idsElegidos = mixto ? ((parseInt(entrega1) || 0) > 0 ? [pago1, pago2] : []) : medioSel ? [medioSel] : [];
  const promos = promosHoy.suc === sucursal ? promosHoy.promos : [];
  const autos = automaticas(promos);
  // Promo "a mano": el vendedor la toco en la fila de la prenda (solo para productos de esa promo). Cuenta si vale con el medio elegido y no hay descuento especial.
  const manualPromo = (l: Linea) => (!especial && l.promoManual && !l.producto.preciosMedio
    ? promos.find((p) => p.id === l.promoManual && aplicaManual(p, l.producto) && valeConMedios(p, idsElegidos)) ?? null : null);
  const precioEf = (l: Linea) => { const m = manualPromo(l); return m ? precioConManual(m, l.producto.precio) : l.producto.precio; };
  const subtotal = pagas.reduce((s, f) => s + precioEf(f) * f.cant, 0);
  // Las promos NxM a mano no cambian el precio: cuentan solo las prendas marcadas (manualId). Las de % o precio fijo salen de las automaticas (cant 0).
  const itemsPromo = pagas.map((l) => { const m = manualPromo(l); const nxm = !!m && esManualNxm(m); return { tipo: l.producto.tipo, sku: l.producto.sku, precio: precioEf(l), cant: m && !nxm ? 0 : l.cant, manualId: nxm ? m!.id : null }; });
  // Promos que valen solo con ciertos medios de pago (ej. solo credito): cuentan unicamente si TODO el pago va con esos medios.
  // Si la nota de credito cubre todo, el sistema completa con transferencia (ver `pagos` mas abajo): se calcula igual que en el servidor.
  const idsPago = (n: number) => (notas.length && n > 0 && aplicarVales(n, notas).resto === 0 ? ["transferencia"] : idsElegidos);
  const conNxmManual = promos.filter((p) => !p.manual || esManualNxm(p));
  const auto1 = mejorPromoConManuales(promosParaMedios(conNxmManual, idsElegidos), itemsPromo);
  const auto = mejorPromoConManuales(promosParaMedios(conNxmManual, idsPago(subtotal - auto1.descuento)), itemsPromo);
  // La mejor promo de todas (sin mirar el medio): si es una que exige otro medio de pago, se le avisa al cajero.
  const mejorSinMedio = mejorPromoConManuales(conNxmManual, itemsPromo);
  const promoPorOtroMedio = !especial && mejorSinMedio.promo && mejorSinMedio.promo.medios.length > 0 && mejorSinMedio.descuento > auto.descuento ? mejorSinMedio : null;
  const descuento = especial ? descuentoEspecial(subtotal, especial.pct) : auto.descuento;
  const nombrePromo = especial?.curvaPlus ? `${empresa.curvaPlus.nombre} (${especial.pct}%)` : especial ? `Descuento especial (${especial.pct}%)` : auto.promo ? `Promo${auto.promo.manual ? " a mano" : ""} ${auto.promo.nombre}` : "";
  const neto = subtotal - descuento;
  const sugerencia = !especial && lineas.length > 0 ? sugerenciaPromo(promosParaMedios(autos, idsElegidos), itemsPromo, auto.descuento) : null;
  // Si la promo que se aplica no lleva el descuento de efectivo (feria, mayorista), los medios con descuento pasan a 0%: se paga el precio de la promo.
  // Productos unicos (efectivo cargado a mano): cada medio toma el % que da el carrito, igual que en el servidor.
  const sinDescEfvo = (!especial && !!auto.promo && !auto.promo.descuentoEfectivo) || pagas.some((l) => { const m = manualPromo(l); return !!m && !esManualNxm(m) && !m.descuentoEfectivo; });
  const mediosVenta = sinDescEfvo ? mediosParaPromo(medios, { descuentoEfectivo: false })
    : mediosDelCarrito(medios, pagas.map((l) => ({ precio: precioEf(l), preciosMedio: l.producto.preciosMedio, cant: l.cant })));
  const promoAplicada = especial ? null : auto.promo;
  // Cuanto sale si se paga TODO con ese medio. Las promos que valen solo con ciertos medios (ej. solo efectivo) ya cuentan en el boton,
  // aunque todavia no se haya tocado el medio. Con descuento especial, notas, cuenta o promos a mano se deja el calculo de siempre (null).
  const montoSiPaga = (m: { id: string; ajustePct: number }) => {
    if (especial || notas.length || cliente || pagas.some((l) => manualPromo(l))) return null;
    const a = mejorPromoConManuales(promosParaMedios(conNxmManual, [m.id]), itemsPromo);
    const sinDesc = !!a.promo && !a.promo.descuentoEfectivo;
    const lista = sinDesc ? mediosParaPromo(medios, { descuentoEfectivo: false }) : mediosDelCarrito(medios, pagas.map((l) => ({ precio: precioEf(l), preciosMedio: l.producto.preciosMedio, cant: l.cant })));
    return { monto: precioMedio(subtotal - a.descuento, lista.find((x) => x.id === m.id)?.ajustePct ?? m.ajustePct), conPromo: a.descuento > 0 };
  };

  // Pagos: un solo medio (paga todo) o dos (el primero entrega un monto y el segundo paga lo que falta).
  const entrega1Num = parseInt(entrega1) || 0;
  // Notas de credito y gift cards: entran primero (cada una cubre lo que alcance) y el resto se paga con un medio normal.
  const { usos, resto: restoLista } = aplicarVales(neto, notas);
  const usados = usos.filter((u) => u.monto > 0);
  const mediosVale: MedioPago[] = usados.map((u) => ({ id: `nota:${u.codigo}`, nombre: `${nombreVale(u.codigo)} ${u.codigo}`, ajustePct: u.ajustePct }));
  const pagosVale: PagoEntrada[] = usados.map((u) => ({ medioId: `nota:${u.codigo}`, monto: u.monto }));
  const pagosBase: PagoEntrada[] = mixto
    ? entrega1Num > 0 ? [{ medioId: pago1, monto: entrega1Num }, { medioId: pago2, monto: null }] : []
    : medioSel ? [{ medioId: medioSel, monto: null }] : [];
  const pagos: PagoEntrada[] = !pagosVale.length ? pagosBase
    : restoLista === 0 ? [...pagosVale, { medioId: "transferencia", monto: null }]
    : pagosBase.length ? [...pagosVale, ...pagosBase] : [];
  // Con packs: lo demas se calcula como siempre (en efectivo) y los packs se suman a precio fijo, igual que en el servidor.
  const calcResto = pagos.length && (!packs || lineas.length) ? calcularPagos(neto, [...mediosVenta, ...mediosVale], pagos) : null;
  const pctEfectivo = medios.find((m) => m.id === "efectivo")?.ajustePct ?? 0;
  const calc: typeof calcResto = !packs ? calcResto
    : !pagos.length || (calcResto && !calcResto.ok) ? calcResto
    : ((p) => ({ ok: true as const, pagos: p, total: p.reduce((t, x) => t + x.monto, 0) }))(sumarPacks(calcResto?.ok ? calcResto.pagos : [], packs, pctEfectivo));
  const otroDe = (id: string) => (id === "efectivo" ? "transferencia" : id === "transferencia" ? "efectivo" : "transferencia");
  function elegirPago1(id: string) {
    setPago1(id);
    if (id === pago2) setPago2(otroDe(id));
    setRecibido("");
  }

  // Vuelto: si hay una parte en efectivo, el cajero escribe cuanto entrega el cliente.
  const cliente = clienteCuenta ? mayoristas.find((c) => c.id === clienteCuenta) ?? null : null;
  const superaLimite = !!cliente && cliente.limite !== null && cliente.saldo + neto > cliente.limite;
  const pagoEfectivo = !cliente && calc && calc.ok ? calc.pagos.find((p) => p.medioId === "efectivo") : undefined;
  const recibidoNum = parseInt(recibido) || 0;
  const vuelto = pagoEfectivo && recibidoNum > 0 ? recibidoNum - pagoEfectivo.monto : null;
  const billetes = pagoEfectivo
    ? [...new Set([1000, 5000, 10000, 20000].map((u) => Math.ceil(pagoEfectivo.monto / u) * u))].filter((x) => x > pagoEfectivo.monto).slice(0, 4)
    : [];

  // Todo el carrito como cortesia: no es una venta (no toca la caja); sale del stock y se imprime un comprobante.
  async function registrarCortesia() {
    if (registrandoCortesia || cortesiaPara.trim().length < 3) return;
    setRegistrandoCortesia(true);
    const r = await retiroEmpresaAccion(sucursal, regalosCarrito, cortesiaPara);
    setRegistrandoCortesia(false);
    if (!r.ok) return setAviso(r.motivo);
    const datos: DatosCortesia = { fecha: r.retiro.fecha, sucursal, items: r.retiro.items };
    setUltima(null);
    setUltimaCortesia(datos);
    setLineas(() => []);
    setCortesiaPara("");
    setEspecial(null);
    setAviso(`Cortesía empresarial registrada: ${r.retiro.unidades} ${r.retiro.unidades === 1 ? "prenda" : "prendas"} (${pesos(r.retiro.valorLista)} a precio de lista). No se cobró nada y no cuenta como venta.`);
    setVersion((v) => v + 1);
    imprimirTicketPreferido(() => ticketCortesiaEscpos(datos)).then((m) => m && setAviso(m));
  }

  async function cobrar() {
    if (cobrando || !calc || !calc.ok) return;
    if (vuelto !== null && vuelto < 0) return setAviso(`El cliente entrega menos de lo que falta en efectivo (${pesos(pagoEfectivo!.monto)})`);
    if (soloEfvo && (cliente || notas.length || medioSel !== "efectivo" || mixto)) return setAviso(`${packs > 0 ? `El ${PACK.nombre}` : "El producto de feria"} se paga solo en efectivo.`);
    if (cliente && notas.length) return setAviso("Una venta a cuenta no se paga con nota de crédito ni gift card: quitalas o elegí «venta normal».");
    if (cliente && superaLimite && autorizoCuenta.trim().length < 2) return setAviso(`${cliente.nombre} se pasa de su límite de deuda: anotá quién lo autorizó (su vendedor o Tomás).`);
    if (compartida && !clienteCuenta && vendedorId !== null && vendedor2Id === null) return setAviso("Marcaste comisión compartida: elegí el segundo vendedor o destildala.");
    const segundo = compartida && !clienteCuenta ? vendedor2Id : null;
    setCobrando(true);
    const cobradas = pagas.filter((l) => l.cant > 0);
    const r = await cobrarVenta(sucursal, cobradas.map((l) => ({ sku: l.producto.sku, cant: l.cant, origen: l.origen, faltante: l.faltante ?? null, promoManualId: manualPromo(l)?.id ?? null })), pagos, `${claveCobro.current}-${hashTexto(JSON.stringify([sucursal, cobradas.map((l) => [l.producto.sku, l.cant, l.origen, l.faltante ?? null, manualPromo(l)?.id ?? null]), pagos, especial, calc.total, regalosCarrito, vendedorId, segundo, packs]))}`, especial, calc.total, regalosCarrito, vendedorId, cliente && medioSel ? { clienteId: cliente.id, medio: medioSel, autorizo: superaLimite ? autorizoCuenta.trim() : undefined } : null, segundo, packs).catch(() => null);
    setCobrando(false);
    if (!r) return setAviso("No hubo respuesta del sistema. Lo cargado quedó guardado en esta PC: recargá la página (F5), mirá en «Ventas» que no figure ya y tocá Cobrar de nuevo.");
    // Si fallo (por ejemplo, cambiaron las promos), se vuelven a pedir: la pantalla muestra el total nuevo.
    if (!r.ok) { setRecargaPromos((x) => x + 1); refrescarStock(lineas); return setAviso(r.motivo); }
    claveCobro.current = crypto.randomUUID();
    vendedoresGuardados.current = null;
    setRecuperada(false);
    const saldos = usos.filter((u) => u.saldo - u.monto > 0 && u.monto > 0).map((u) => ({ codigo: u.codigo, saldo: u.saldo - u.monto }));
    setSaldoNota(saldos);
    setNotas([]);
    setCodigoGift(null);
    setUltimaCortesia(null);
    // Ticket de regalo: la compra se marca para que tenga 30 dias de cambio (y el ticket de regalo lo diga). Si no se pudo marcar, sale el ticket normal.
    let plazoRegalo: number | undefined;
    let comoImprimir: "normal" | "ambos" = "normal";
    if (esRegalo) {
      const g = await marcarRegaloAccion(r.venta.codigo);
      if (g.ok) { plazoRegalo = g.dias; comoImprimir = "ambos"; } else setAviso(`No se pudo marcar el regalo (${g.motivo}): se imprime el ticket normal.`);
    }
    if (cliente) setAviso(`Venta a cuenta registrada: ${pesos(r.venta.total)} (${medioSel === "efectivo" ? "efectivo" : "transferencia"} acordado) quedan en la cuenta de ${cliente.nombre}. No entró plata a la caja.`);
    setClienteCuenta(null);
    setAutorizoCuenta("");
    setVendedorId(null);
    setVendedor2Id(null);
    setCompartida(false);
    setUltima({ ...r.venta, sucursal, plazoRegalo, saldos: saldos.length ? saldos : undefined, recibido: pagoEfectivo && recibidoNum >= pagoEfectivo.monto ? recibidoNum : undefined });
    setImprimirComo(comoImprimir);
    setEsRegalo(false);
    if (autoTicket) setAImprimir(true);
    if (!esRegalo || comoImprimir === "ambos") { if (!cliente) setAviso(""); }
    setLineas(() => []);
    quitarPacks();
    setEspecial(null);
    setFormEsp({ pct: "", motivo: "", autorizo: "" });
    setVerEsp(false);
    setMedioSel(null);
    setMixto(false);
    setEntrega1("");
    setRecibido("");
    setVersion((v) => v + 1);
  }

  // Imprime un ticket de regalo (solo o junto al normal): antes marca la compra para que tenga 30 dias de cambio, y el ticket lo dice.
  async function imprimirConRegalo(como: "regalo" | "ambos") {
    if (!ultima) return;
    const g = await marcarRegaloAccion(ultima.codigo);
    if (!g.ok) return setAviso(g.motivo);
    setUltima((u) => (u ? { ...u, plazoRegalo: g.dias } : u));
    setImprimirComo(como);
    setAImprimir(true);
  }

  useEffect(() => {
    if (!aImprimir) return;
    const t = setTimeout(() => {
      setAImprimir(false);
      if (ultima) {
        const construir = imprimirComo === "regalo" ? () => ticketsVentaEscpos({ ...ultima, regalo: true, recibido: undefined }, false) : () => ticketsVentaEscpos(ultima, imprimirComo === "ambos");
        imprimirTicketPreferido(construir).then((m) => m && setAviso(m));
      }
    }, 100);
    return () => clearTimeout(t);
  }, [aImprimir, ultima, imprimirComo]);

  // Las notas de credito no son plata que entra a la caja: se muestran aparte y no suman al total cobrado.
  const filasCaja = caja.filas.filter((c) => c.id !== "nota_credito");
  const notasCaja = caja.filas.find((c) => c.id === "nota_credito");
  const totalCaja = filasCaja.reduce((s, c) => s + c.total, 0);
  const textoCobrar = !hayCarrito ? "Cobrar"
    : !calc ? (mixto ? "Escribí cuánto entrega el cliente" : "Elegí cómo paga")
    : !calc.ok ? "Completá el pago"
    : cliente ? `Registrar ${pesos(calc.total)} a cuenta de ${cliente.nombre} · ${calc.pagos[0].nombre} acordado`
    : `Cobrar ${pesos(calc.total)} · ${calc.pagos.map((p) => p.nombre).join(" + ")}`;

  function aplicarEspecial(e: React.FormEvent) {
    e.preventDefault();
    const pct = Number(formEsp.pct.replace(",", "."));
    if (!(pct >= 1 && pct <= TOPE_PCT)) return setErrEsp(`El descuento especial tiene que ser de 1% a ${TOPE_PCT}%`);
    if (formEsp.motivo.trim().length < 5) return setErrEsp("Escribí el motivo del descuento especial");
    if (formEsp.autorizo.trim().length < 2) return setErrEsp("Escribí quién lo autorizó");
    const d = descuentoEspecial(subtotal, pct);
    if (auto.promo && d <= auto.descuento) {
      return setErrEsp(`La promo ${textoPromo(auto.promo)} ya le descuenta ${pesos(auto.descuento)} y tu ${pct}% serían ${pesos(d)}: conviene dejar la promo.`);
    }
    setErrEsp("");
    setEspecial({ pct, motivo: formEsp.motivo.trim(), autorizo: formEsp.autorizo.trim() });
    setVerEsp(false);
  }

  return (
    <>
      <h1>Venta · {nombreSucursal(sucursal)}</h1>
      {autos.length > 0 && (
        <p className="alerta no-print" style={{ margin: "-4px 0 12px" }}>
          <strong>Promos de hoy:</strong> {autos.map((p) => `${descripcionPromo(p)} (hasta el ${p.hasta.slice(8, 10)}/${p.hasta.slice(5, 7)})`).join(" · ")}. Se aplican solas al escanear.
        </p>
      )}
      {promos.some((p) => p.manual) && (
        <p className="alerta no-print" style={{ margin: "-4px 0 12px" }}>
          <strong>Promos a mano:</strong> {promos.filter((p) => p.manual).map((p) => p.skus.length ? `${p.nombre} (${p.productos?.slice(0, 2).join(", ") ?? ""}${(p.productos?.length ?? 0) > 2 ? "…" : ""})` : p.nombre).join(" · ")}. Aparecen en la fila de la prenda: tocá «Aplicar» solo en las que corresponden.
        </p>
      )}
      <div className="no-print" style={{ marginBottom: 12 }}>
        <form className="fila" onSubmit={(e) => { e.preventDefault(); confirmar(); }}>
          <input type="text" value={manual} autoComplete="off" autoFocus
            onChange={(e) => { setManual(e.target.value); setSel(-1); }} onKeyDown={teclaBuscador}
            placeholder="Escaneá una prenda, o escribí el nombre o el SKU" style={{ flex: 1, minWidth: 200 }} />
          <button type="submit">Agregar</button>
        </form>
        {lista.length > 0 && (
          <div className="sugerencias" role="listbox" aria-label="Prendas con stock en este local">
            {lista.map((p, i) => (
              <button key={p.sku} role="option" aria-selected={i === sel} className={i === sel ? "sel" : ""}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { agregarProducto(p); setManual(""); setSel(-1); }}>
                <span>{p.nombre} <small>· {p.sku}</small></span>
                <span><strong>{pesos(precioEn(p, origenesDe(sucursal, origenFijo)[0]).precio)}</strong> <small>{p.sku === empresa.feria.sku ? "sin límite" : sucursal === DEPOSITO ? origenesDe(sucursal, origenFijo).map((o) => `${p.stock[o] ?? 0} en ${nombreSucursal(o)}`).join(" · ") : `${p.stock[sucursal] ?? 0} acá`}</small></span>
              </button>
            ))}
          </div>
        )}
        {!sinCargar ? (
          <button type="button" className="chico" style={{ margin: "8px 0 0" }} onClick={() => { setSinCargar({ nombre: "", precio: "" }); setAviso(""); }}>Vender una prenda que no está cargada</button>
        ) : (
          <form className="fila tarjeta" style={{ gap: 8, marginTop: 8, flexWrap: "wrap", padding: 10 }} onSubmit={(e) => { e.preventDefault(); agregarSinCargar(); }}>
            <strong style={{ width: "100%" }}>Prenda que no está cargada</strong>
            <input type="text" value={sinCargar.nombre} autoFocus placeholder="Nombre (ej: remera basquet negra)" maxLength={120}
              onChange={(e) => setSinCargar({ ...sinCargar, nombre: e.target.value })} style={{ flex: 2, minWidth: 180 }} />
            <input type="text" inputMode="numeric" value={fmtMonto(sinCargar.precio)} placeholder="Precio de lista"
              onChange={(e) => setSinCargar({ ...sinCargar, precio: soloDigitos(e.target.value) })} style={{ flex: 1, minWidth: 120 }} />
            <button type="submit" className="principal">Agregar a la venta</button>
            <button type="button" className="chico" onClick={() => setSinCargar(null)}>Cancelar</button>
            <p className="aviso" style={{ width: "100%", margin: 0 }}>Se crea la prenda en el sistema (con código propio) y al cobrar se suma al stock de este local. Queda registrado para la oficina. El precio es el de lista (transferencia); efectivo y tarjeta se calculan como siempre.</p>
          </form>
        )}
      </div>
      {hayPack && (
        <div className="no-print" style={{ margin: "0 0 12px" }}>
          <button type="button" className="principal" style={{ fontSize: 16 }} onClick={() => sumarPack(1)}>🎁 {PACK.nombre} · {pesos(PACK.precio)}</button>
          <span className="aviso" style={{ marginLeft: 8 }}>Remera + bóxer + 3 pares · solo efectivo</span>
        </div>
      )}
      {empresa.feria.locales.includes(sucursal) && (
        <div className="no-print" style={{ margin: "0 0 12px" }}>
          <button type="button" style={{ fontSize: 16 }} onClick={agregarFeria}>🎪 {empresa.feria.nombre} · {pesos(empresa.feria.precio)}</button>
          <span className="aviso" style={{ marginLeft: 8 }}>cada toque suma 1 · {empresa.feria.tanda} por {pesos(empresa.feria.precioTanda)} · solo efectivo · sin cambio</span>
        </div>
      )}
      {recuperada && hayCarrito && (
        <p className="alerta no-print" role="status" style={{ margin: "0 0 12px", fontSize: 15 }}>
          Se recuperó la venta que estaba cargada en esta PC. <button type="button" className="chico" onClick={() => { if (confirm("¿Borrar todo lo cargado y empezar de cero?")) empezarDeCero(); }}>Empezar de cero</button>
        </p>
      )}
      {aviso && <p className="alerta mala no-print" role="alert" style={{ margin: "0 0 12px", fontSize: 16 }}>{aviso}</p>}
      {pregunta && (
        <div className="alerta no-print" role="alertdialog" style={{ margin: "0 0 12px", fontSize: 16, background: "#fff3c4", color: "#000", border: "1px solid #e0b100" }}>
          <strong>{pregunta.nombre}</strong> ({pesos(pregunta.precio)}): el sistema no tiene {lineas.some((l) => l.producto.sku === pregunta.sku) ? "más " : ""}en {origenesDe(sucursal, origenFijo).map(nombreSucursal).join(" ni en ")}. ¿La tenés igual acá?
          <div className="fila" style={{ gap: 8, marginTop: 10, flexWrap: "wrap" }}>
            {empresa.sucursales.filter((s) => !origenesDe(sucursal, origenFijo).includes(s.id) && (pregunta.stock[s.id] ?? 0) > 0).map((s) => (
              <button key={s.id} className="principal" onClick={() => elegirFaltante(pregunta, { modo: "traer", desde: s.id })}>
                Sí: el sistema la tiene en {s.nombre} ({pregunta.stock[s.id]}), pasarla acá
              </button>
            ))}
            <button className="principal" onClick={() => elegirFaltante(pregunta, { modo: "sin_cargar" })}>Sí: no estaba cargada, sumarla y vender</button>
            <button className="chico" onClick={() => setPregunta(null)}>No, cancelar</button>
          </div>
          <p style={{ margin: "8px 0 0", fontSize: 13 }}>El stock se corrige al cobrar y queda registrado para la oficina (informe de control).</p>
        </div>
      )}
      {avisoOrigen && lineas.some((l) => l.origen !== origenesDe(sucursal, origenFijo)[0]) && <p className="alerta no-print" role="status" style={{ margin: "0 0 12px", fontSize: 15, background: "#fff3c4", color: "#000", border: "1px solid #e0b100" }}>{avisoOrigen}</p>}

      <div className="tarjeta no-print">
        {packs > 0 && (
          <div className="vuelto" style={{ marginBottom: lineas.length ? 12 : 0 }}>
            <div className="fila" style={{ justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: 17 }}><strong>🎁 {PACK.nombre}</strong><br /><span className="aviso">Meté en la bolsita: 1 remera oversize lisa, 1 bóxer y 3 pares de soquetes · solo se cambia la remera</span></span>
              <span className="fila" style={{ gap: 6, whiteSpace: "nowrap" }}>
                <span>Cantidad:</span>
                <button className="chico" onClick={() => sumarPack(-1)} disabled={packs <= 1} aria-label="Un pack menos">−</button>
                <input type="text" inputMode="numeric" aria-label="Cantidad de packs" value={textoPacks ?? String(packs)} style={{ width: 64, textAlign: "center", fontSize: 20, fontWeight: 700 }}
                  onFocus={(e) => e.target.select()}
                  onChange={(e) => { const t = soloDigitos(e.target.value).slice(0, 2); setTextoPacks(t); const n = parseInt(t); if (n > 0) pedirPacks(n).then(() => setTextoPacks((x) => (x === t ? null : x))); }}
                  onBlur={() => setTextoPacks(null)} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />
                <button className="chico" onClick={() => sumarPack(1)} aria-label="Un pack más">+</button>
                <strong style={{ fontSize: 18, marginLeft: 8 }}>{pesos(packs * PACK.precio)}</strong>
                <button className="chico" onClick={quitarPacks}>Quitar</button>
              </span>
            </div>
          </div>
        )}
        {lineas.length === 0 ? (
          packs > 0 ? null : <p className="aviso">Escaneá una prenda para empezar. Solo se pueden vender prendas que están en {origenesDe(sucursal, origenFijo).map(nombreSucursal).join(" o ")}.</p>
        ) : (
          <div style={{ overflowX: "auto" }}>
          <table className="carrito">
            <thead><tr><th></th><th>Prenda</th><th className="der">Cantidad</th><th className="der">Precio de lista</th><th></th></tr></thead>
            <tbody>
              {conPrecio.map((f, idx) => (
                <tr key={claveLinea(f)} className={claveLinea(f) === ultimoSku ? "ultima" : ""}>
                  <td>{f.producto.foto && <img src={f.producto.foto} alt="" className="miniatura" />}</td>
                  <td>
                    <strong>{f.producto.nombre}</strong><br />
                    <span className="interno"><span className="mono">{f.producto.sku}</span> · {pesos(f.producto.precio)} c/u · {f.producto.sku === empresa.feria.sku ? "sin límite de stock" : <>hay {f.producto.stock[f.origen] ?? 0} {sucursal === DEPOSITO ? `en ${nombreSucursal(f.origen)}` : "acá"}</>}</span>
                    {f.faltante && (
                      <><br /><strong style={{ background: "#fff3c4", color: "#000", padding: "1px 6px", borderRadius: 4, fontSize: 13 }}>
                        {f.faltante.modo === "traer" ? `Sin stock acá: al cobrar se pasa de ${nombreSucursal(f.faltante.desde)}` : "No estaba cargada: al cobrar se suma al stock"}
                      </strong></>
                    )}
                    {sucursal === DEPOSITO && (
                      <><br /><label className="fila" style={{ gap: 6, fontSize: 13, marginTop: 4, flexWrap: "wrap" }}>
                        <span>Sale del stock de:</span>
                        <select value={f.origen} disabled={!!f.faltante} onChange={(e) => cambiarOrigen(claveLinea(f), e.target.value)}
                          style={f.origen !== origenesDe(sucursal, origenFijo)[0] ? { background: "#fff3c4", color: "#000", fontWeight: 700 } : undefined}>
                          {origenesDe(sucursal, origenFijo).map((o) => <option key={o} value={o}>{nombreSucursal(o)} (hay {f.producto.stock[o] ?? 0})</option>)}
                        </select>
                      </label></>
                    )}
                    {!especial && !f.producto.preciosMedio && manualesDe(promos, f.producto).map((p) => {
                      const puesta = f.promoManual === p.id;
                      const nxm = esManualNxm(p);
                      const nuevo = precioConManual(p, f.producto.precio);
                      return (
                        <div key={p.id} style={{ marginTop: 6 }}>
                          {puesta
                            ? <><strong className="vuelto-monto" style={{ fontSize: 14 }}>✔ {nxm ? `${p.nombre} (${textoPromo(p)}): esta prenda entra` : p.nombre === textoPromo(p) ? `${pesos(nuevo)} c/u` : `${p.nombre}: ${pesos(nuevo)} c/u`}{p.sinCambio ? " · SIN CAMBIO" : ""}</strong> <button type="button" className="chico" onClick={() => setLineas((l) => l.map((x) => (claveLinea(x) === claveLinea(f) ? { ...x, promoManual: undefined } : x)))}>Sacar promo</button></>
                            : <button type="button" className="chico" onClick={() => setLineas((l) => l.map((x) => (claveLinea(x) === claveLinea(f) ? { ...x, promoManual: p.id } : x)))}>{nxm ? `Aplica ${textoPromo(p)} (${p.nombre}) · Aplicar` : `${p.nombre === textoPromo(p) ? "Precio" : p.nombre + " →"} ${pesos(nuevo)} c/u · Aplicar`}</button>}
                          {puesta && nxm && manualPromo(f) && auto.promo?.id !== p.id && (() => {
                            const marcadas = pagas.reduce((t, l) => t + (l.promoManual === p.id ? l.cant : 0), 0);
                            return <><br /><span className="aviso" style={{ fontSize: 13 }}>Llevás {marcadas} marcada{marcadas === 1 ? "" : "s"}: marcá {(p.n ?? 0) - (marcadas % (p.n ?? 1)) } más del mismo tipo para que se descuente ({textoPromo(p)}).</span></>;
                          })()}
                          {puesta && !manualPromo(f) && <><br /><span className="alerta" style={{ fontSize: 13 }}>Esta promo vale solo pagando con {textoMedios(p.medios)}.</span></>}
                        </div>
                      );
                    })}
                    {promoAplicada && auto.detalle && auto.detalle.porItem[idx] > 0 && (
                      <><br /><strong className="vuelto-monto" style={{ fontSize: 14 }}>
                        {promoAplicada.tipo === "nxm" ? `${auto.detalle.gratis[idx] === 1 ? "1 GRATIS" : `${auto.detalle.gratis[idx]} GRATIS`} por ${textoPromo(promoAplicada)}`
                          : promoAplicada.tipo === "precio" ? `A ${pesos(promoAplicada.precio ?? 0)} c/u por promo` : `−${pesos(auto.detalle.porItem[idx])} por ${textoPromo(promoAplicada)}`}
                      </strong></>
                    )}
                    {promoAplicada?.sinCambio && auto.detalle?.entran[idx] && <><br /><strong className="sin-stock" style={{ fontSize: 13 }}>SIN CAMBIO</strong></>}
                  </td>
                  <td className="der" style={{ whiteSpace: "nowrap" }}>
                    <button className="chico" onClick={() => cambiarCantidad(claveLinea(f), -1)} disabled={f.cant <= 1} aria-label={`Una menos de ${f.producto.nombre}`}>−</button>
                    <span className="cantidad">{f.cant}</span>
                    <button className="chico" onClick={() => cambiarCantidad(claveLinea(f), 1)} aria-label={`Una más de ${f.producto.nombre}`}>+</button>
                  </td>
                  <td className="der">
                    {manualPromo(pagas[idx]) && <div className="aviso" style={{ textDecoration: "line-through" }}>{pesos(f.producto.precio * (f.cant - Math.min(f.regalo ?? 0, f.cant)))}</div>}
                    <strong>{pesos(precioEf(pagas[idx]) * (f.cant - Math.min(f.regalo ?? 0, f.cant)))}</strong>
                    {(f.regalo ?? 0) > 0 && <div style={{ marginTop: 4 }}><span className="tag-empresa">{Math.min(f.regalo!, f.cant)} CORTESÍA EMPRESARIAL</span></div>}
                  </td>
                  <td className="der"><button className="chico" onClick={() => setLineas((l) => l.filter((x) => claveLinea(x) !== claveLinea(f)))}>Quitar</button></td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
        {(lineas.length > 0 || !packs) && (
          <div className="fila" style={{ justifyContent: "space-between", marginTop: 16 }}>
            <span className="aviso" style={{ fontSize: 16 }}>{cantidadTotal} {cantidadTotal === 1 ? "prenda" : "prendas"}{unidadesRegalo > 0 ? ` (+ ${unidadesRegalo} de cortesía empresarial)` : ""} · total a precio de lista{packs ? ` (sin el ${PACK.nombre})` : ""}</span>
            <span className={descuento > 0 ? "aviso" : "total-venta"} style={descuento > 0 ? { fontSize: 18, textDecoration: "line-through" } : undefined}>{pesos(subtotal)}</span>
          </div>
        )}
        {descuento > 0 && (
          <div className="vuelto" style={{ marginTop: 8 }}>
            <div className="fila" style={{ justifyContent: "space-between" }}>
              <span style={{ fontSize: 16 }}>
                <strong>{nombrePromo}</strong>{promoAplicada && <> · {descripcionPromo(promoAplicada)}</>}
                {especial?.curvaPlus && <> · descuento mayorista <button className="chico" onClick={() => setEspecial(null)}>Quitar</button></>}
                {especial && !especial.curvaPlus && <> · <span className="interno">Motivo: {especial.motivo} · Autorizó: {especial.autorizo}</span> <button className="chico" onClick={() => setEspecial(null)}>Quitar</button></>}
              </span>
              <span className="total-venta">{pesos(neto)}</span>
            </div>
            <p style={{ margin: "4px 0 0", fontSize: 18 }}>Ahorra <strong className="vuelto-monto">{pesos(descuento)}</strong> <span className="aviso">· precio de lista {pesos(subtotal)} → con promo {pesos(neto)}</span></p>
            {promoAplicada && !promoAplicada.descuentoEfectivo && <p className="aviso" style={{ margin: "4px 0 0" }}>Esta promo tiene precio único: se paga {pesos(neto)} con cualquier medio (sin los descuentos por medio de pago).</p>}
          </div>
        )}
        {promoPorOtroMedio?.promo && <p className="alerta" style={{ margin: "8px 0 0" }}>💳 La promo <strong>{promoPorOtroMedio.promo.nombre}</strong> (ahorra {pesos(promoPorOtroMedio.descuento)}) vale solo pagando con {textoMedios(promoPorOtroMedio.promo.medios)}.</p>}
        {sugerencia && <p className="alerta" style={{ margin: "8px 0 0" }}>💡 {sugerencia.texto}</p>}

        {!soloCortesia && (<>
        {notas.map((n) => {
          const u = usos.find((x) => x.codigo === n.codigo)!;
          return (
            <div key={n.codigo} className="vuelto" style={{ marginTop: 12 }}>
              <div className="fila" style={{ justifyContent: "space-between" }}>
                <span>{nombreVale(n.codigo)} <strong>{n.codigo}</strong> · tiene {pesos(n.saldo)}</span>
                <button className="chico" onClick={() => setNotas((l) => l.filter((x) => x.codigo !== n.codigo))}>Quitar</button>
              </div>
              {lineas.length === 0 ? (
                <p className="aviso" style={{ margin: "6px 0 0" }}>Escaneá las prendas que se lleva el cliente: se descuenta del total.</p>
              ) : u.monto === 0 ? (
                <p className="aviso" style={{ margin: "6px 0 0" }}>No hace falta: la compra ya está cubierta.</p>
              ) : (
                <p style={{ margin: "6px 0 0" }}>
                  Se descuenta <strong>{pesos(u.monto)}</strong> (cubre {pesos(u.cubre)} de lista).
                  {u.monto < n.saldo && <> Le queda <strong>{pesos(n.saldo - u.monto)}</strong> a favor.</>}
                </p>
              )}
            </div>
          );
        })}
        {usados.length > 0 && lineas.length > 0 && (
          <p style={{ margin: "8px 0 0", fontSize: 18 }}>{restoLista === 0 ? <strong>Queda todo cubierto.</strong> : <>Falta pagar <strong>{pesos(restoLista)}</strong> a precio de lista.</>}</p>
        )}
        {!cliente && !soloEfvo && (codigoGift === null ? (
          <button type="button" className="chico" style={{ marginTop: 12 }} onClick={() => setCodigoGift("")}>🎁 {notas.length ? "Agregar otra gift card" : "Pagar con gift card"}</button>
        ) : (
          <form className="fila" style={{ gap: 6, marginTop: 12, flexWrap: "wrap" }} onSubmit={(e) => {
            e.preventDefault();
            const c = codigoGift.trim();
            if (!ES_CODIGO_NOTA.test(c)) return setAviso("Escaneá la gift card o escribí su código completo (empieza con G).");
            agregar(c);
          }}>
            <input autoFocus value={codigoGift} onChange={(e) => setCodigoGift(e.target.value)} placeholder="Escaneá o escribí el código (G…)" style={{ flex: 1, minWidth: 200 }} />
            <button type="submit">Aplicar</button>
            <button type="button" className="chico" onClick={() => setCodigoGift(null)}>Cancelar</button>
          </form>
        ))}

        {sucursal === DEPOSITO && mayoristas.length > 0 && !soloEfvo && (
          <div className="tarjeta" style={{ margin: "16px 0 0", display: "grid", gap: 8 }}>
            <strong>Venta por teléfono a cuenta (cliente mayorista)</strong>
            <select value={clienteCuenta ?? ""} onChange={(e) => { const v = e.target.value ? Number(e.target.value) : null; setClienteCuenta(v); setAutorizoCuenta(""); setMedioSel(null); setMixto(false); setRecibido(""); if (v) { setNotas([]); setCodigoGift(null); } }}>
              <option value="">No: venta normal</option>
              {[...new Set(mayoristas.map((c) => c.vendedor))].map((vn) => (
                <optgroup key={vn} label={`Clientes de ${vn}`}>
                  {mayoristas.filter((c) => c.vendedor === vn).map((c) => <option key={c.id} value={c.id}>{c.nombre} · debe {pesos(c.saldo)}</option>)}
                </optgroup>
              ))}
            </select>
            {cliente && (
              <>
                <span className="aviso">A cuenta de <strong>{cliente.nombre}</strong> (cliente de {cliente.vendedor}). Debe {pesos(cliente.saldo)} de lista{cliente.limite !== null ? ` · límite ${pesos(cliente.limite)}` : ""}. <strong>Elegí abajo el medio que acordaron</strong>: el precio sale con ese medio y la plata no entra a la caja, queda como deuda.</span>
                {superaLimite && (
                  <label className="campo" style={{ margin: 0 }}><span className="error">Se pasa del límite de deuda. ¿Quién lo autorizó? (su vendedor o Tomás)</span>
                    <input value={autorizoCuenta} onChange={(e) => setAutorizoCuenta(e.target.value)} maxLength={80} placeholder="ej. Santiago" /></label>
                )}
              </>
            )}
          </div>
        )}

        {hayCarrito && !mixto && (restoLista > 0 || packs > 0) && (
          <>
            <p className="rotulo" style={{ margin: "16px 0 8px" }}>{cliente ? "¿Qué medio acordaron?" : "¿Cómo paga?"}</p>
            <div className="medios">
              {mediosVenta.filter((m) => (soloEfvo ? m.id === "efectivo" : !cliente || m.id === "efectivo" || m.id === "transferencia")).map((m) => (
                <button key={m.id} className={`medio ${m.id === medioSel ? "elegido" : ""}`} onClick={() => { setMedioSel(m.id); setRecibido(""); }} aria-pressed={m.id === medioSel}>
                  <span className="medio-nombre">{m.nombre}</span>
                  {(() => { const alt = montoSiPaga(m); return (
                    <>
                      <span className="medio-monto">{pesos((alt ? alt.monto : restoLista > 0 ? precioMedio(restoLista, m.ajustePct) : 0) + packs * PACK.precio)}</span>
                      <span className="medio-pct">{packs ? "el pack es solo en efectivo" : hayFeria ? "la feria es solo en efectivo" : alt?.conPromo ? "con la promo" : etiquetaPct(m.ajustePct)}</span>
                    </>
                  ); })()}
                </button>
              ))}
            </div>
            {!cliente && !soloEfvo && (
              <button className="chico" style={{ marginTop: 8 }} onClick={() => { setMixto(true); setMedioSel(null); setRecibido(""); setPago1("efectivo"); setPago2("transferencia"); setEntrega1(""); }}>
                Pagar con más de un medio
              </button>
            )}
          </>
        )}

        {lineas.length > 0 && mixto && (
          <div style={{ marginTop: 16 }}>
            <p className="rotulo" style={{ margin: "0 0 8px" }}>Pago con dos medios</p>
            <p className="aviso" style={{ margin: "0 0 4px" }}>1. Lo que entrega el cliente primero</p>
            <div className="fila" style={{ marginBottom: 6 }}>
              {mediosVenta.map((m) => (
                <button key={m.id} className={`chico ${m.id === pago1 ? "on" : ""}`} onClick={() => elegirPago1(m.id)}>
                  {m.nombre} <small>({etiquetaPct(m.ajustePct)})</small>
                </button>
              ))}
              <input type="text" inputMode="numeric" placeholder="Entrega $" value={fmtMonto(entrega1)} autoFocus
                onChange={(e) => setEntrega1(soloDigitos(e.target.value))} style={{ width: 160 }} />
            </div>
            {calc && calc.ok && calc.pagos[0].medioId === pago1 && (
              <p className="nota" style={{ marginTop: 0 }}>Eso cubre <strong>{pesos(calc.pagos[0].valorLista)}</strong> del valor de lista.</p>
            )}
            {calc && !calc.ok && <p className="nota">{calc.motivo === "Lo que entrega el cliente supera el total de la compra" ? "Con eso ya paga todo: usá «Volver a un solo medio»." : calc.motivo}</p>}

            <p className="aviso" style={{ margin: "10px 0 4px" }}>2. El resto lo paga con</p>
            <div className="fila" style={{ marginBottom: 6 }}>
              {mediosVenta.filter((m) => m.id !== pago1).map((m) => (
                <button key={m.id} className={`chico ${m.id === pago2 ? "on" : ""}`} onClick={() => setPago2(m.id)}>
                  {m.nombre} <small>({etiquetaPct(m.ajustePct)})</small>
                </button>
              ))}
            </div>
            {calc && calc.ok && (() => {
              const p2 = calc.pagos.find((p) => p.medioId === pago2);
              return (
                <>
                  <p style={{ margin: "6px 0", fontSize: 20 }}>
                    {p2 ? <>Tiene que entregar con {p2.nombre}: <strong className="vuelto-monto">{pesos(p2.monto)}</strong></> : "No queda resto por pagar."}
                  </p>
                  <p className="aviso" style={{ margin: 0 }}>
                    Total a cobrar {pesos(calc.total)} · {calc.total === neto ? "sin ajuste" : `${calc.total > neto ? "recargo" : "descuento"} de ${pesos(Math.abs(calc.total - neto))} sobre ${descuento > 0 ? "el precio con la promo" : "el precio de lista"}`}
                  </p>
                </>
              );
            })()}
            <button className="chico" style={{ marginTop: 8 }} onClick={() => { setMixto(false); setEntrega1(""); setRecibido(""); }}>
              Volver a un solo medio
            </button>
          </div>
        )}

        {pagoEfectivo && !(mixto && pago1 === "efectivo") && (
          <div className="vuelto">
            <div className="fila" style={{ justifyContent: "space-between" }}>
              <span>Efectivo a cobrar</span>
              <strong style={{ fontSize: 18 }}>{pesos(pagoEfectivo.monto)}</strong>
            </div>
            <div className="fila" style={{ justifyContent: "space-between", marginTop: 8 }}>
              <label className="fila" style={{ gap: 8 }}>
                <span>El cliente entrega</span>
                <input type="text" inputMode="numeric" placeholder="$" value={fmtMonto(recibido)}
                  onChange={(e) => setRecibido(soloDigitos(e.target.value))} style={{ width: 150 }} />
              </label>
              <div className="fila" style={{ gap: 6 }}>
                <button className="chico" onClick={() => setRecibido(String(pagoEfectivo.monto))}>Justo</button>
                {billetes.map((b) => (
                  <button key={b} className="chico" onClick={() => setRecibido(String(b))}>{b.toLocaleString("es-AR")}</button>
                ))}
              </div>
            </div>
            {vuelto !== null && (
              <div className="fila" style={{ justifyContent: "space-between", marginTop: 8 }}>
                <span>{vuelto < 0 ? "Falta" : "Vuelto"}</span>
                <strong className={vuelto < 0 ? "sin-stock" : "vuelto-monto"}>{pesos(Math.abs(vuelto))}</strong>
              </div>
            )}
          </div>
        )}

        </>)}

        {!soloCortesia && promosHoy.curvaPlus && promosHoy.suc === sucursal && lineas.length > 0 && !especial && (
          <div style={{ marginTop: 12 }}>
            <button type="button" onClick={() => { setEspecial({ pct: empresa.curvaPlus.pct, motivo: empresa.curvaPlus.nombre, autorizo: "", curvaPlus: true }); setVerEsp(false); setErrEsp(""); }}>
              Aplicar {empresa.curvaPlus.nombre.toUpperCase()} ({empresa.curvaPlus.pct}%)
            </button>
            <span className="aviso" style={{ marginLeft: 8 }}>Compra mayorista que cumple los requisitos. Reemplaza a la promo del día.</span>
          </div>
        )}

        {soloCortesia ? (
          <div className="empresa-opciones" style={{ padding: 14, display: "grid", gap: 10 }}>
            <strong style={{ fontSize: 18 }}>Todo es cortesía empresarial · no se cobra nada</strong>
            <span className="aviso">No es una venta: las prendas salen del stock, no tocan la caja y se imprime un comprobante «Cortesía de la casa». Lo ve la oficina.</span>
            <input placeholder="¿Para quién es la cortesía? (ej. clienta Laura, mayorista)" value={cortesiaPara} maxLength={200}
              onChange={(e) => setCortesiaPara(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") registrarCortesia(); }} />
            <button className="principal boton-cobrar" onClick={registrarCortesia} disabled={registrandoCortesia || cortesiaPara.trim().length < 3}>
              {registrandoCortesia ? "Registrando…" : `Registrar cortesía (${unidadesRegalo} ${unidadesRegalo === 1 ? "prenda" : "prendas"}) e imprimir`}
            </button>
          </div>
        ) : (<>
        {vendedoresCaja && vendedoresCaja.lista.length > 0 && (() => {
          const propios = vendedoresCaja.lista.filter((v) => v.sucursalId === sucursal);
          const otros = vendedoresCaja.lista.filter((v) => v.sucursalId !== sucursal);
          const marcado = (id: number) => id === vendedorId || (compartida && id === vendedor2Id);
          const nombreDe = (id: number | null) => vendedoresCaja.lista.find((v) => v.id === id)?.nombre;
          const elegidoOtro = otros.find((v) => marcado(v.id));
          return (
            <div className="vendedor-caja" style={{ margin: "8px 0" }}>
              <strong style={{ fontSize: 15 }}>¿Quién vendió?</strong> <span className="aviso">· si el cliente se atendió solo, dejalo sin elegir</span>
              <div className="fila" style={{ gap: 6, flexWrap: "wrap", marginTop: 6 }}>
                {propios.map((v) => (
                  <button key={v.id} type="button" className={marcado(v.id) ? "principal chico" : "chico"} onClick={() => elegirVendedor(v.id)}>{v.nombre}</button>
                ))}
                {otros.length > 0 && (
                  <select value={elegidoOtro ? elegidoOtro.id : ""} onChange={(e) => e.target.value && elegirVendedor(Number(e.target.value))}
                    title="Alguien de otra sucursal que vendió acá" style={verOtros || elegidoOtro ? undefined : { opacity: 0.8 }}
                    onFocus={() => setVerOtros(true)}>
                    <option value="">{elegidoOtro ? elegidoOtro.nombre : "Otra sucursal…"}</option>
                    {empresa.sucursales.filter((x) => x.id !== sucursal && otros.some((v) => v.sucursalId === x.id)).map((x) => (
                      <optgroup key={x.id} label={x.nombre}>
                        {otros.filter((v) => v.sucursalId === x.id).map((v) => <option key={v.id} value={v.id}>{v.nombre}</option>)}
                      </optgroup>
                    ))}
                  </select>
                )}
              </div>
              {!cliente && (
                <label className="fila" style={{ gap: 6, marginTop: 8, flexWrap: "nowrap", alignItems: "flex-start" }}>
                  <input type="checkbox" style={{ flex: "none", marginTop: 3 }} checked={compartida} onChange={(e) => { setCompartida(e.target.checked); if (!e.target.checked) setVendedor2Id(null); }} />
                  <span>Comisión compartida <span className="aviso">
                    {!compartida ? "· mitad y mitad" : vendedorId !== null && vendedor2Id !== null ? `· ${nombreDe(vendedorId)} y ${nombreDe(vendedor2Id)}, mitad cada uno` : `· elegí ${vendedorId === null ? "los dos vendedores" : "el segundo vendedor"}`}
                  </span></span>
                </label>
              )}
            </div>
          );
        })()}
        <label className={`regalo-tilde${esRegalo ? " activo" : ""}`}>
          <input type="checkbox" checked={esRegalo} onChange={(e) => setEsRegalo(e.target.checked)} />
          <span>🎁 <strong>Es regalo</strong> <span className="aviso">· salen dos tickets: el del cliente con el importe y uno de regalo sin precios ❤</span></span>
        </label>
        {lineas.some((l) => l.cant > topeLinea(l)) && (
          <div className="alerta mala" role="alert" style={{ margin: "0 0 8px", fontSize: 15 }}>
            <strong>Así no se puede cobrar: no alcanza el stock.</strong> Cambiá «Sale del stock de», bajá la cantidad o quitá la prenda.
            {lineas.filter((l) => l.cant > topeLinea(l)).map((l) => <div key={claveLinea(l)}>{l.producto.nombre} ({l.producto.sku}): pide {l.cant} y hay {l.producto.stock[l.origen] ?? 0} en {nombreSucursal(l.origen)}</div>)}
          </div>
        )}
        {aviso && <p className="alerta mala" style={{ margin: "0 0 8px", fontSize: 16 }}>{aviso}</p>}
        <button className="principal boton-cobrar" onClick={cobrar}
          disabled={!hayCarrito || !calc || !calc.ok || cobrando}>
          {cobrando ? "Registrando…" : textoCobrar}
        </button>
        </>)}
        <label className="fila" style={{ gap: 8, marginTop: 8, fontSize: 14 }}>
          <input type="checkbox" checked={autoTicket} onChange={(e) => setAutoTicket(e.target.checked)} />
          <span>Imprimir el ticket automáticamente al cobrar (en esta PC)</span>
        </label>
        {puedeRetiro && lineas.length > 0 && (
          <details className="empresa-opciones" style={{ marginTop: 12 }} open={unidadesRegalo > 0 || undefined}>
            <summary>Cortesía empresarial <span className="aviso">· prendas que no se cobran (solo si la empresa lo decidió)</span></summary>
            <div className="empresa-cuerpo">
              <span className="aviso">Elegí cuáles y cuántas no se cobran. Pueden ser algunas de la compra o todas (ahí no se cobra nada y sale un comprobante). En el ticket salen como «Cortesía de la casa».</span>
              {lineas.filter((f) => !f.faltante).map((f) => (
                <div key={claveLinea(f)} className="fila" style={{ justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <span>{f.producto.nombre} <span className="interno">({f.cant} en el carrito)</span></span>
                  <span className="fila" style={{ gap: 4, whiteSpace: "nowrap" }}>
                    <span>Cortesía:</span>
                    <button className="chico" disabled={(f.regalo ?? 0) <= 0} onClick={() => setLineas((l) => l.map((x) => claveLinea(x) === claveLinea(f) ? { ...x, regalo: Math.max(0, (x.regalo ?? 0) - 1) } : x))} aria-label="Una menos de cortesía">−</button>
                    <strong style={{ minWidth: 20, textAlign: "center" }}>{Math.min(f.regalo ?? 0, f.cant)}</strong>
                    <button className="chico" disabled={(f.regalo ?? 0) >= f.cant} onClick={() => setLineas((l) => l.map((x) => claveLinea(x) === claveLinea(f) ? { ...x, regalo: Math.min(x.cant, (x.regalo ?? 0) + 1) } : x))} aria-label="Una más de cortesía">+</button>
                  </span>
                </div>
              ))}
              <div className="fila" style={{ gap: 8, flexWrap: "wrap" }}>
                <button type="button" className="chico" onClick={() => setLineas((l) => l.map((x) => (x.faltante ? x : { ...x, regalo: x.cant })))}>Todo el carrito como cortesía</button>
                {unidadesRegalo > 0 && <button type="button" className="chico" onClick={() => setLineas((l) => l.map((x) => ({ ...x, regalo: 0 })))}>Quitar las cortesías</button>}
              </div>
            </div>
          </details>
        )}
        {!soloCortesia && promosHoy.especial && lineas.length > 0 && !especial && (
        <details className="empresa-opciones mas-opciones" open={verEsp || undefined}>
          <summary>Más opciones <span className="aviso">· descuento especial</span></summary>
          <div className="empresa-cuerpo">
        {!soloCortesia && promosHoy.especial && lineas.length > 0 && !especial && (
          <div style={{ marginTop: 12 }}>
            {!verEsp ? (
              <button className="chico" onClick={() => setVerEsp(true)} style={{ opacity: 0.7 }}>Descuento especial (solo si lo consultaste)</button>
            ) : (
              <form className="vuelto" onSubmit={aplicarEspecial} style={{ display: "grid", gap: 8 }}>
                {errEsp && <p className="alerta mala" role="alert" style={{ margin: 0 }}>{errEsp}</p>}
                <strong>Descuento especial</strong>
                <span className="aviso">Solo si lo consultaste con la oficina. Reemplaza a la promo del día y queda registrado con tu usuario, el motivo y quién lo autorizó.</span>
                <div className="fila" style={{ gap: 8, flexWrap: "wrap" }}>
                  <input type="number" inputMode="decimal" min={1} max={TOPE_PCT} step={0.5} placeholder="%" value={formEsp.pct}
                    onChange={(e) => setFormEsp({ ...formEsp, pct: e.target.value })} onWheel={(e) => e.currentTarget.blur()} style={{ width: 90 }} required />
                  <input placeholder="Motivo (ej. clienta mayorista)" value={formEsp.motivo} maxLength={200}
                    onChange={(e) => setFormEsp({ ...formEsp, motivo: e.target.value })} style={{ flex: 2, minWidth: 200 }} required />
                  <input placeholder="¿Quién lo autorizó?" value={formEsp.autorizo} maxLength={60}
                    onChange={(e) => setFormEsp({ ...formEsp, autorizo: e.target.value })} style={{ flex: 1, minWidth: 150 }} required />
                </div>
                <div className="fila" style={{ gap: 8 }}>
                  <button type="submit">Aplicar descuento</button>
                  <button type="button" className="chico" onClick={() => { setVerEsp(false); setErrEsp(""); }}>Cancelar</button>
                </div>
              </form>
            )}
          </div>
        )}

          </div>
        </details>
        )}
      </div>

      {ultimaCortesia && (
        <div className="tarjeta no-print" style={{ marginTop: 16 }}>
          <h2 style={{ marginTop: 0 }}>Cortesía empresarial registrada</h2>
          <div className="fila" style={{ gap: 8, marginBottom: 12 }}>
            <button onClick={() => imprimirTicketPreferido(() => ticketCortesiaEscpos(ultimaCortesia)).then((m) => m && setAviso(m))}>Imprimir comprobante otra vez</button>
          </div>
          <div style={{ boxShadow: "0 0 0 1px var(--borde)", width: "fit-content" }}><TicketCortesia datos={ultimaCortesia} /></div>
        </div>
      )}
      {ultimaCortesia && !ultima && (
        <div className="solo-ticket" aria-hidden="true"><TicketCortesia datos={ultimaCortesia} /></div>
      )}

      {ultima && (
        <div className="tarjeta no-print" style={{ marginTop: 16 }}>
          <h2 style={{ marginTop: 0 }}>Venta {ultima.codigo} registrada</h2>
          <table>
            <tbody>
              {ultima.items.map((i) => (
                <tr key={i.sku}><td>{i.cant} × {i.nombre}</td><td className="der">{pesos(i.precio * i.cant)}</td></tr>
              ))}
              {ultima.regalos?.map((g) => (
                <tr key={`regalo-${g.sku}`}><td>{g.cant} × {g.nombre} <span className="tag-empresa">CORTESÍA</span></td><td className="der"><strong>$ 0</strong></td></tr>
              ))}
              <tr><td className="aviso">Subtotal a precio de lista</td><td className="der">{pesos(ultima.subtotal)}</td></tr>
              {ultima.promo && <tr><td className="aviso">{ultima.promo.nombre}</td><td className="der">−{pesos(ultima.promo.monto)}</td></tr>}
              {ultima.cuenta && <tr><td className="aviso"><strong>A CUENTA de {ultima.cuenta.cliente}</strong> · precio acordado pagando en {ultima.cuenta.medio}. Debe en total {pesos(ultima.cuenta.medio === "efectivo" ? ultima.cuenta.saldoEfectivo : ultima.cuenta.saldoTransferencia)}. No se cobró nada.</td><td className="der">{pesos(ultima.total)}</td></tr>}
              {!ultima.cuenta && ultima.pagos.map((p) => (
                <tr key={p.medioId}><td className="aviso">Pagó con {p.nombre}{p.medioId.startsWith("nota:") ? "" : ` (${etiquetaPct(p.pct)})`}{ultima.pagos.length > 1 ? `, cubre ${pesos(p.valorLista)} de lista` : ""}</td><td className="der">{pesos(p.monto)}</td></tr>
              ))}
            </tbody>
          </table>
          <p className="total" style={{ textAlign: "right", margin: "8px 0 0" }}>{pesos(ultima.total)}</p>
          {ultima.recibido !== undefined && (() => {
            const ef = ultima.pagos.find((p) => p.medioId === "efectivo");
            return ef ? (
              <p style={{ textAlign: "right", margin: "4px 0 0", fontSize: 18 }}>
                Recibido {pesos(ultima.recibido)} · <strong className="vuelto-monto">Vuelto {pesos(ultima.recibido - ef.monto)}</strong>
              </p>
            ) : null;
          })()}
          {saldoNota.map((n) => <p key={n.codigo} className="alerta">A la {nombreVale(n.codigo).toLowerCase()} {n.codigo} le quedan {pesos(n.saldo)}: el cliente puede usarla de nuevo cuando quiera.</p>)}
          <p className="aviso">Ticket interno · No válido como factura.</p>
          <div className="fila" style={{ gap: 8, marginTop: 8 }}>
            <button onClick={() => { setImprimirComo("normal"); setAImprimir(true); }}>Imprimir ticket</button>
            <button onClick={() => imprimirConRegalo("regalo")} title="Sin precios: el importe dice INVALUABLE. La compra queda con 30 días de cambio">🎁 Ticket de regalo</button>
            <button onClick={() => imprimirConRegalo("ambos")}>Imprimir los dos</button>
            {(sucursal === DEPOSITO || esAdmin) && <button onClick={() => compartirTicketPdf(ultima).catch(() => setAviso("No se pudo armar el PDF del ticket."))}>PDF para WhatsApp</button>}
            <button onClick={() => setVerTicket((v) => !v)}>{verTicket ? "Ocultar ticket" : "Ver ticket en pantalla"}</button>
          </div>
          {verTicket && <div style={{ marginTop: 12, boxShadow: "0 0 0 1px var(--borde)", width: "fit-content" }}><Ticket venta={ultima} /></div>}
        </div>
      )}
      {ultima && (
        <div className="solo-ticket" aria-hidden="true">
          {imprimirComo !== "regalo" && <Ticket venta={ultima} />}
          {imprimirComo !== "normal" && <div style={{ breakBefore: "page" }}><Ticket venta={{ ...ultima, regalo: true, recibido: undefined }} /></div>}
        </div>
      )}

      <details className="no-print caja-hoy">
      <summary><strong>Caja de hoy · {nombreSucursal(sucursal)}</strong> <span className="aviso">· {caja.ventas} {caja.ventas === 1 ? "venta" : "ventas"} · {pesos(totalCaja)}</span></summary>
      <div className="tarjeta" style={{ marginTop: 8 }}>
        {caja.filas.length === 0 ? (
          <p className="aviso">Todavía no hay ventas hoy en este local.</p>
        ) : (
          <table>
            <thead><tr><th>Medio de pago</th><th className="der">Ventas</th><th className="der">Cobrado</th></tr></thead>
            <tbody>
              {filasCaja.map((c) => (
                <tr key={c.id}><td>{c.nombre}</td><td className="der">{c.ventas}</td><td className="der">{pesos(c.total)}</td></tr>
              ))}
              <tr><td><strong>Total cobrado</strong></td><td className="der"><strong>{caja.ventas} ventas</strong></td><td className="der"><strong>{pesos(totalCaja)}</strong></td></tr>
              {notasCaja && <tr><td className="aviso">Pagado con notas de crédito (no entra a la caja)</td><td className="der aviso">{notasCaja.ventas}</td><td className="der aviso">{pesos(notasCaja.total)}</td></tr>}
            </tbody>
          </table>
        )}
      </div>
      </details>
    </>
  );
}
