"use client";
import { useEffect, useRef, useState } from "react";
import { etiquetasParaLote, obtenerTipos } from "@/app/actions";
import { useSesion } from "@/components/SesionContext";
import { Etiqueta, type DatosEtiqueta } from "@/components/Etiqueta";
import { empresa } from "@/lib/empresa.config";
import { anotarEtiquetas, enviarEtiquetas } from "@/lib/enviarEtiquetas";
import type { FilaLote } from "@/lib/etiquetas";
import { useAltoEtiqueta, useModoEtiquetas, useSucursal } from "@/lib/hooks";
import { imprimir } from "@/lib/imprimir";
import { nombreSucursal, pesos, type Tipo } from "@/lib/util";

// Tandas chicas: el agente acepta hasta 500 trabajos por pedido (y cada prenda distinta es un trabajo), y "desde el servidor"
// hasta 500 etiquetas. Con tandas chicas, si algo falla se sigue desde la tanda que no salio.
const PRENDAS_POR_TANDA = 40;
const ETIQUETAS_POR_TANDA = 300;
const CONFIRMAR_DESDE = 200;
const POR_PAGINA = 100;
const MAX_POR_PRENDA = 999;

type Datos = { filas: FilaLote[]; total: number; max: number; sucursal: string; sinEtiquetar: boolean; clave: string };
type Tanda = { items: { sku: string; cantidad: number; etiqueta: DatosEtiqueta }[]; etiquetas: number };
type Trabajo = {
  tandas: Tanda[]; hechas: number; total: number; impresas: number; sinAnotar: number; sucursal: string;
  estado: "imprimiendo" | "parado" | "error"; mensaje: string;
};

const plural = (n: number, uno: string, varios: string) => `${n} ${n === 1 ? uno : varios}`;

export default function EtiquetasPorLote() {
  const sesion = useSesion();
  const elige = sesion?.sucursalFija === null; // solo el administrador elige la sucursal
  const [sucGuardada] = useSucursal();
  const [sucElegida, setSucElegida] = useState<string | null>(null);
  const sucursal = sucElegida ?? sucGuardada;
  const [tipos, setTipos] = useState<Tipo[]>([]);
  const [tipo, setTipo] = useState("");
  const [soloConStock, setSoloConStock] = useState(true);
  const [soloSinEtiquetar, setSoloSinEtiquetar] = useState(true);
  const [modoEtiq] = useModoEtiquetas(empresa.impresionEtiquetas);
  const [altoEtiq, setAltoEtiq] = useAltoEtiqueta(empresa.etiquetaMm.alto, empresa.etiquetaAltos);
  const [datos, setDatos] = useState<Datos | null>(null);
  const [error, setError] = useState("");
  const [cant, setCant] = useState<Record<string, string>>({});
  const [fuera, setFuera] = useState<Record<string, true>>({});
  const [pagina, setPagina] = useState(0);
  const [version, setVersion] = useState(0);
  const [trabajo, setTrabajo] = useState<Trabajo | null>(null);
  const [aviso, setAviso] = useState<{ texto: string; mala: boolean } | null>(null);
  const [ventana, setVentana] = useState<DatosEtiqueta[]>([]);
  const parar = useRef(false);

  useEffect(() => {
    let vivo = true;
    obtenerTipos().then((r) => vivo && r.ok && setTipos(r.tipos.filter((t) => t.usos > 0)));
    return () => { vivo = false; };
  }, []);

  // Clave de los filtros: mientras la lista no es la de los filtros elegidos, se muestra "Cargando…" y no se puede imprimir.
  const clave = [sucursal, tipo, soloConStock, soloSinEtiquetar, version].join("|");
  useEffect(() => {
    let vivo = true;
    etiquetasParaLote({ sucursal, tipo, soloConStock, soloSinEtiquetar }).then((r) => {
      if (!vivo) return;
      if (!r.ok) { setError(r.motivo); setDatos(null); return; }
      setError("");
      setDatos({ filas: r.filas, total: r.total, max: r.max, sucursal: r.sucursal, sinEtiquetar: soloSinEtiquetar, clave: [sucursal, tipo, soloConStock, soloSinEtiquetar, version].join("|") });
      setCant({});
      setFuera({});
      setPagina(0);
    });
    return () => { vivo = false; };
  }, [sucursal, tipo, soloConStock, soloSinEtiquetar, version]);

  // Mientras imprime, avisa si se quiere cerrar o cambiar de pagina (se cortaria a la mitad).
  const imprimiendo = trabajo?.estado === "imprimiendo";
  useEffect(() => {
    if (!imprimiendo) return;
    const avisar = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", avisar);
    return () => window.removeEventListener("beforeunload", avisar);
  }, [imprimiendo]);

  const alDia = datos?.clave === clave;
  const cargando = !alDia && !error;
  const filas = alDia ? datos.filas : [];
  const porDefecto = (f: FilaLote) => Math.min(MAX_POR_PRENDA, Math.max(0, datos?.sinEtiquetar ? f.stock - f.impresas : f.stock));
  const cantidad = (f: FilaLote) => {
    const v = cant[f.sku];
    if (v === undefined) return porDefecto(f);
    const n = parseInt(v);
    return Number.isFinite(n) ? Math.min(MAX_POR_PRENDA, Math.max(0, n)) : 0;
  };
  const elegidas = filas.filter((f) => !fuera[f.sku] && cantidad(f) > 0);
  const totalEtiquetas = elegidas.reduce((s, f) => s + cantidad(f), 0);
  const paginas = Math.max(1, Math.ceil(filas.length / POR_PAGINA));
  const visibles = filas.slice(pagina * POR_PAGINA, (pagina + 1) * POR_PAGINA);
  const todasTildadas = filas.length > 0 && filas.every((f) => !fuera[f.sku]);
  const bloqueado = trabajo !== null;

  function armarTandas(): Tanda[] {
    const tandas: Tanda[] = [];
    let actual: Tanda = { items: [], etiquetas: 0 };
    const cerrar = () => { if (actual.items.length) tandas.push(actual); actual = { items: [], etiquetas: 0 }; };
    for (const f of elegidas) {
      let falta = cantidad(f);
      const etiqueta: DatosEtiqueta = { sku: f.sku, nombre: f.nombre, precios: f.precios };
      while (falta > 0) {
        if (actual.items.length >= PRENDAS_POR_TANDA || actual.etiquetas >= ETIQUETAS_POR_TANDA) cerrar();
        const n = Math.min(falta, ETIQUETAS_POR_TANDA - actual.etiquetas);
        actual.items.push({ sku: f.sku, cantidad: n, etiqueta });
        actual.etiquetas += n;
        falta -= n;
      }
    }
    cerrar();
    return tandas;
  }

  // Ventana del navegador: se dibujan las etiquetas de la tanda en la pagina y se abre el dialogo de impresion.
  async function imprimirConVentana(cola: DatosEtiqueta[]) {
    setVentana(cola);
    await new Promise((r) => setTimeout(r, 400));
    imprimir(`${empresa.etiquetaMm.ancho}mm ${altoEtiq}mm`);
    setVentana([]);
  }

  async function correr(t: Trabajo) {
    parar.current = false;
    let actual: Trabajo = { ...t, estado: "imprimiendo", mensaje: "" };
    setTrabajo(actual);
    setAviso(null);
    for (let i = actual.hechas; i < actual.tandas.length; i++) {
      if (parar.current) {
        setTrabajo({ ...actual, estado: "parado", mensaje: "Paraste la impresión." });
        return;
      }
      const tanda = actual.tandas[i];
      const cola = tanda.items.flatMap((it) => Array.from({ length: it.cantidad }, () => ({ ...it.etiqueta, altoMm: altoEtiq })));
      try {
        if (modoEtiq === "ventana") await imprimirConVentana(cola);
        else await enviarEtiquetas(cola, modoEtiq);
      } catch (e) {
        setTrabajo({ ...actual, estado: "error", mensaje: e instanceof Error ? e.message : "No se pudo imprimir." });
        return;
      }
      // La tanda ya salio: se anota. Si no se puede anotar, se sigue imprimiendo igual y se avisa al final.
      const anotadas = await anotarEtiquetas("lote", tanda.items.map((it) => ({ sku: it.sku, cantidad: it.cantidad })), actual.sucursal);
      actual = { ...actual, hechas: i + 1, impresas: actual.impresas + tanda.etiquetas, sinAnotar: actual.sinAnotar + (anotadas ? 0 : tanda.etiquetas) };
      setTrabajo(actual);
    }
    setTrabajo(null);
    setAviso({
      texto: `Listo: ${plural(actual.impresas, "etiqueta enviada", "etiquetas enviadas")} a la impresora para ${nombreSucursal(actual.sucursal)}. El stock no cambió.`
        + (actual.sinAnotar ? ` Ojo: ${plural(actual.sinAnotar, "etiqueta no quedó anotada", "etiquetas no quedaron anotadas")} como impresa${actual.sinAnotar === 1 ? "" : "s"} (pueden volver a aparecer en la lista).` : ""),
      mala: actual.sinAnotar > 0,
    });
    setVersion((v) => v + 1);
  }

  function empezar() {
    if (!datos || !alDia || bloqueado) return;
    if (totalEtiquetas === 0) return setAviso({ texto: "No hay etiquetas para imprimir: tildá alguna prenda o poné una cantidad.", mala: true });
    const prendas = new Set(elegidas.map((f) => f.sku)).size;
    if (totalEtiquetas > CONFIRMAR_DESDE && !window.confirm(`Vas a imprimir ${plural(totalEtiquetas, "etiqueta", "etiquetas")} de ${plural(prendas, "prenda", "prendas")} para ${nombreSucursal(datos.sucursal)}.\n\nRevisá que haya rollo suficiente. ¿Imprimir?`)) return;
    void correr({ tandas: armarTandas(), hechas: 0, total: totalEtiquetas, impresas: 0, sinAnotar: 0, sucursal: datos.sucursal, estado: "imprimiendo", mensaje: "" });
  }

  function cancelarResto() {
    if (trabajo && trabajo.sinAnotar) setAviso({ texto: `${plural(trabajo.sinAnotar, "etiqueta salió", "etiquetas salieron")} pero no quedaron anotadas como impresas.`, mala: true });
    setTrabajo(null);
    setVersion((v) => v + 1);
  }

  const tildar = (sku: string, si: boolean) => setFuera((m) => {
    const n = { ...m };
    if (si) delete n[sku];
    else n[sku] = true;
    return n;
  });

  return (
    <>
      <h1>Etiquetas por lote</h1>
      <p className="aviso no-print">Para etiquetar las prendas que ya están en el local. <strong>No suma ni resta stock.</strong> Salen con el precio actual.</p>

      <div className="tarjeta no-print" style={{ marginBottom: 12 }}>
        <div className="fila" style={{ gap: 16, flexWrap: "wrap" }}>
          <label className="fila" style={{ gap: 6 }}>
            <span>Sucursal</span>
            {elige ? (
              <select value={sucursal} disabled={bloqueado} onChange={(e) => setSucElegida(e.target.value)}>
                {empresa.sucursales.map((s) => <option key={s.id} value={s.id}>{s.nombre}</option>)}
              </select>
            ) : <strong>{nombreSucursal(sucursal)}</strong>}
          </label>
          <label className="fila" style={{ gap: 6 }}>
            <span>Categoría</span>
            <select value={tipo} disabled={bloqueado} onChange={(e) => setTipo(e.target.value)}>
              <option value="">Todas</option>
              {tipos.map((t) => <option key={t.codigo} value={t.codigo}>{t.nombre}</option>)}
            </select>
          </label>
          <label className="fila" style={{ gap: 6 }}>
            <input type="checkbox" checked={soloConStock || soloSinEtiquetar} disabled={bloqueado || soloSinEtiquetar} onChange={(e) => setSoloConStock(e.target.checked)} />
            <span>Solo con stock</span>
          </label>
          <label className="fila" style={{ gap: 6 }}>
            <input type="checkbox" checked={soloSinEtiquetar} disabled={bloqueado} onChange={(e) => setSoloSinEtiquetar(e.target.checked)} />
            <span>Solo sin etiquetar</span>
          </label>
          <label className="fila" style={{ gap: 6, fontSize: 14 }}>
            <span>Rollo en esta PC</span>
            <select value={altoEtiq} disabled={bloqueado} onChange={(e) => setAltoEtiq(Number(e.target.value))}>
              {empresa.etiquetaAltos.map((a) => <option key={a} value={a}>{empresa.etiquetaMm.ancho} x {a} mm</option>)}
            </select>
          </label>
        </div>
        {soloSinEtiquetar && <p className="nota">Sin etiquetar = hay más stock que etiquetas impresas para este local. Las que se imprimieron antes de esta pantalla no figuran.</p>}
      </div>

      {trabajo ? (
        <div className={`alerta no-print${trabajo.estado === "error" ? " mala" : ""}`} role="status" style={{ padding: 12 }}>
          {trabajo.estado === "imprimiendo" ? (
            <>
              <strong>Imprimiendo… {trabajo.impresas} de {trabajo.total} etiquetas</strong>
              <progress value={trabajo.impresas} max={trabajo.total} style={{ display: "block", width: "100%", margin: "8px 0" }} />
              <button className="chico" onClick={() => { parar.current = true; }}>Parar</button>
              <span className="aviso"> (termina la tanda que está saliendo y para)</span>
            </>
          ) : (
            <>
              <strong>{trabajo.estado === "error" ? "Se cortó la impresión." : "Impresión parada."}</strong> {trabajo.mensaje}
              <p style={{ margin: "6px 0" }}>Salieron {trabajo.impresas} de {trabajo.total} etiquetas. Faltan {trabajo.total - trabajo.impresas}.</p>
              <div className="fila">
                <button className="principal" onClick={() => void correr(trabajo)}>Seguir desde donde quedó</button>
                <button onClick={cancelarResto}>Cancelar lo que falta</button>
              </div>
            </>
          )}
        </div>
      ) : (
        <div className="fila no-print" style={{ margin: "0 0 12px", gap: 16, alignItems: "center" }}>
          <span><strong>{plural(elegidas.length, "prenda", "prendas")}</strong> · <strong>{plural(totalEtiquetas, "etiqueta", "etiquetas")}</strong></span>
          <button className="principal" onClick={empezar} disabled={!alDia || totalEtiquetas === 0}>
            Imprimir {plural(totalEtiquetas, "etiqueta", "etiquetas")}
          </button>
        </div>
      )}
      {aviso && <p className={`alerta no-print${aviso.mala ? " mala" : ""}`} role="alert">{aviso.texto}</p>}
      {error && <p className="error no-print" role="alert">{error}</p>}

      <div className="tarjeta no-print">
        {cargando ? <p className="aviso">Cargando…</p> : filas.length === 0 ? (
          <p className="aviso">{soloSinEtiquetar ? "No hay prendas sin etiquetar con estos filtros." : "No hay prendas con estos filtros."}</p>
        ) : (
          <>
            {datos && datos.total > filas.length && (
              <p className="alerta">Hay {datos.total} prendas con estos filtros: se muestran las primeras {filas.length}. Elegí una categoría para ver el resto.</p>
            )}
            <table>
              <thead>
                <tr>
                  <th><input type="checkbox" aria-label="Tildar todas" checked={todasTildadas} disabled={bloqueado}
                    onChange={(e) => setFuera(e.target.checked ? {} : Object.fromEntries(filas.map((f) => [f.sku, true as const])))} /></th>
                  <th>SKU</th><th>Prenda</th><th>Precio</th><th className="der">Stock</th><th className="der">Ya impresas</th><th className="der">A imprimir</th>
                </tr>
              </thead>
              <tbody>
                {visibles.map((f) => (
                  <tr key={f.sku} style={fuera[f.sku] ? { opacity: 0.5 } : undefined}>
                    <td><input type="checkbox" aria-label={`Incluir ${f.nombre}`} checked={!fuera[f.sku]} disabled={bloqueado} onChange={(e) => tildar(f.sku, e.target.checked)} /></td>
                    <td className="mono">{f.sku}</td>
                    <td>{f.nombre}</td>
                    <td>{pesos(f.precio)}</td>
                    <td className="der">{f.stock}</td>
                    <td className="der">{f.impresas}</td>
                    <td className="der">
                      <input type="number" inputMode="numeric" min={0} max={MAX_POR_PRENDA} style={{ width: 70 }} disabled={bloqueado}
                        value={cant[f.sku] ?? String(porDefecto(f))} aria-label={`Etiquetas de ${f.nombre}`}
                        onChange={(e) => setCant((c) => ({ ...c, [f.sku]: e.target.value }))}
                        onFocus={(e) => e.currentTarget.select()} onWheel={(e) => e.currentTarget.blur()} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {paginas > 1 && (
              <div className="fila" style={{ marginTop: 8, gap: 12, alignItems: "center" }}>
                <button className="chico" disabled={pagina === 0} onClick={() => setPagina((p) => p - 1)}>‹ Anterior</button>
                <span className="aviso">Página {pagina + 1} de {paginas}</span>
                <button className="chico" disabled={pagina >= paginas - 1} onClick={() => setPagina((p) => p + 1)}>Siguiente ›</button>
              </div>
            )}
            <p className="nota">0 = no imprimir esa prenda. Se imprimen todas las tildadas, de todas las páginas.</p>
          </>
        )}
      </div>

      <div className="solo-impresion" aria-hidden="true"
        style={{ "--etq-w": `${empresa.etiquetaMm.ancho}mm`, "--etq-h": `${altoEtiq}mm` } as React.CSSProperties}>
        {ventana.map((d, i) => <div key={i} className="giro"><Etiqueta {...d} /></div>)}
      </div>
    </>
  );
}
