export const empresa = {
  nombre: "X Menos Más Prendas",
  sucursales: [
    // color: la franja de arriba, para que siempre se note en que sucursal se esta trabajando.
    { id: "deposito", nombre: "Depósito", color: "#5b6470" },
    { id: "zelarrayan", nombre: "Zelarrayan", color: "#1f6f5c" },
    { id: "white", nombre: "White", color: "#7a3fa8" },
    { id: "sanlorenzo", nombre: "San Lorenzo", color: "#b5531c" },
  ],
  // Un envio que sigue sin confirmarse despues de estas horas se marca en naranja (en el destino y en el origen).
  avisoSinRecibirHoras: 24,
  tipos: [
    { codigo: "JEA", nombre: "Jean", alias: ["jean", "jeans"] },
    { codigo: "REM", nombre: "Remera", alias: ["remera", "remeras"] },
    { codigo: "MAL", nombre: "Malla", alias: ["malla", "mallas", "bikini", "bikinis", "enteriza", "enterizas", "traje de baño", "trikini"] },
    { codigo: "BUZ", nombre: "Buzo", alias: ["buzo", "buzos", "hoodie", "canguro"] },
    { codigo: "CAM", nombre: "Campera", alias: ["campera", "camperas"] },
    { codigo: "PAN", nombre: "Pantalón", alias: ["pantalon", "pantalones"] },
    { codigo: "SHO", nombre: "Short", alias: ["short", "shorts", "bermuda", "bermudas"] },
    { codigo: "OTR", nombre: "Otro", alias: [] as string[] },
  ],
  // Botones de precio de lista de la pantalla de carga (con la estructura nueva, cambiarlos a [9900, 19900, 26900, 36900]).
  preciosFrecuentes: [9000, 17500, 22000, 30000],
  // Cambio de estructura de precios (lista = precio de tarjeta; lista nueva = lista vieja x factor). Lo que importa es la FECHA DE CORTE:
  // las notas de credito que salgan de una venta anterior se convierten (porcentaje / factor) para valer lo mismo con la lista nueva.
  // El script db/cambios/precios-lista-tarjeta.sql deja la fecha en la tabla cambios_lista y esa tiene prioridad; esta es la alternativa
  // manual (fecha ISO con zona, ej. "2026-11-10T00:00:00-03:00"). Vacia = sin conversion (estructura anterior).
  cambioLista: { fecha: "", factor: 1.2 },
  skuDigitos: 6,
  // Medios de pago cuyo precio se imprime en la etiqueta (los porcentajes se leen de la tabla medios_pago).
  etiquetaMedios: ["transferencia", "efectivo"],
  // Ultima linea de la etiqueta: "3 cuotas de $X" = precio con el recargo de este medio, dividido en N cuotas.
  etiquetaCuotas: { medio: "tarjeta", cantidad: 3 },
  codigoEtiqueta: "code128" as "code128" | "qr",
  // Medida del rollo de etiquetas, en milímetros. Ajustar a la impresora y rollo reales.
  // Medida por defecto del rollo; cada PC elige el que tiene puesto (30 o 25 mm de alto) en Cargar mercaderia / Buscar.
  etiquetaMm: { ancho: 50, alto: 30 },
  etiquetaAltos: [30, 25],
  // CURVA PLUS: descuento mayorista que SOLO se aplica en la caja de Deposito, despues de pickear todo. Reemplaza a la promo del dia
  // (no se suman) y sobre el precio que queda se aplican los medios de pago como siempre (efectivo -20%, tarjeta +20%).
  curvaPlus: { nombre: "Curva Plus", pct: 25 },
  // PACK REGALO (pedido de Cesar, 12/2026): 1 remera + 1 boxer + 3 pares de soquetes, SOLO efectivo, y solo la remera tiene cambio.
  // lista = precio de lista del pack: con el descuento de efectivo (-20%) da justo `precio`. Las medias se venden por docena:
  // cuando no quedan porciones de 3 pares, la venta abre sola una docena (sale 1 docena y entran 4 porciones).
  packRegalo: {
    nombre: "Pack Regalo", precio: 20_000, lista: 25_000,
    remera: "REM000195", boxer: "BOX000010", docena: "MED000001", porcion: "MED900001", porcionesPorDocena: 4,
    locales: ["zelarrayan", "white", "sanlorenzo"] as string[],
  },
  // FERIA (12/2026): un solo producto "de feria" a precio fijo, SIN stock (se puede vender cualquier cantidad; no entra en inventario ni controles).
  // El mismo precio con cualquier medio de pago y sin cambio. La promo "cada 5 a $10.000" es una NxM comun (5 lleva, 4 paga) cargada en la base (db/044).
  // Solo en White y solo en efectivo (decidido 19/12/2026).
  feria: { sku: "FER000001", nombre: "Producto de feria", precio: 2_500, tanda: 5, precioTanda: 10_000, locales: ["white"] as string[] },
  // Control de stock: se renueva solo cada semana (arranca el lunes) o cada mes. Lo que no se controlo en el ciclo anterior aparece primero.
  controlCiclo: "semana" as "semana" | "mes",
  // Gift cards: se venden por cualquier monto. Estos son los botones rapidos; el maximo es para frenar un cero de mas.
  giftCards: [50_000, 100_000, 150_000] as number[],
  giftCardMaxima: 1_000_000,
  // Comisiones de los vendedores: % de lo vendido en la semana (domingo a sabado, cierra el sabado). El que mas vendio de su sucursal en la semana cobra pctGanador EN LUGAR de pct (no se suman).
  comision: {
    pct: 1, pctGanador: 1.5,
    // Gente de gerencia/administracion que NO figura como vendedor ni comisiona (no entra al traer empleados de la ficha; si ya estaba, queda de baja).
    // Cada entrada es una lista de palabras que tienen que estar en el nombre (sin importar mayusculas ni tildes): ["guillermo", "ramirez"] = Guillermo Ramirez.
    sinComision: [["cesar"], ["guille"], ["guillermo", "ramirez"]] as string[][],
  },
  // Cuentas de clientes mayoristas del Deposito: el vendedor dueno del cliente comisiona este % de lo que el cliente PAGA (cuando entra la plata).
  comisionMayorista: { pct: 0.5 },
  // Etiquetas: "agente" (recomendado) usa el agente de impresion instalado en esa PC (Windows o Mac); "servidor" imprime desde la maquina donde corre el sistema (solo sirve en desarrollo local); "directa" manda la etiqueta en el lenguaje de la impresora (TSPL) con QZ Tray; "ventana" usa la ventana de impresion del navegador.
  impresionEtiquetas: "agente" as "agente" | "directa" | "ventana" | "servidor",
  // Parte del nombre de la impresora de etiquetas tal como la ve el sistema (ej. "Xprinter XP-410B" o "Xprinter_XP_410B").
  impresoraEtiquetas: "4206|461|410|470",
  // Lenguaje que habla la impresora de etiquetas: "tspl" (Xprinter, la mayoria), "zpl" (Zebra y copias) o "epl" (Eltron / Zebra LP). Para saber cual es la tuya: npm run etiquetas:probar.
  lenguajeEtiquetas: "tspl" as "tspl" | "zpl" | "epl",
  // Impresora de tickets (rollo de 80 mm) tal como la ve cada PC: varias opciones separadas por "|" (Windows: "EPSON TM-T20IV Receipt"; Mac: la cola que se haya creado, ej. "ticket").
  impresoraTickets: "TM-T20|ticket",
  // Ajustes TSPL (si las etiquetas salen del reves o la separacion no coincide, se cambian aca).
  // Modo "servidor": el sistema manda un PDF 50x30 con `lp` a esta cola, sin ventana (cola = nombre en CUPS, papel = codigo del PPD).
  servidor: { cola: "Xprinter_XP_410B", papel: "LB07", oscuridad: 11 },
  tspl: { direccion: 1, separacionMm: 3 },
  // Ancho del papel del ticket (rollo continuo). 80 mm para la XP-365B; 58 mm para impresoras de ticket chicas.
  ticketMm: { ancho: 80 },
};

export const DEPOSITO = empresa.sucursales[0].id;

export const LOCALES = empresa.sucursales.filter((s) => s.id !== DEPOSITO);
