"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { activarSucursalForzado, aplicarCambioPrecios, buscarPrendasPrecio, datosPrecios, deshacerCambioPrecios, vistaCambioPrecios } from "@/app/actions";
import { useDebounced } from "@/lib/hooks";
import type { Modo } from "@/lib/precios";
import { fmtMonto, nombreSucursal, pesos, soloDigitos } from "@/lib/util";

// Cambiar precios: elegir prendas (Deposito u Oficina) o toda la ropa (solo admin); porcentaje, sumar pesos o precio a mano.
// Cada local sigue cobrando el precio de su etiqueta hasta que reetiqueta (Control de stock > Control por aumento).
type Datos = Extract<Awaited<ReturnType<typeof datosPrecios>>, { ok: true }>;
type Vista = Extract<Awaited<ReturnType<typeof vistaCambioPrecios>>, { ok: true }>["vista"];
type Prenda = Extract<Awaited<ReturnType<typeof buscarPrendasPrecio>>, { ok: true }>["prendas"][number];
const fecha = (iso: string) => new Date(iso).toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", dateStyle: "short", timeStyle: "short" });
const ORIGEN: Record<string, string> = { oficina: "Oficina", deposito: "Depósito", carga: "Carga", buscar: "Edición", api: "API" };

export function CambiarPrecios() {
  const [datos, setDatos] = useState<Datos | null>(null);
  const [alcance, setAlcance] = useState<"elegidas" | "todo">("elegidas");
  const [q, setQ] = useState("");
  const dq = useDebounced(q);
  const [categoria, setCategoria] = useState("");
  const [hallados, setHallados] = useState<Prenda[]>([]);
  const [elegidas, setElegidas] = useState<Record<string, Prenda>>({});
  const [antesDe, setAntesDe] = useState("");
  const [modo, setModo] = useState<Modo>("porcentaje");
  const [valor, setValor] = useState("");
  const [redondeo, setRedondeo] = useState(100);
  const [vista, setVista] = useState<{ clave: string; v: Vista } | null>(null);
  const [msg, setMsg] = useState<{ texto: string; mala: boolean } | null>(null);
  const [version, setVersion] = useState(0);
  const [ocupado, setOcupado] = useState(false);

  useEffect(() => {
    let vivo = true;
    datosPrecios().then((r) => { if (!vivo) return; if (r.ok) setDatos(r); else setMsg({ texto: r.motivo, mala: true }); });
    return () => { vivo = false; };
  }, [version]);
  const buscando = alcance === "elegidas" && (dq.trim().length >= 2 || !!categoria);
  useEffect(() => {
    if (!buscando) return;
    let vivo = true;
    buscarPrendasPrecio(dq, categoria).then((r) => vivo && r.ok && setHallados(r.prendas));
    return () => { vivo = false; };
  }, [dq, categoria, buscando, version]);

  const lista = buscando ? hallados : [];
  const skus = Object.keys(elegidas);
  const n = modo === "porcentaje" ? Number(valor.replace(",", ".")) : Number(valor);
  const sel = alcance === "todo" ? { todo: true, tipo: categoria, antesDe } : { skus };
  const regla = { modo, valor: n, redondeo: modo === "precio" ? 1 : redondeo };
  const clave = JSON.stringify([sel, regla]);
  const v = vista?.clave === clave ? vista.v : null;
  const listo = n > 0 && (alcance === "todo" || skus.length > 0);
  const textoRegla = modo === "porcentaje" ? `+${valor}%` : modo === "monto" ? `+${pesos(n || 0)}` : `precio ${pesos(n || 0)}`;

  async function ver(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    setOcupado(true);
    const r = await vistaCambioPrecios(sel, regla);
    setOcupado(false);
    if (!r.ok) return setMsg({ texto: r.motivo, mala: true });
    setVista({ clave, v: r.vista });
  }
  async function aplicar() {
    if (!v) return;
    if (!window.confirm(`¿Aplicar ${textoRegla} a ${v.prendas} prenda(s)${alcance === "todo" ? " (toda la ropa de la selección)" : ""}?\n\nCada local sigue cobrando el precio viejo hasta que imprima las etiquetas nuevas y confirme.`)) return;
    setOcupado(true);
    const r = await aplicarCambioPrecios(sel, regla, v.prendas);
    setOcupado(false);
    if (!r.ok) return setMsg({ texto: r.motivo, mala: true });
    setMsg({ texto: `Listo: ${r.prendas} prenda(s) con precio nuevo. Los locales las ven en «Control por aumento».`, mala: false });
    setVista(null); setValor(""); setElegidas({}); setVersion((x) => x + 1);
  }
  async function deshacer(id: number) {
    if (!window.confirm("¿Deshacer este cambio? Los precios vuelven a como estaban antes.")) return;
    setOcupado(true);
    const r = await deshacerCambioPrecios(id);
    setOcupado(false);
    if (!r.ok) return setMsg({ texto: r.motivo, mala: true });
    setMsg({ texto: `Deshecho en ${r.prendas} prenda(s).${r.sinTocar.length ? ` No se tocaron (cambiaron después): ${r.sinTocar.join(", ")}` : ""}`, mala: r.sinTocar.length > 0 });
    setVersion((x) => x + 1);
  }
  async function forzar(sucursal: string, faltan: number) {
    if (!window.confirm(`¿Activar YA los precios nuevos en ${nombreSucursal(sucursal)} (${faltan} prendas)?\n\nLa caja va a cobrar el precio nuevo aunque no hayan pegado las etiquetas.`)) return;
    setOcupado(true);
    const r = await activarSucursalForzado(sucursal);
    setOcupado(false);
    setMsg(r.ok ? { texto: `Precios nuevos activados en ${nombreSucursal(sucursal)} (${r.prendas} prendas).`, mala: false } : { texto: r.motivo, mala: true });
    setVersion((x) => x + 1);
  }
  const tildar = (p: Prenda) => setElegidas((m) => { const x = { ...m }; if (x[p.sku]) delete x[p.sku]; else x[p.sku] = p; return x; });

  return (
    <div style={{ display: "grid", gap: 14 }}>
      <div>
        <h1>Cambiar precios</h1>
        <p className="aviso" style={{ marginTop: -8 }}><strong>Cada local sigue cobrando el precio viejo</strong> hasta que imprime las etiquetas nuevas y toca «Ya las pegué» (<Link href="/control-stock?modo=aumento">Control por aumento</Link>). No cambia ventas hechas ni deudas de clientes.</p>
      </div>
      {datos?.esAdmin && (
        <div className="fila" style={{ gap: 8 }}>
          <button className={alcance === "elegidas" ? "principal" : ""} onClick={() => setAlcance("elegidas")}>Elegir prendas</button>
          <button className={alcance === "todo" ? "principal" : ""} onClick={() => setAlcance("todo")}>Toda la ropa</button>
        </div>
      )}

      <div className="tarjeta" style={{ display: "grid", gap: 10 }}>
        <strong>1. {alcance === "todo" ? "¿A qué ropa?" : "Elegí las prendas"}</strong>
        <div className="fila" style={{ gap: 8, flexWrap: "wrap" }}>
          {alcance === "elegidas" && <input type="text" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar por nombre o código (ej. remera miche)" style={{ flex: 1, minWidth: 220 }} />}
          <select value={categoria} onChange={(e) => setCategoria(e.target.value)}>
            <option value="">Todas las categorías</option>
            {datos?.categorias.map((c) => <option key={c.codigo} value={c.codigo}>{c.nombre}</option>)}
          </select>
          {alcance === "todo" && <label className="fila" style={{ gap: 6 }}><span>Solo la cargada antes del</span><input type="date" value={antesDe} onChange={(e) => setAntesDe(e.target.value)} /></label>}
        </div>
        {alcance === "elegidas" && lista.length > 0 && (
          <div style={{ maxHeight: 300, overflow: "auto" }}>
            <button type="button" className="chico" onClick={() => setElegidas((m) => ({ ...m, ...Object.fromEntries(lista.map((p) => [p.sku, p])) }))}>Tildar los {lista.length} resultados</button>
            {lista.map((p) => (
              <label key={p.sku} className="fila" style={{ gap: 8 }}>
                <input type="checkbox" checked={!!elegidas[p.sku]} onChange={() => tildar(p)} />
                <span>{p.nombre} <span className="interno">{p.sku} · {pesos(p.precio)}{p.efectivo ? ` (efvo ${pesos(p.efectivo)})` : ""} · hay {p.stock}{p.pendiente ? " · sin reetiquetar" : ""}</span></span>
              </label>
            ))}
          </div>
        )}
        {alcance === "elegidas" && skus.length > 0 && (
          <div className="fila" style={{ gap: 6, flexWrap: "wrap" }}>
            <strong>{skus.length} elegida(s):</strong>
            {Object.values(elegidas).slice(0, 30).map((p) => <button key={p.sku} type="button" className="chico on" title="Sacar" onClick={() => tildar(p)}>{p.nombre} · {pesos(p.precio)} ✕</button>)}
            {skus.length > 30 && <span className="aviso">y {skus.length - 30} más</span>}
            <button type="button" className="chico" onClick={() => setElegidas({})}>Sacar todas</button>
          </div>
        )}
      </div>

      <form className="tarjeta fila" onSubmit={ver} style={{ gap: 12, flexWrap: "wrap", alignItems: "end" }}>
        <label className="campo" style={{ margin: 0 }}><span><strong>2. Cómo</strong></span>
          <select value={modo} onChange={(e) => { setModo(e.target.value as Modo); setValor(""); }}>
            <option value="porcentaje">Subir un %</option><option value="monto">Sumar pesos</option>
            {alcance === "elegidas" && <option value="precio">Poner un precio a mano</option>}
          </select></label>
        <label className="campo" style={{ margin: 0 }}><span>{modo === "porcentaje" ? "Cuánto %" : modo === "monto" ? "Cuántos pesos" : "Precio de lista"}</span>
          {modo === "porcentaje"
            ? <input type="text" inputMode="decimal" value={valor} onChange={(e) => setValor(e.target.value.replace(/[^\d.,]/g, ""))} placeholder="20" style={{ width: 110, fontSize: 22 }} />
            : <input type="text" inputMode="numeric" value={fmtMonto(valor)} onChange={(e) => setValor(soloDigitos(e.target.value))} placeholder={modo === "monto" ? "1.000" : "25.000"} style={{ width: 140, fontSize: 22 }} />}
        </label>
        {modo !== "precio" && <label className="campo" style={{ margin: 0 }}><span>Redondear</span>
          <select value={redondeo} onChange={(e) => setRedondeo(Number(e.target.value))}><option value={100}>a $100</option><option value={500}>a $500</option><option value={1}>sin redondear</option></select></label>}
        <button className="principal" disabled={ocupado || !listo}>3. Ver cómo quedaría</button>
      </form>
      {msg && <p className={`alerta${msg.mala ? " mala" : ""}`} role="alert" style={{ margin: 0 }}>{msg.texto}</p>}
      {v && (
        <div className="tarjeta" style={{ display: "grid", gap: 8, overflowX: "auto" }}>
          <strong>Cambian {v.prendas} prenda(s) · {v.conStock} con stock ({v.unidades} unidades para reetiquetar)</strong>
          <table>
            <thead><tr><th>Prenda</th><th className="der">Hoy</th><th className="der">Quedaría</th></tr></thead>
            <tbody>{v.ejemplos.map((x) => <tr key={x.sku}><td>{x.nombre} <span className="interno">{x.sku}</span></td><td className="der">{pesos(x.antes)}{x.efectivoAntes ? ` (efvo ${pesos(x.efectivoAntes)})` : ""}</td><td className="der"><strong>{pesos(x.despues)}</strong>{x.efectivoDespues ? ` (efvo ${pesos(x.efectivoDespues)})` : ""}</td></tr>)}</tbody>
          </table>
          {v.prendas > v.ejemplos.length && <span className="aviso">Se muestran {v.ejemplos.length} de {v.prendas}.</span>}
          <button className="principal boton-cobrar" disabled={ocupado || v.prendas === 0} onClick={aplicar}>Aplicar {textoRegla} a {v.prendas} prenda(s)</button>
        </div>
      )}

      {!!datos?.pendientes.length && (
        <div className="tarjeta" style={{ display: "grid", gap: 6 }}>
          <strong>Falta reetiquetar</strong>
          {datos.pendientes.map((p) => (
            <div key={p.sucursal} className="fila" style={{ gap: 8 }}>
              <span className={p.dias >= 3 ? "error" : undefined}>{nombreSucursal(p.sucursal)}: {p.faltan} prenda(s){p.dias >= 3 ? ` · atrasado (${p.dias} días)` : ""}</span>
              {datos.esAdmin && <button className="chico" disabled={ocupado} onClick={() => forzar(p.sucursal, p.faltan)}>Activar ya</button>}
            </div>
          ))}
        </div>
      )}
      {!!datos?.cambios.length && (
        <div className="tarjeta" style={{ overflowX: "auto" }}>
          <strong>Cambios hechos</strong>
          <table>
            <thead><tr><th>Fecha</th><th>Quién</th><th>Desde</th><th>Cambio</th><th className="der">Prendas</th><th></th></tr></thead>
            <tbody>{datos.cambios.map((a) => (
              <tr key={a.id}><td>{fecha(a.creado)}</td><td>{a.por}</td><td>{ORIGEN[a.origen] ?? a.origen}</td>
                <td>{a.modo === "porcentaje" ? `+${a.pct}%` : a.modo === "monto" ? `+${pesos(a.monto ?? 0)}` : `a ${pesos(a.monto ?? 0)}`}{a.productos === 1 && a.primera ? ` · ${a.primera}` : a.categoria ? ` · ${a.categoria}` : ""}{a.antes_de ? ` · cargada antes del ${a.antes_de.split("-").reverse().join("/")}` : ""}</td>
                <td className="der">{a.productos}</td>
                <td>{a.deshecho ? <span className="aviso">Deshecho {fecha(a.deshecho)}</span> : datos.esAdmin ? <button className="chico" disabled={ocupado} onClick={() => deshacer(a.id)}>Deshacer</button> : null}</td></tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </div>
  );
}
