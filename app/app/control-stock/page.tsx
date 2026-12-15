"use client";
import { Suspense, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { activarPrecioNuevo, contarPrenda, corregirControl, datosControl, terminarControl } from "@/app/actions";
import { useSesion } from "@/components/SesionContext";
import { Etiqueta, type DatosEtiqueta } from "@/components/Etiqueta";
import { empresa } from "@/lib/empresa.config";
import { anotarEtiquetas, confirmarSiRepite, enviarEtiquetas } from "@/lib/enviarEtiquetas";
import { useAltoEtiqueta, useEscaner, useModoEtiquetas, useSucursal } from "@/lib/hooks";
import { imprimir } from "@/lib/imprimir";
import type { FilaControl } from "@/lib/control";
import { fechaCorta, nombreSucursal, normalizar, pesos } from "@/lib/util";

// Control de stock del local: pickear (suma 1) o escribir cuantas hay, ver la diferencia, corregir el stock y reetiquetar.
type Ok = Extract<Awaited<ReturnType<typeof datosControl>>, { ok: true }>;
type Ver = "todas" | "atrasadas" | "sin_contar" | "diferencia" | "falta_imprimir" | "para_activar";
// Dos trabajos distintos: solo controlar el stock (etiquetas al precio que se cobra hoy) o controlar y pasar a los precios nuevos.
type Modo = "stock" | "precios";
const ES_SKU = /^[a-z]{3}\d{6}$/i;
const POR_PAGINA = 100;
const CICLO = empresa.controlCiclo === "mes" ? { pasado: "el mes pasado", nombre: "mes", arranca: "el día 1" } : { pasado: "la semana pasada", nombre: "semana", arranca: "cada lunes" };

// Buscar sin contar: cada palabra tiene que estar en el nombre o en el codigo ("198" trae REM000198, "jean" trae los jeans).
// "rem198" tambien sirve: se completa con ceros como el codigo real.
function coincide(f: { sku: string; nombre: string }, consulta: string) {
  const sku = f.sku.toLowerCase(), nombre = normalizar(f.nombre);
  return normalizar(consulta).split(" ").every((p) => {
    const m = /^([a-z]{3})(\d{1,6})$/.exec(p);
    return sku.includes(p) || nombre.includes(p) || (m !== null && sku === m[1] + m[2].padStart(6, "0"));
  });
}
const TANDA = 300;

export default function ControlStockPagina() {
  return <Suspense><ControlStock /></Suspense>;
}

function ControlStock() {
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
  const [buscar, setBuscar] = useState("");
  const [ver, setVer] = useState<Ver>("todas");
  const [modo, setModo] = useState<Modo>("stock");
  // El cartel de arriba entra directo a "Control por aumento".
  const pedido = useSearchParams().get("modo");
  useEffect(() => { if (pedido === "aumento") setModo("precios"); }, [pedido]);
  const [cuantas, setCuantas] = useState<Record<string, string>>({}); // cuantas etiquetas imprimir de cada prenda (editable)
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
  const pendientes = filas.filter((f) => f.pendiente);
  const urgentes = pendientes.filter((f) => f.urgente).length;
  const conPrecioNuevo = filas.filter((f) => f.pendiente || f.precioNuevo);
  const delModo = modo === "precios" ? conPrecioNuevo : filas;
  const categorias = [...new Map(delModo.map((f) => [f.tipo, f.categoria])).entries()];
  const deCategoria = delModo.filter((f) => !categoria || f.tipo === categoria);
  const buscando = normalizar(buscar) !== "";
  // Buscando se ve todo lo que coincide, sin importar la categoria ni el filtro de abajo: es para encontrar UNA prenda.
  const visibles = buscando ? delModo.filter((f) => coincide(f, buscar)) : deCategoria.filter((f) => ver === "todas" || (ver === "sin_contar" && f.contado === null) || (ver === "diferencia" && !!f.diferencia)
    || (ver === "atrasadas" && f.atrasada && f.contado === null) || (ver === "falta_imprimir" && f.precioNuevo) || (ver === "para_activar" && f.pendiente && !f.precioNuevo));
  // Lo que no se controlo el ciclo pasado va primero (el resto sigue por categoria).
  const primero = (f: FilaControl) => (f.atrasada && f.contado === null ? 0 : 1);
  if (!buscando) visibles.sort((a, b) => primero(a) - primero(b));
  const paginas = Math.max(1, Math.ceil(visibles.length / POR_PAGINA));
  const pag = Math.min(pagina, paginas - 1);
  const atrasadas = deCategoria.filter((f) => f.atrasada && f.contado === null);
  const contadas = deCategoria.filter((f) => f.contado !== null).length;
  const conDiferencia = deCategoria.filter((f) => f.diferencia);
  const porEtiquetar = deCategoria.filter((f) => f.precioNuevo);
  const listas = deCategoria.filter((f) => f.pendiente && !f.precioNuevo);
  const dias = Math.max(0, ...pendientes.map((f) => f.diasPendiente));
  const etiquetasFaltan = porEtiquetar.reduce((s, f) => s + f.faltanEtiquetas, 0);
  const cambiarModo = (m: Modo) => { setModo(m); setVer("todas"); setCategoria(""); setBuscar(""); setPagina(0); setCuantas({}); setMsg(null); };

  function enFila(fn: () => Promise<void>) { cola.current = cola.current.then(fn, fn); }

  function pickear(texto: string) {
    const sku = texto.trim().toUpperCase();
    setCodigo("");
    if (!ES_SKU.test(sku)) return setMsg({ texto: `«${sku}» no es el código de una prenda. Para buscar por nombre o número usá el cuadro «Buscar una prenda».`, mala: true });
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
  // Modo "stock": sale el precio que se cobra hoy en el local (para reponer etiquetas perdidas). Modo "precios": sale el precio nuevo.
  async function etiquetar(lista: { fila: FilaControl; cantidad: number }[]) {
    const total = lista.reduce((s, x) => s + x.cantidad, 0);
    if (total === 0) return setMsg({ texto: "No hay etiquetas para imprimir.", mala: true });
    if (total > 100 && !window.confirm(`Vas a imprimir ${total} etiquetas. Revisá que haya rollo. ¿Imprimir?`)) return;
    if (!confirmarSiRepite(lista.map((x) => ({ sku: x.fila.sku, cantidad: x.cantidad })))) return;
    setOcupado(true);
    const todas = lista.flatMap(({ fila, cantidad }) => Array.from({ length: cantidad }, () => ({ sku: fila.sku, nombre: fila.nombre, precios: modo === "precios" ? fila.precios : fila.preciosActuales, altoMm: altoEtiq })));
    // Una etiqueta con el precio viejo no cuenta como reetiquetado: no se anota.
    const noCuenta = new Set(modo === "stock" ? lista.filter((x) => x.fila.cobraViejo !== null).map((x) => x.fila.sku) : []);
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
        for (const t of tanda) if (!noCuenta.has(t.sku)) n.set(t.sku, (n.get(t.sku) ?? 0) + 1);
        await anotarEtiquetas("control", [...n].map(([sku, cantidad]) => ({ sku, cantidad })), sucursal);
      }
      setMsg({ texto: `Listo: ${total} etiqueta(s) enviadas a la impresora. El stock no cambió.`, mala: false });
    } catch (e) {
      setMsg({ texto: `Se cortó la impresión (salieron ${salieron} de ${total}): ${e instanceof Error ? e.message : "no se pudo imprimir"}`, mala: true });
    }
    setOcupado(false);
    setVersion((v) => v + 1);
  }
  const sugeridas = (f: FilaControl) => (modo === "precios" && f.precioNuevo ? f.faltanEtiquetas : f.contado ?? f.stock);
  const aImprimir = (f: FilaControl) => {
    const v = cuantas[f.sku];
    if (v === undefined) return sugeridas(f);
    const n = parseInt(v);
    return Number.isFinite(n) ? Math.min(999, Math.max(0, n)) : 0;
  };

  return (
    <>
      <div className="no-print" style={{ display: "grid", gap: 12 }}>
        <div>
          <h1>Control de stock · {nombreSucursal(sucursal)}</h1>
          <p className="aviso" style={{ marginTop: -8 }}>Dos formas de contar: con la pickeadora (suma 1 por cada pickeo) o buscando la prenda y escribiendo cuántas hay. El control se renueva solo {CICLO.arranca}: lo que no controlaste {CICLO.pasado} aparece primero. Podés ir por categoría y dejarlo a medias: queda guardado. «Corregir» pasa lo contado al stock. Lo que no contás no se toca.</p>
        </div>
        <div className="fila" style={{ gap: 8, flexWrap: "wrap" }}>
          <button className={modo === "stock" ? "principal" : ""} onClick={() => cambiarModo("stock")}>Auditar</button>
          <button className={modo === "precios" ? "principal" : ""} onClick={() => cambiarModo("precios")}>Control por aumento{conPrecioNuevo.length ? ` (${conPrecioNuevo.length})` : ""}</button>
        </div>
        <span className="aviso">{modo === "stock" ? "Auditar: controlar el stock con la lista (contar, corregir y reponer etiquetas perdidas con el precio de hoy)." : "Control por aumento: las prendas que cambiaron de precio y todavía no reetiquetaste. Imprimís, pegás sobre las viejas y tocás «Ya las pegué»."}</span>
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
        <strong style={{ fontSize: 18, marginBottom: -6 }}>📷 CONTAR CON LA PICKEADORA <span className="aviso">· cada vez que pickeás suma 1</span></strong>
        <form className="fila" onSubmit={(e) => { e.preventDefault(); if (codigo.trim()) pickear(codigo); }}>
          <input type="text" value={codigo} autoFocus autoComplete="off" onChange={(e) => setCodigo(e.target.value)} placeholder="Pasá la pickeadora acá (o escribí el código)" style={{ flex: 1, minWidth: 200, fontSize: 18 }} />
          <button className="principal" type="submit">Sumar 1</button>
        </form>
        <strong style={{ fontSize: 18, marginBottom: -6 }}>🔍 BUSCAR PRENDA <span className="aviso">· solo para encontrarla, no suma nada</span></strong>
        <div className="fila" style={{ gap: 8 }}>
          <input type="search" value={buscar} autoComplete="off" aria-label="Buscar una prenda" onChange={(e) => { setBuscar(e.target.value); setPagina(0); }}
            placeholder="Escribí el nombre o el número, ej. jean o 198" style={{ flex: 1, minWidth: 200, fontSize: 18 }} />
          {buscando && <button onClick={() => { setBuscar(""); setPagina(0); }}>Borrar búsqueda</button>}
        </div>
        {buscando && alDia && <span className="aviso">{visibles.length === 0 ? "No hay ninguna prenda así" : `${visibles.length} prenda(s) con «${buscar.trim()}»`} (en todas las categorías). Para contarla, escribí cuántas hay en «¿Cuántas tengo?», o tocá ✓ si hay las que dice el sistema.</span>}
        {msg && <p className={`alerta${msg.mala ? " mala" : ""}`} role="status" style={{ margin: 0, fontSize: 16 }}>{msg.texto}</p>}

        {modo === "precios" && alDia && conPrecioNuevo.length === 0 && <p className="alerta" style={{ margin: 0 }}>No hay precios nuevos para actualizar en este local.</p>}
        {pendientes.length > 0 && (
          <p className={`alerta${dias >= 3 ? " mala" : ""}`} style={{ margin: 0 }}>
            <strong>{pendientes.length} prenda(s) con precio nuevo sin activar</strong>{dias >= 3 ? ` hace ${dias} días` : ""}. {urgentes > 0 && <strong>{urgentes} urgente(s): la caja ya cobra distinto de la etiqueta. </strong>}
            {modo === "stock" ? <button className="chico" onClick={() => cambiarModo("precios")}>Ir a actualizar precios</button> : "Imprimí las etiquetas, pegalas y tocá «Ya las pegué». Hasta entonces acá se cobra el precio anterior."}
          </p>
        )}
        {alDia && (
          <div className="tarjeta" style={{ display: "grid", gap: 8 }}>
            <strong>{contadas} de {deCategoria.length} prendas contadas{categoria ? " en esta categoría" : ""}</strong>
            <progress value={contadas} max={Math.max(1, deCategoria.length)} style={{ width: "100%" }} />
            <div className="fila" style={{ gap: 6, flexWrap: "wrap" }}>
              {([["todas", `Todas (${deCategoria.length})`], ...(modo === "stock" && atrasadas.length ? [["atrasadas", `Quedaron de ${CICLO.pasado} (${atrasadas.length})`]] : []), ["sin_contar", `Sin contar (${deCategoria.length - contadas})`], ["diferencia", `Con diferencia (${conDiferencia.length})`],
                ...(modo === "precios" ? [["falta_imprimir", `Falta imprimir (${porEtiquetar.length})`], ["para_activar", `Listas para activar (${listas.length})`]] : [])] as [Ver, string][]).map(([v, t]) => (
                <button key={v} className={`chico ${ver === v ? "on" : ""}`} onClick={() => { setVer(v); setPagina(0); }}>{t}</button>
              ))}
            </div>
            <div className="fila" style={{ gap: 8, flexWrap: "wrap" }}>
              {conDiferencia.length > 0 && <button className="principal" disabled={ocupado} onClick={() => corregir(conDiferencia.map((f) => f.sku), conDiferencia.length)}>Corregir stock ({conDiferencia.length})</button>}
              {modo === "precios" && etiquetasFaltan > 0 && <button className="principal" disabled={ocupado} onClick={() => etiquetar(porEtiquetar.map((fila) => ({ fila, cantidad: fila.faltanEtiquetas })))}>Imprimir las {etiquetasFaltan} etiquetas con precio nuevo{categoria ? " de esta categoría" : ""}</button>}
              {modo === "precios" && listas.length > 0 && <button className="principal" disabled={ocupado} onClick={() => activar(listas)}>Ya las pegué: activar precio nuevo ({listas.length})</button>}
              {alDia.abierto && <button disabled={ocupado} onClick={terminar}>Terminar control</button>}
            </div>
            {alDia.abierto && <span className="aviso">Control empezado el {fechaCorta(alDia.abierto.desde)} por {alDia.abierto.por}.</span>}
          </div>
        )}

        <div className="tarjeta" style={{ overflowX: "auto" }}>
          {!alDia ? <p className="aviso">Cargando…</p> : visibles.length === 0 ? <p className="aviso">{buscando ? `No hay prendas con «${buscar.trim()}».` : "No hay prendas con este filtro."}</p> : (
            <table>
              <thead><tr><th></th><th>Prenda</th><th className="der">Sistema</th><th className="der">¿Cuántas tengo?</th><th className="der">Diferencia</th><th>Etiquetas a imprimir</th></tr></thead>
              <tbody>
                {visibles.slice(pag * POR_PAGINA, (pag + 1) * POR_PAGINA).map((f) => (
                  <tr key={f.sku} style={f.sku === ultima ? { background: "rgba(110,160,255,.18)" } : undefined}>
                    <td aria-label={f.contado === null ? "Sin contar" : f.diferencia ? "Con diferencia" : "Contada"}>{f.contado === null ? "⬜" : f.diferencia ? "⚠️" : "✅"}</td>
                    <td><strong>{f.nombre}</strong><br /><span className="interno">{f.sku} · {f.cobraViejo === null ? pesos(f.precio) : modo === "stock" ? pesos(f.cobraViejo) : <>cobra {pesos(f.cobraViejo)} · nuevo <strong>{pesos(f.precio)}</strong></>}</span>{f.atrasada && f.contado === null && modo === "stock" && <><br /><span className="alerta" style={{ fontSize: 12, padding: "1px 6px", whiteSpace: "nowrap" }}>⏰ sin controlar {CICLO.pasado}</span></>}</td>
                    <td className="der">{f.stock}</td>
                    <td className="der">
                      <input type="number" inputMode="numeric" min={0} style={{ width: 76 }} aria-label={`Contadas de ${f.nombre}`} value={editando[f.sku] ?? (f.contado === null ? "" : String(f.contado))}
                        onChange={(e) => setEditando((x) => ({ ...x, [f.sku]: e.target.value }))} onWheel={(e) => e.currentTarget.blur()}
                        onBlur={() => { if (editando[f.sku] !== undefined) fijar(f.sku, editando[f.sku]); }}
                        onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />
                      {f.contado === null && <button className="chico" onClick={() => fijar(f.sku, String(f.stock))} title="Hay las que dice el sistema">✓ {f.stock}</button>}
                      {f.contado !== null && !f.corregido && <button className="chico" onClick={() => fijar(f.sku, "")} title="Borrar lo contado (lo anotaste mal)">✕</button>}
                    </td>
                    <td className="der">{f.corregido ? <span className="aviso">corregido</span> : f.diferencia ? <><strong className="error">{f.diferencia > 0 ? "+" : ""}{f.diferencia}</strong> <button className="chico" disabled={ocupado} onClick={() => corregir([f.sku], 1)}>Corregir</button></> : f.contado === null ? "—" : "0"}</td>
                    <td>
                      {f.urgente && <><span className="alerta mala" style={{ fontSize: 12, padding: "2px 6px" }}>Urgente: etiqueta mal, la caja ya cobra {pesos(f.precio)}</span><br /></>}
                      {modo === "precios" && f.precioNuevo && <><span className="alerta" style={{ fontSize: 12, padding: "2px 6px" }}>Faltan {f.faltanEtiquetas}</span><br /></>}
                      <span className="fila" style={{ gap: 6, whiteSpace: "nowrap" }}>
                        <input type="number" inputMode="numeric" min={0} max={999} style={{ width: 70 }} aria-label={`Etiquetas a imprimir de ${f.nombre}`}
                          value={cuantas[f.sku] ?? String(sugeridas(f))} onChange={(e) => setCuantas((c) => ({ ...c, [f.sku]: e.target.value }))}
                          onFocus={(e) => e.currentTarget.select()} onWheel={(e) => e.currentTarget.blur()} />
                        <button className="chico" disabled={ocupado || aImprimir(f) === 0} onClick={() => etiquetar([{ fila: f, cantidad: aImprimir(f) }])}>Imprimir</button>
                      </span>
                      {modo === "precios" && f.pendiente && !f.precioNuevo && <button className="chico on" disabled={ocupado} onClick={() => activar([f])}>Ya las pegué</button>}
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
