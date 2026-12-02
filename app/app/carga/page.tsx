"use client";
import { useEffect, useRef, useState } from "react";
import { cargarProducto, obtenerMediosPago, obtenerTipos, sugerirProductos, vistaPreviaCarga } from "@/app/actions";
import { Etiqueta, type DatosEtiqueta, type PrecioEtiqueta } from "@/components/Etiqueta";
import { DEPOSITO, empresa, LOCALES } from "@/lib/empresa.config";
import { redimensionar } from "@/lib/foto";
import { imprimir } from "@/lib/imprimir";
import { useDebounced, useModoEtiquetas, useAltoEtiqueta, type ModoEtiquetas, useAvanzado } from "@/lib/hooks";
import { anotarEtiquetas, enviarEtiquetas, FalloImpresion } from "@/lib/enviarEtiquetas";
import { capitalizar, fmtMonto, fechaCorta, nombreSucursal, nombreTipo, normalizar, pesos, precioMedio, preciosDe, soloDigitos, tipoDesdeNombre, type MedioPago, type Producto, type Reparto, type Tipo, textoPrecioEtiqueta } from "@/lib/util";

type FilaLote = { sku: string; nombre: string; precio: number; precios: PrecioEtiqueta[]; ultimoIngreso: string; n: number; reparto: Reparto };
type Vista = { clave: string; sku: string; existe: boolean; existente: { stockTotal: number; ultimoIngreso: string | null } | null; otrosPrecios: number[]; otros: { precio: number; sku: string; stock: number }[]; tipo: { codigo: string; nombre: string; nuevo: boolean } };

// Etiqueta de la cola de la Carga: `suc` = sucursal a la que va esa prenda (lo repartido a cada local; el resto, el Depósito).
// Sin `suc` (etiquetas de prueba) no se anota como impresa.
type EtiquetaCarga = DatosEtiqueta & { suc?: string };
const etiquetasDe = (p: { sku: string; nombre: string; precios: PrecioEtiqueta[] }, n: number, altoMm: number, rep: Reparto): EtiquetaCarga[] => {
  const una = (suc: string) => ({ sku: p.sku, nombre: p.nombre, precios: p.precios, altoMm, suc });
  const locales = LOCALES.flatMap((l) => Array.from({ length: Math.max(0, Math.min(rep[l.id] ?? 0, n)) }, () => una(l.id)));
  return [...locales.slice(0, n), ...Array.from({ length: Math.max(0, n - locales.length) }, () => una(DEPOSITO))];
};

// Anota como impresas las etiquetas de la Carga que ya salieron, por prenda y sucursal (si falla, no molesta: solo queda sin anotar).
function anotarCarga(cola: EtiquetaCarga[]) {
  const n = new Map<string, { sku: string; sucursal: string; cantidad: number }>();
  for (const e of cola) {
    if (!e.suc) continue;
    const k = `${e.suc}|${e.sku}`;
    const f = n.get(k);
    if (f) f.cantidad++;
    else n.set(k, { sku: e.sku, sucursal: e.suc, cantidad: 1 });
  }
  void anotarEtiquetas("carga", [...n.values()]);
}

export default function Carga() {
  const [nombre, setNombre] = useState("");
  const [tipos, setTipos] = useState<Tipo[]>([]);
  const [medios, setMedios] = useState<MedioPago[]>([]);
  const [catManual, setCatManual] = useState<string | undefined>();
  const [precio, setPrecio] = useState("");
  // El precio se puede escribir como lista o como efectivo: el otro se calcula solo (efectivo ÷ 0,8 = lista; el 0,8 sale de la base).
  const [escribeEfectivo, setEscribeEfectivo] = useState(false);
  const [cantidad, setCantidad] = useState("1");
  // Producto unico (casos especiales): lista = transferencia = tarjeta, y el efectivo se escribe a mano. Se reconoce por categoría + nombre + lista + efectivo: si coinciden, suma al mismo código.
  const [unico, setUnico] = useState(false);
  const [efvoUnico, setEfvoUnico] = useState("");
  const [foto, setFoto] = useState<string | undefined>();
  const [reparto, setReparto] = useState<Record<string, string>>({});
  const [avanzado] = useAvanzado();
  const [error, setError] = useState("");
  const [guardando, setGuardando] = useState(false);
  const [lote, setLote] = useState<FilaLote[]>([]);
  const [aImprimir, setAImprimir] = useState<EtiquetaCarga[]>([]);
  const [sugerencias, setSugerencias] = useState<Producto[]>([]);
  const [sel, setSel] = useState(-1);
  const [verSug, setVerSug] = useState(true);
  const [vista, setVista] = useState<Vista | null>(null);
  // Recarga con precio distinto: codigo existente al que se le actualiza el precio ("" = es otra prenda, codigo nuevo).
  const [actualizar, setActualizar] = useState("");
  const [modoEtiq, setModoEtiq] = useModoEtiquetas(empresa.impresionEtiquetas);
  const [altoEtiq, setAltoEtiq] = useAltoEtiqueta(empresa.etiquetaMm.alto, empresa.etiquetaAltos);
  const [falloImpresion, setFalloImpresion] = useState<{ mensaje: string; cola: EtiquetaCarga[]; tspl: string } | null>(null);
  const [okImpresion, setOkImpresion] = useState("");
  const nombreRef = useRef<HTMLInputElement>(null);
  const precioRef = useRef<HTMLInputElement>(null);

  const detectado = tipoDesdeNombre(nombre, tipos);
  // Sin categoria conocida en el nombre: se usa la primera palabra ("Camisa poplin" -> Camisa, codigo CAx), no "Otro".
  const primeraPalabra = nombre.trim().split(/\s+/)[0]?.replace(/[^\p{L}]/gu, "") ?? "";
  const categoria = catManual ?? detectado?.nombre ?? (primeraPalabra.length >= 3 ? primeraPalabra : "");
  const ajusteEfectivo = medios.find((m) => m.id === "efectivo")?.ajustePct;
  const escrito = parseInt(precio) || 0;
  const efvoUnicoNum = parseInt(efvoUnico) || 0;
  // (Solo para la vista previa: mientras no se escribe el efectivo, se muestra igual a la lista en vez de $ 0.)
  const fijos = unico ? Object.fromEntries(medios.map((m) => [m.id, m.id === "efectivo" ? efvoUnicoNum || escrito : escrito])) : null;
  const precioNum = !unico && escribeEfectivo && ajusteEfectivo !== undefined ? Math.round(escrito / (1 + ajusteEfectivo / 100)) : escrito;
  const efectivoResultante = ajusteEfectivo === undefined ? 0 : precioMedio(precioNum, ajusteEfectivo);
  const dNombre = useDebounced(nombre);
  const dPrecio = useDebounced(precioNum);
  const dCategoria = useDebounced(categoria);
  const dUnico = useDebounced(unico);
  const dEfvoUnico = useDebounced(efvoUnicoNum);

  useEffect(() => {
    let vivo = true;
    obtenerTipos().then((r) => vivo && r.ok && setTipos(r.tipos));
    obtenerMediosPago().then((r) => vivo && r.ok && setMedios(r.medios));
    return () => { vivo = false; };
  }, []);

  useEffect(() => {
    if (aImprimir.length === 0) return;
    const cola = aImprimir;
    const t = setTimeout(async () => {
      if (modoEtiq === "ventana") {
        imprimir(`${empresa.etiquetaMm.ancho}mm ${altoEtiq}mm`);
        setAImprimir([]);
        anotarCarga(cola);
        return;
      }
      setAImprimir([]);
      try {
        const impresora = await enviarEtiquetas(cola, modoEtiq);
        setFalloImpresion(null);
        setOkImpresion(`${cola.length} etiqueta${cola.length === 1 ? "" : "s"} enviada${cola.length === 1 ? "" : "s"} a «${impresora}»`);
        anotarCarga(cola);
      } catch (e) {
        setOkImpresion("");
        setFalloImpresion({ mensaje: e instanceof Error ? e.message : "No se pudo imprimir.", cola, tspl: e instanceof FalloImpresion ? e.comando : "" });
      }
    }, 400);
    return () => clearTimeout(t);
  }, [aImprimir, modoEtiq, altoEtiq]);

  const consulta = verSug && dNombre.trim().length >= 2 ? dNombre : "";
  useEffect(() => {
    if (!consulta) return;
    let vivo = true;
    sugerirProductos(consulta).then((r) => vivo && r.ok && setSugerencias(r.productos));
    return () => { vivo = false; };
  }, [consulta]);
  const sugeridas = consulta ? sugerencias : [];

  useEffect(() => {
    let vivo = true;
    vistaPreviaCarga({ categoria: dCategoria, nombre: dNombre, precio: dPrecio, unico: dUnico, efectivoUnico: dUnico ? dEfvoUnico : undefined }).then((r) => vivo && r.ok && setVista({ ...r, clave: [dCategoria, dNombre, dPrecio, dUnico, dUnico ? dEfvoUnico : 0].join("|") }));
    return () => { vivo = false; };
  }, [dCategoria, dNombre, dPrecio, dUnico, dEfvoUnico]);

  function elegir(p: Producto) {
    setNombre(p.nombre);
    setCatManual(nombreTipo(p.tipo, tipos));
    setEscribeEfectivo(false);
    setPrecio(String(p.precio));
    // Si la prenda elegida es un "producto unico" (efectivo a mano), se tilda solo y se pone SU efectivo: asi la recarga suma al mismo codigo.
    const efvo = p.preciosMedio?.efectivo;
    setUnico(typeof efvo === "number");
    setEfvoUnico(typeof efvo === "number" ? String(efvo) : "");
    setVerSug(false);
    setSel(-1);
    precioRef.current?.focus();
    precioRef.current?.select();
  }

  async function guardar() {
    if (guardando) return;
    const cant = parseInt(cantidad);
    if (!nombre.trim()) return setError("Escribí el nombre de la prenda");
    if (!precioNum || precioNum <= 0) return setError(unico ? "Ingresá el precio de lista (transferencia y tarjeta)" : "Ingresá el precio (de lista o de efectivo)");
    if (unico && (efvoUnicoNum <= 0 || efvoUnicoNum > precioNum)) return setError("Ingresá el precio de efectivo (no puede ser más que el de lista)");
    if (!cant || cant < 1) return setError("La cantidad tiene que ser 1 o más");
    const rep: Reparto = {};
    for (const l of LOCALES) {
      const n = parseInt(reparto[l.id] ?? "") || 0;
      if (n < 0) return setError("Las cantidades a enviar no pueden ser negativas");
      if (n > 0) rep[l.id] = n;
    }
    const enviadas = Object.values(rep).reduce((s, n) => s + n, 0);
    if (enviadas > cant) return setError(`Estás enviando ${enviadas} prendas pero cargaste ${cant}`);
    setError("");
    setGuardando(true);
    const r = await cargarProducto({ categoria, nombre, precio: precioNum, cantidad: cant, foto, reparto: rep, efectivoUnico: unico ? efvoUnicoNum : null, actualizarSku: vistaAlDia?.otros.some((o) => o.sku === actualizar) ? actualizar : null });
    setGuardando(false);
    if (!r.ok) return setError(r.motivo);
    const p = r.producto;
    setLote((l) => {
      const i = l.findIndex((f) => f.sku === p.sku);
      if (i >= 0) {
        return l.map((f, j) => {
          if (j !== i) return f;
          const acum = { ...f.reparto };
          for (const [k, v] of Object.entries(rep)) acum[k] = (acum[k] ?? 0) + v;
          return { ...f, n: f.n + cant, reparto: acum };
        });
      }
      return [{ sku: p.sku, nombre: p.nombre, precio: p.precio, precios: preciosDe(p.precio, medios, p.preciosMedio), ultimoIngreso: p.ultimoIngreso, n: cant, reparto: rep }, ...l];
    });
    setAImprimir((cola) => [...cola, ...etiquetasDe({ sku: p.sku, nombre: p.nombre, precios: preciosDe(p.precio, medios, p.preciosMedio) }, cant, altoEtiq, rep)]);
    setNombre("");
    setActualizar("");
    setCatManual(undefined);
    obtenerTipos().then((t) => t.ok && setTipos(t.tipos));
    setEscribeEfectivo(false);
    setPrecio("");
    setUnico(false);
    setEfvoUnico("");
    setCantidad("1");
    setFoto(undefined);
    setReparto({});
    setVerSug(true);
    setSel(-1);
    nombreRef.current?.focus();
  }

  function teclaNombre(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown" && sugeridas.length) {
      e.preventDefault();
      setSel((s) => Math.min(s + 1, sugeridas.length - 1));
    } else if (e.key === "ArrowUp" && sugeridas.length) {
      e.preventDefault();
      setSel((s) => Math.max(s - 1, -1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (sel >= 0 && sugeridas[sel]) elegir(sugeridas[sel]);
      else {
        setVerSug(false);
        precioRef.current?.focus();
        precioRef.current?.select();
      }
    } else if (e.key === "Escape") {
      setVerSug(false);
    }
  }

  const enter = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") guardar();
  };

  async function elegirFoto(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (f) setFoto(await redimensionar(f));
  }

  const enviando = LOCALES.reduce((s, l) => s + (parseInt(reparto[l.id] ?? "") || 0), 0);
  const queda = Math.max(0, (parseInt(cantidad) || 0) - enviando);
  // La vista previa llega un instante despues de escribir: si todavia es de otra categoria/nombre/precio, no se muestra un codigo viejo.
  const vistaAlDia = vista && vista.clave === [categoria, nombre, precioNum, unico, unico ? efvoUnicoNum : 0].join("|") ? vista : null;
  const etiqueta: DatosEtiqueta = { sku: (vistaAlDia?.otros.some((o) => o.sku === actualizar) ? actualizar : vistaAlDia?.sku) ?? "", nombre: capitalizar(nombre) || vista?.tipo.nombre || "", precios: preciosDe(precioNum, medios, fijos), altoMm: altoEtiq };

  return (
    <>
      <h1>Cargar mercadería · {nombreSucursal(DEPOSITO)}</h1>
      <label className="fila no-print" style={{ gap: 8, margin: "0 0 12px", fontSize: 14 }}>
        <span>Rollo de etiquetas en esta PC</span>
        <select value={altoEtiq} onChange={(e) => setAltoEtiq(Number(e.target.value))}>
          {empresa.etiquetaAltos.map((a) => <option key={a} value={a}>{empresa.etiquetaMm.ancho} x {a} mm</option>)}
        </select>
      </label>
      <div className="grilla no-print">
        <div className="tarjeta">
          <div className="campo">
            <span>1. Nombre de la prenda</span>
            <input ref={nombreRef} type="text" value={nombre} autoFocus autoComplete="off"
              onChange={(e) => { setNombre(e.target.value); setVerSug(true); setSel(-1); }}
              onKeyDown={teclaNombre} placeholder="remera oversize lisa" />
            {sugeridas.length > 0 && (
              <div className="sugerencias" role="listbox" aria-label="Prendas ya cargadas">
                {sugeridas.map((p, i) => (
                  <button key={p.sku} role="option" aria-selected={i === sel} className={i === sel ? "sel" : ""}
                    onMouseDown={(e) => e.preventDefault()} onClick={() => elegir(p)}>
                    <span>{p.nombre} <small>· último ing {fechaCorta(p.ultimoIngreso)} · stock {Object.values(p.stock).reduce((s, n) => s + n, 0)} · {p.sku}{p.preciosMedio?.efectivo ? ` · ÚNICO, efectivo ${pesos(p.preciosMedio.efectivo)}` : ""}</small></span>
                    <strong>{pesos(p.precio)}</strong>
                  </button>
                ))}
              </div>
            )}
            {avanzado && <>
            <label className="fila" style={{ gap: 8, marginTop: 8 }}>
              <span style={{ fontSize: 13 }}>Categoría</span>
              <input type="text" list="categorias" value={catManual ?? ""} autoComplete="off"
                placeholder={detectado?.nombre ?? "Otro (opcional)"} style={{ flex: 1, minWidth: 160 }}
                onChange={(e) => setCatManual(e.target.value === "" ? undefined : e.target.value)} onKeyDown={enter} />
              <datalist id="categorias">
                {tipos.map((t) => <option key={t.codigo} value={t.nombre} />)}
              </datalist>
            </label>
            <div className="fila" style={{ marginTop: 6 }}>
              {tipos.filter((t) => t.codigo !== "OTR").slice(0, 8).map((t) => (
                <button key={t.codigo} className={`chico ${normalizar(categoria) === normalizar(t.nombre) ? "on" : ""}`} onClick={() => setCatManual(t.nombre)}>
                  {t.nombre}
                </button>
              ))}
            </div>
            <p className="nota">
              {vistaAlDia?.tipo.nuevo ? (
                <>Categoría nueva <strong>{vistaAlDia.tipo.nombre}</strong>: se crea al guardar (código <strong>{vistaAlDia.tipo.codigo}</strong>).</>
              ) : (
                <>Categoría: <strong>{vista?.tipo.nombre ?? "…"}</strong>{catManual ? "" : detectado ? " (detectada)" : " (sale de la primera palabra del nombre; cambiala arriba si querés otra)"}</>
              )}
            </p>
            </>}
          </div>

          <label className="fila" style={{ gap: 8, marginBottom: 10, fontSize: 15 }}>
            <input type="checkbox" checked={unico} onChange={(e) => { setUnico(e.target.checked); setEscribeEfectivo(false); }} />
            <span><strong>Producto único</strong>: el efectivo lo pongo a mano (lista = transferencia = tarjeta)</span>
          </label>

          {unico ? (
          <div className="campo">
            <span>2. Precios a mano</span>
            <div className="fila">
              <label className="fila" style={{ gap: 6 }}>
                <span style={{ fontSize: 14 }}>Lista (transferencia y tarjeta)</span>
                <input ref={precioRef} type="text" inputMode="numeric" value={fmtMonto(precio)}
                  onChange={(e) => setPrecio(soloDigitos(e.target.value))} onKeyDown={enter} placeholder="27.200" style={{ width: 120 }} />
              </label>
              <label className="fila" style={{ gap: 6 }}>
                <span style={{ fontSize: 14 }}>Efectivo</span>
                <input type="text" inputMode="numeric" value={fmtMonto(efvoUnico)}
                  onChange={(e) => setEfvoUnico(soloDigitos(e.target.value))} onKeyDown={enter} placeholder="19.000" style={{ width: 120 }} />
              </label>
            </div>
            {precioNum > 0 && (
              <p className="nota">
                Sale así: {preciosDe(precioNum, medios, fijos).map((p) => textoPrecioEtiqueta(p)).join(" · ")}
              </p>
            )}
            <p className="nota">Si ya cargaste esta misma prenda (misma categoría, nombre, lista y efectivo), suma al mismo código. Si algo cambia, se crea un código nuevo.</p>
          </div>
          ) : (
          <div className="campo">
            <span>2. Precio: escribí el de lista <em>o</em> el de efectivo, el otro se calcula solo</span>
            <div className="fila">
              <label className="fila" style={{ gap: 6 }}>
                <span style={{ fontSize: 14 }}>Lista</span>
                <input ref={precioRef} type="text" inputMode="numeric"
                  value={fmtMonto(escribeEfectivo ? String(precioNum || "") : precio)}
                  onChange={(e) => { setEscribeEfectivo(false); setPrecio(soloDigitos(e.target.value)); }} onKeyDown={enter} placeholder="17.500" style={{ width: 120 }} />
              </label>
              <label className="fila" style={{ gap: 6 }}>
                <span style={{ fontSize: 14 }}>Efectivo</span>
                <input type="text" inputMode="numeric" disabled={ajusteEfectivo === undefined}
                  value={fmtMonto(escribeEfectivo ? precio : String(precioNum ? efectivoResultante : ""))}
                  onChange={(e) => { setEscribeEfectivo(true); setPrecio(soloDigitos(e.target.value)); }} onKeyDown={enter} placeholder="14.000" style={{ width: 120 }} />
              </label>
            </div>
            <div className="fila" style={{ marginTop: 6 }}>
              {empresa.preciosFrecuentes.map((p) => (
                <button key={p} className="chico" onClick={() => { setEscribeEfectivo(false); setPrecio(String(p)); }}>{p.toLocaleString("es-AR")}</button>
              ))}
            </div>
            {precioNum > 0 && (
              <p className="nota">
                Lista <strong>{pesos(precioNum)}</strong> · {preciosDe(precioNum, medios).map((p) => textoPrecioEtiqueta(p)).join(" · ")}
              </p>
            )}
            {escribeEfectivo && precioNum > 0 && efectivoResultante !== escrito && (
              <p className="nota">El precio de lista va en pesos enteros: el efectivo queda en <strong>{pesos(efectivoResultante)}</strong>, no en {pesos(escrito)}.</p>
            )}
            {vistaAlDia && vistaAlDia.otros.length > 0 && precioNum > 0 && (
              <div className="tarjeta" style={{ display: "grid", gap: 6, padding: 10 }}>
                <strong>Ya hay &quot;{capitalizar(nombre)}&quot; con otro precio. ¿Qué es esto?</strong>
                {vistaAlDia.otros.map((o) => (
                  <label key={o.sku} className="fila" style={{ gap: 6 }}>
                    <input type="radio" name="que-es" checked={actualizar === o.sku} onChange={() => setActualizar(o.sku)} />
                    <span>La misma prenda, <strong>aumentó</strong>: {o.sku} pasa de {pesos(o.precio)} a {pesos(precioNum)} y los locales reetiquetan (hay {o.stock})</span>
                  </label>
                ))}
                <label className="fila" style={{ gap: 6 }}>
                  <input type="radio" name="que-es" checked={!vistaAlDia.otros.some((o) => o.sku === actualizar)} onChange={() => setActualizar("")} />
                  <span>Otra prenda distinta: se crea un código nuevo</span>
                </label>
              </div>
            )}
          </div>
          )}

          <div className="campo">
            <span>3. Cantidad</span>
            <input type="number" inputMode="numeric" min={1} value={cantidad}
              onChange={(e) => setCantidad(e.target.value)} onKeyDown={enter} style={{ width: 90 }} />
          </div>

          <div className="campo">
            <span>4. ¿Cuántas enviás a cada local? Lo que no envíes queda en el {nombreSucursal(DEPOSITO)}. Lo enviado queda en camino hasta que el local lo reciba.</span>
            <div className="fila">
              {LOCALES.map((l) => (
                <label key={l.id} className="fila" style={{ gap: 6 }}>
                  <span style={{ fontSize: 14 }}>{l.nombre}</span>
                  <input type="number" inputMode="numeric" min={0} value={reparto[l.id] ?? ""} placeholder="0"
                    onChange={(e) => setReparto((r) => ({ ...r, [l.id]: e.target.value }))} onKeyDown={enter} style={{ width: 80 }} />
                </label>
              ))}
            </div>
            <p className="nota">
              {enviando > (parseInt(cantidad) || 0)
                ? <strong>Estás enviando {enviando} pero cargás {parseInt(cantidad) || 0}.</strong>
                : <>Se envían <strong>{enviando}</strong> · queda en depósito: <strong>{queda}</strong></>}
            </p>
          </div>

          <details style={{ marginBottom: 12 }} open={!!foto || undefined}>
            <summary style={{ cursor: "pointer" }}>Opcional: foto</summary>
            <div className="campo" style={{ marginTop: 8 }}>
              <div className="fila">
                <input type="file" accept="image/*" capture="environment" onChange={elegirFoto} />
                {foto && <img src={foto} alt="Foto de la prenda" className="miniatura" />}
              </div>
            </div>
          </details>
          <button className="principal" style={{ width: "100%" }} onClick={guardar} disabled={guardando}>
            {guardando ? "Guardando…" : "Guardar e imprimir (Enter)"}
          </button>
          {avanzado && <>
          <button style={{ width: "100%", marginTop: 8 }} onClick={() => setAImprimir((cola) => [...cola,
            { sku: "REM000001", nombre: "Remera oversize lisa negra", precios: preciosDe(17500, medios), altoMm: altoEtiq },
            { sku: "JEA000002", nombre: "Jean wide leg dama", precios: preciosDe(30000, medios), altoMm: altoEtiq },
            { sku: "BUZ000003", nombre: "Buzo canguro friza gris", precios: preciosDe(24900, medios), altoMm: altoEtiq },
            { sku: "VES000004", nombre: "Vestido largo estampado", precios: preciosDe(9000, medios), altoMm: altoEtiq },
          ])}>
            Imprimir 4 etiquetas de prueba (no guarda nada)
          </button>
          <label className="fila" style={{ gap: 8, marginTop: 8, fontSize: 14 }}>
            <span>Impresión de etiquetas en esta PC</span>
            <select value={modoEtiq} onChange={(e) => setModoEtiq(e.target.value as ModoEtiquetas)}>
              <option value="agente">Directa con el agente de impresión (recomendada)</option>
              <option value="servidor">Desde el servidor (solo desarrollo local)</option>
              <option value="directa">Directa a la impresora (QZ Tray)</option>
              <option value="ventana">Ventana del navegador</option>
            </select>
          </label>
          </>}
          <p className="error" role="alert">{error}</p>
        </div>

        <div>
          <p className="rotulo">Así sale la etiqueta ({empresa.etiquetaMm.ancho}x{altoEtiq} mm)</p>
          <Etiqueta {...etiqueta} />
          <p className="aviso">
            {vistaAlDia?.existente
              ? `Recarga: este producto ya existe (hay ${vistaAlDia.existente.stockTotal} en total${vistaAlDia.existente.ultimoIngreso ? `, último ingreso ${fechaCorta(vistaAlDia.existente.ultimoIngreso)}` : ""}). Se suma al mismo SKU y la fecha de ingreso pasa a hoy.`
              : vistaAlDia?.otros.some((o) => o.sku === actualizar) ? `Se suma a ${actualizar} y se actualiza su precio.` : "Producto nuevo (SKU nuevo)."}
          </p>
          <p className="aviso">Las prendas iguales comparten SKU: se imprime una etiqueta por prenda con el mismo código.</p>
          <p className="aviso">La fecha de ingreso es solo interna: no sale en la etiqueta.</p>
        </div>
      </div>

      {okImpresion && <p className="alerta no-print" role="status">{okImpresion}</p>}
      {falloImpresion && (
        <div className="alerta mala no-print" role="alert">
          <strong>No se imprimieron las etiquetas.</strong> {falloImpresion.mensaje}
          <div className="fila" style={{ marginTop: 8 }}>
            <button className="chico" onClick={() => { setAImprimir(falloImpresion.cola); setFalloImpresion(null); }}>Reintentar</button>
          </div>
          {avanzado && (
            <details style={{ marginTop: 8 }}>
              <summary>Detalle técnico (comando enviado a la impresora)</summary>
              <pre style={{ fontSize: 12, overflowX: "auto", margin: "8px 0 0" }}>{falloImpresion.tspl}</pre>
            </details>
          )}
        </div>
      )}

      <h2 className="no-print">Cargado en este lote</h2>
      <div className="tarjeta no-print">
        {lote.length === 0 ? (
          <p className="aviso">Todavía no se cargó nada.</p>
        ) : (
          <table>
            <thead><tr><th>SKU</th><th>Prenda</th><th>Precio</th><th className="der">Etiquetas</th><th>Enviadas a</th><th></th></tr></thead>
            <tbody>
              {lote.map((f) => (
                <tr key={f.sku}>
                  <td className="mono">{f.sku}</td>
                  <td>{f.nombre} <span className="interno">· ing {fechaCorta(f.ultimoIngreso)}</span></td>
                  <td>{pesos(f.precio)}</td>
                  <td className="der">{f.n}</td>
                  <td className="aviso">{LOCALES.filter((l) => f.reparto[l.id]).map((l) => `${l.nombre} ${f.reparto[l.id]}`).join(" · ") || "—"}</td>
                  <td className="der">
                    <button className="chico" onClick={() => setAImprimir((cola) => [...cola, ...etiquetasDe(f, f.n, altoEtiq, f.reparto)])}>Reimprimir</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="solo-impresion" aria-hidden="true"
        style={{ "--etq-w": `${empresa.etiquetaMm.ancho}mm`, "--etq-h": `${altoEtiq}mm` } as React.CSSProperties}>
        {aImprimir.map((d, i) => <div key={i} className="giro"><Etiqueta {...d} /></div>)}
      </div>
    </>
  );
}
