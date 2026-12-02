"use client";
import { useEffect, useRef, useState } from "react";
import { activarPrecioNuevo, contarPrenda, corregirControl, datosControl, terminarControl } from "@/app/actions";
import { useSesion } from "@/components/SesionContext";
import { Etiqueta, type DatosEtiqueta } from "@/components/Etiqueta";
import { empresa } from "@/lib/empresa.config";
import { anotarEtiquetas, enviarEtiquetas } from "@/lib/enviarEtiquetas";
import { useAltoEtiqueta, useEscaner, useModoEtiquetas, useSucursal } from "@/lib/hooks";
import { imprimir } from "@/lib/imprimir";
import type { FilaControl } from "@/lib/control";
import { fechaCorta, nombreSucursal, pesos } from "@/lib/util";

// Control de stock del local: pickear (suma 1) o escribir cuantas hay, ver la diferencia, corregir el stock y reetiquetar.
type Ok = Extract<Awaited<ReturnType<typeof datosControl>>, { ok: true }>;
type Ver = "todas" | "sin_contar" | "diferencia" | "etiqueta";
const ES_SKU = /^[a-z]{3}\d{6}$/i;
const POR_PAGINA = 100;
const TANDA = 300;

export default function ControlStock() {
  const sesion = useSesion();
  const elige = sesion?.sucursalFija === null;
  const [sucGuardada] = useSucursal();
  const [sucElegida, setSucElegida] = useState<string | null>(null);
  const sucursal = sucElegida ?? sucGuardada;
  const [datos, setDatos] = useState<Ok | null>(null);
  const [version, setVersion] = useState(0);
  const [msg, setMsg] = useState<{ texto: string; mala: boolean } | null>(null);
  const [codigo, setCodigo] = useState("");
  const [ultima, setUltima] = useState<string | null>(null);
  const [categoria, setCategoria] = useState("");
  const [ver, setVer] = useState<Ver>("todas");
  const [pagina, setPagina] = useState(0);
  const [editando, setEditando] = useState<Record<string, string>>({});
  const [ocupado, setOcupado] = useState(false);
  const [modoEtiq] = useModoEtiquetas(empresa.impresionEtiquetas);
  const [altoEtiq, setAltoEtiq] = useAltoEtiqueta(empresa.etiquetaMm.alto, empresa.etiquetaAltos);
  const [ventana, setVentana] = useState<DatosEtiqueta[]>([]);
  // Los picks van en fila: si el lector manda dos seguidos, no se pisan.
  const cola = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    let vivo = true;
    datosControl(sucursal).then((r) => { if (!vivo) return; if (r.ok) setDatos(r); else setMsg({ texto: r.motivo, mala: true }); });
    return () => { vivo = false; };
  }, [sucursal, version]);

  const alDia = datos?.sucursal === sucursal ? datos : null;
  const filas = alDia?.filas ?? [];
  const categorias = [...new Map(filas.map((f) => [f.tipo, f.categoria])).entries()];
  const deCategoria = filas.filter((f) => !categoria || f.tipo === categoria);
  const visibles = deCategoria.filter((f) => ver === "todas" || (ver === "sin_contar" && f.contado === null) || (ver === "diferencia" && !!f.diferencia) || (ver === "etiqueta" && (f.precioNuevo || f.cobraViejo !== null)));
  const paginas = Math.max(1, Math.ceil(visibles.length / POR_PAGINA));
  const pag = Math.min(pagina, paginas - 1);
  const contadas = deCategoria.filter((f) => f.contado !== null).length;
  const conDiferencia = deCategoria.filter((f) => f.diferencia);
  const porEtiquetar = deCategoria.filter((f) => f.precioNuevo);
  const listas = deCategoria.filter((f) => f.cobraViejo !== null && !f.precioNuevo);
  const pendientes = filas.filter((f) => f.cobraViejo !== null);
  const dias = Math.max(0, ...pendientes.map((f) => f.diasPendiente));
  const vieja = deCategoria.filter((f) => f.precioNuevo || f.cobraViejo !== null);
  const etiquetasFaltan = porEtiquetar.reduce((s, f) => s + f.faltanEtiquetas, 0);

  function enFila(fn: () => Promise<void>) { cola.current = cola.current.then(fn, fn); }

  function pickear(texto: string) {
    const sku = texto.trim().toUpperCase();
    setCodigo("");
    if (!ES_SKU.test(sku)) return setMsg({ texto: `«${sku}» no es el código de una prenda.`, mala: true });
    enFila(async () => {
      const r = await contarPrenda(sucursal, sku, { sumar: 1 });
      if (!r.ok) return setMsg({ texto: r.motivo, mala: true });
      setUltima(r.sku);
      setMsg({ texto: `${r.nombre}: llevás ${r.contado} · el sistema dice ${r.stock}`, mala: false });
      setVersion((v) => v + 1);
    });
  }
  useEscaner(pickear);

  function fijar(sku: string, valor: string) {
    setEditando((e) => { const n = { ...e }; delete n[sku]; return n; });
    enFila(async () => {
      const r = await contarPrenda(sucursal, sku, { fijar: valor.trim() === "" ? null : Number(valor) });
      if (!r.ok) return setMsg({ texto: r.motivo, mala: true });
      setUltima(sku);
      setVersion((v) => v + 1);
    });
  }

  async function corregir(skus: string[] | null, cuantas: number) {
    if (!window.confirm(`¿Corregir el stock de ${cuantas === 1 ? "esta prenda" : `${cuantas} prendas`} en ${nombreSucursal(sucursal)} con lo que contaste? Queda anotado a tu nombre.`)) return;
    setOcupado(true);
    const r = await corregirControl(sucursal, skus);
    setOcupado(false);
    if (!r.ok) return setMsg({ texto: r.motivo, mala: true });
    setMsg({ texto: `Stock corregido: ${r.corregidas} prenda(s)${r.sobran ? ` · +${r.sobran} que sobraban` : ""}${r.faltan ? ` · −${r.faltan} que faltaban` : ""}.${r.fallas.length ? " No se pudo: " + r.fallas.join(" · ") : ""}`, mala: r.fallas.length > 0 });
    setVersion((v) => v + 1);
  }

  async function activar(lista: FilaControl[]) {
    if (!window.confirm(`¿Ya pegaste las etiquetas nuevas de ${lista.length === 1 ? lista[0].nombre : `${lista.length} prendas`}?\n\nDesde ahora ${nombreSucursal(sucursal)} cobra el precio nuevo.`)) return;
    setOcupado(true);
    const r = await activarPrecioNuevo(sucursal, lista.map((f) => f.sku));
    setOcupado(false);
    setMsg(r.ok ? { texto: `Listo: ${r.prendas} prenda(s) ya se cobran con el precio nuevo.`, mala: false } : { texto: r.motivo, mala: true });
    setVersion((v) => v + 1);
  }

  async function terminar() {
    if (!window.confirm(`¿Terminar el control de ${nombreSucursal(sucursal)}? ${conDiferencia.length ? `Quedan ${conDiferencia.length} diferencia(s) SIN corregir.` : "Queda guardado."}`)) return;
    const r = await terminarControl(sucursal);
    if (!r.ok) return setMsg({ texto: r.motivo, mala: true });
    setMsg({ texto: `Control terminado: ${r.prendas} prenda(s) contadas.`, mala: false });
    setUltima(null);
    setVersion((v) => v + 1);
  }

  // Imprime en tandas y anota lo que va saliendo; si se corta, lo que falta sigue marcado en la lista.
  async function etiquetar(lista: { fila: FilaControl; cantidad: number }[]) {
    const total = lista.reduce((s, x) => s + x.cantidad, 0);
    if (total === 0) return setMsg({ texto: "No hay etiquetas para imprimir.", mala: true });
    if (total > 100 && !window.confirm(`Vas a imprimir ${total} etiquetas. Revisá que haya rollo. ¿Imprimir?`)) return;
    setOcupado(true);
    const todas = lista.flatMap(({ fila, cantidad }) => Array.from({ length: cantidad }, () => ({ sku: fila.sku, nombre: fila.nombre, precios: fila.precios, altoMm: altoEtiq })));
    let salieron = 0;
    try {
      for (let i = 0; i < todas.length; i += TANDA) {
        const tanda = todas.slice(i, i + TANDA);
        setMsg({ texto: `Imprimiendo… ${i} de ${total}`, mala: false });
        if (modoEtiq === "ventana") {
          setVentana(tanda);
          await new Promise((r) => setTimeout(r, 400));
          imprimir(`${empresa.etiquetaMm.ancho}mm ${altoEtiq}mm`);
          setVentana([]);
        } else await enviarEtiquetas(tanda, modoEtiq);
        salieron += tanda.length;
        const n = new Map<string, number>();
        for (const t of tanda) n.set(t.sku, (n.get(t.sku) ?? 0) + 1);
        await anotarEtiquetas("control", [...n].map(([sku, cantidad]) => ({ sku, cantidad })), sucursal);
      }
      setMsg({ texto: `Listo: ${total} etiqueta(s) enviadas a la impresora. El stock no cambió.`, mala: false });
    } catch (e) {
      setMsg({ texto: `Se cortó la impresión (salieron ${salieron} de ${total}): ${e instanceof Error ? e.message : "no se pudo imprimir"}`, mala: true });
    }
    setOcupado(false);
    setVersion((v) => v + 1);
  }
  const cuantasDe = (f: FilaControl) => f.contado ?? f.stock;

  return (
    <>
      <div className="no-print" style={{ display: "grid", gap: 12 }}>
        <div>
          <h1>Control de stock · {nombreSucursal(sucursal)}</h1>
          <p className="aviso" style={{ marginTop: -8 }}>Pickeá cada prenda (o escribí cuántas hay). Podés ir por categoría y dejarlo a medias: queda guardado. «Corregir» pasa lo contado al stock. Lo que no contás no se toca.</p>
        </div>
        <div className="fila" style={{ gap: 12, flexWrap: "wrap" }}>
          {elige && (
            <select value={sucursal} onChange={(e) => { setSucElegida(e.target.value); setMsg(null); setPagina(0); }}>
              {empresa.sucursales.map((s) => <option key={s.id} value={s.id}>{s.nombre}</option>)}
            </select>
          )}
          <select value={categoria} onChange={(e) => { setCategoria(e.target.value); setPagina(0); }}>
            <option value="">Todas las categorías</option>
            {categorias.map(([c, n]) => <option key={c} value={c}>{n}</option>)}
          </select>
          <select value={altoEtiq} onChange={(e) => setAltoEtiq(Number(e.target.value))} title="Rollo de etiquetas de esta PC">
            {empresa.etiquetaAltos.map((a) => <option key={a} value={a}>Rollo {empresa.etiquetaMm.ancho} x {a}</option>)}
          </select>
        </div>
        <form className="fila" onSubmit={(e) => { e.preventDefault(); if (codigo.trim()) pickear(codigo); }}>
          <input type="text" value={codigo} autoFocus autoComplete="off" onChange={(e) => setCodigo(e.target.value)} placeholder="Pickeá una prenda (o escribí su código)" style={{ flex: 1, minWidth: 200, fontSize: 18 }} />
          <button className="principal" type="submit">Contar</button>
        </form>
        {msg && <p className={`alerta${msg.mala ? " mala" : ""}`} role="status" style={{ margin: 0, fontSize: 16 }}>{msg.texto}</p>}

        {pendientes.length > 0 && (
          <p className={`alerta${dias >= 3 ? " mala" : ""}`} style={{ margin: 0 }}>
            <strong>{pendientes.length} prenda(s) con precio nuevo sin activar</strong>{dias >= 3 ? ` hace ${dias} días` : ""}. Imprimí las etiquetas, pegalas y tocá «Ya las pegué». Hasta entonces acá se cobra el precio anterior.
          </p>
        )}
        {alDia && (
          <div className="tarjeta" style={{ display: "grid", gap: 8 }}>
            <strong>{contadas} de {deCategoria.length} prendas contadas{categoria ? " en esta categoría" : ""}</strong>
            <progress value={contadas} max={Math.max(1, deCategoria.length)} style={{ width: "100%" }} />
            <div className="fila" style={{ gap: 6, flexWrap: "wrap" }}>
              {([["todas", `Todas (${deCategoria.length})`], ["sin_contar", `Sin contar (${deCategoria.length - contadas})`], ["diferencia", `Con diferencia (${conDiferencia.length})`], ["etiqueta", `Precio nuevo (${vieja.length})`]] as [Ver, string][]).map(([v, t]) => (
                <button key={v} className={`chico ${ver === v ? "on" : ""}`} onClick={() => { setVer(v); setPagina(0); }}>{t}</button>
              ))}
            </div>
            <div className="fila" style={{ gap: 8, flexWrap: "wrap" }}>
              {conDiferencia.length > 0 && <button className="principal" disabled={ocupado} onClick={() => corregir(conDiferencia.map((f) => f.sku), conDiferencia.length)}>Corregir stock ({conDiferencia.length})</button>}
              {etiquetasFaltan > 0 && <button className="principal" disabled={ocupado} onClick={() => etiquetar(porEtiquetar.map((fila) => ({ fila, cantidad: fila.faltanEtiquetas })))}>Imprimir las {etiquetasFaltan} etiquetas con precio nuevo{categoria ? " de esta categoría" : ""}</button>}
              {listas.length > 0 && <button className="principal" disabled={ocupado} onClick={() => activar(listas)}>Ya las pegué: activar precio nuevo ({listas.length})</button>}
              {alDia.abierto && <button disabled={ocupado} onClick={terminar}>Terminar control</button>}
            </div>
            {alDia.abierto && <span className="aviso">Control empezado el {fechaCorta(alDia.abierto.desde)} por {alDia.abierto.por}.</span>}
          </div>
        )}

        <div className="tarjeta" style={{ overflowX: "auto" }}>
          {!alDia ? <p className="aviso">Cargando…</p> : visibles.length === 0 ? <p className="aviso">No hay prendas con este filtro.</p> : (
            <table>
              <thead><tr><th></th><th>Prenda</th><th className="der">Sistema</th><th className="der">Contadas</th><th className="der">Diferencia</th><th>Etiquetas</th></tr></thead>
              <tbody>
                {visibles.slice(pag * POR_PAGINA, (pag + 1) * POR_PAGINA).map((f) => (
                  <tr key={f.sku} style={f.sku === ultima ? { background: "rgba(110,160,255,.18)" } : undefined}>
                    <td aria-label={f.contado === null ? "Sin contar" : f.diferencia ? "Con diferencia" : "Contada"}>{f.contado === null ? "⬜" : f.diferencia ? "⚠️" : "✅"}</td>
                    <td><strong>{f.nombre}</strong><br /><span className="interno">{f.sku} · {f.cobraViejo !== null ? <>cobra {pesos(f.cobraViejo)} · nuevo <strong>{pesos(f.precio)}</strong></> : pesos(f.precio)}</span></td>
                    <td className="der">{f.stock}</td>
                    <td className="der">
                      <input type="number" inputMode="numeric" min={0} style={{ width: 76 }} aria-label={`Contadas de ${f.nombre}`} value={editando[f.sku] ?? (f.contado === null ? "" : String(f.contado))}
                        onChange={(e) => setEditando((x) => ({ ...x, [f.sku]: e.target.value }))} onWheel={(e) => e.currentTarget.blur()}
                        onBlur={() => { if (editando[f.sku] !== undefined) fijar(f.sku, editando[f.sku]); }}
                        onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />
                      {f.contado === null && <button className="chico" onClick={() => fijar(f.sku, String(f.stock))} title="Hay las que dice el sistema">✓ {f.stock}</button>}
                    </td>
                    <td className="der">{f.corregido ? <span className="aviso">corregido</span> : f.diferencia ? <><strong className="error">{f.diferencia > 0 ? "+" : ""}{f.diferencia}</strong> <button className="chico" disabled={ocupado} onClick={() => corregir([f.sku], 1)}>Corregir</button></> : f.contado === null ? "—" : "0"}</td>
                    <td>
                      {f.precioNuevo && <><span className="alerta" style={{ fontSize: 12, padding: "2px 6px" }}>Etiqueta vieja</span><br /></>}
                      <button className="chico" disabled={ocupado || cuantasDe(f) === 0} onClick={() => etiquetar([{ fila: f, cantidad: f.precioNuevo ? f.faltanEtiquetas : cuantasDe(f) }])}>Imprimir {f.precioNuevo ? f.faltanEtiquetas : cuantasDe(f)}</button>
                      {f.cobraViejo !== null && !f.precioNuevo && <button className="chico on" disabled={ocupado} onClick={() => activar([f])}>Ya las pegué</button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {paginas > 1 && (
            <div className="fila" style={{ marginTop: 8, gap: 12 }}>
              <button className="chico" disabled={pag === 0} onClick={() => setPagina(pag - 1)}>‹ Anterior</button>
              <span className="aviso">Página {pag + 1} de {paginas}</span>
              <button className="chico" disabled={pag >= paginas - 1} onClick={() => setPagina(pag + 1)}>Siguiente ›</button>
            </div>
          )}
        </div>

        {!!alDia?.historial.length && (
          <details className="tarjeta">
            <summary>Controles anteriores ({alDia.historial.length})</summary>
            <ul>{alDia.historial.map((h) => <li key={h.id}>{fechaCorta(h.hasta)} · {h.por} · {h.prendas} prenda(s) contadas, {h.corregidas} corregidas</li>)}</ul>
          </details>
        )}
      </div>
      <div className="solo-impresion" aria-hidden="true" style={{ "--etq-w": `${empresa.etiquetaMm.ancho}mm`, "--etq-h": `${altoEtiq}mm` } as React.CSSProperties}>
        {ventana.map((d, i) => <div key={i} className="giro"><Etiqueta {...d} /></div>)}
      </div>
    </>
  );
}
