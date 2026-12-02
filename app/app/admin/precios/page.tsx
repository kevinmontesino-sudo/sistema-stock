"use client";
import { useEffect, useState } from "react";
import { aplicarAumentoPrecios, aumentosHechos, deshacerAumentoPrecios, vistaAumentoPrecios } from "@/app/admin/acciones";
import { pesos } from "@/lib/util";

// Subir todos los precios un porcentaje: primero la vista previa, despues aplicar. El ultimo aumento se puede deshacer.
type Vista = Extract<Awaited<ReturnType<typeof vistaAumentoPrecios>>, { ok: true }>["vista"];
type Hechos = Extract<Awaited<ReturnType<typeof aumentosHechos>>, { ok: true }>;
const fecha = (iso: string) => new Date(iso).toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", dateStyle: "short", timeStyle: "short" });

export default function Precios() {
  const [pct, setPct] = useState("");
  const [tipo, setTipo] = useState("");
  const [redondeo, setRedondeo] = useState(100);
  const [vista, setVista] = useState<{ clave: string; v: Vista } | null>(null);
  const [hechos, setHechos] = useState<Hechos | null>(null);
  const [msg, setMsg] = useState<{ texto: string; mala: boolean } | null>(null);
  const [version, setVersion] = useState(0);
  const [ocupado, setOcupado] = useState(false);
  const n = Number(pct.replace(",", "."));
  const clave = [n, tipo, redondeo].join("|");
  const v = vista?.clave === clave ? vista.v : null;

  useEffect(() => {
    let vivo = true;
    aumentosHechos().then((r) => { if (vivo && r.ok) setHechos(r); });
    return () => { vivo = false; };
  }, [version]);

  async function ver(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    setOcupado(true);
    const r = await vistaAumentoPrecios(n, tipo, redondeo);
    setOcupado(false);
    if (!r.ok) return setMsg({ texto: r.motivo, mala: true });
    setVista({ clave, v: r.vista });
  }
  async function aplicar() {
    if (!v) return;
    const que = tipo ? hechos?.categorias.find((c) => c.codigo === tipo)?.nombre : "TODA LA ROPA";
    if (!window.confirm(`¿Subir ${n}% a ${que} (${v.prendas} prendas)?\n\nLa caja cobra el precio nuevo desde este momento, aunque la etiqueta todavía tenga el viejo.`)) return;
    setOcupado(true);
    const r = await aplicarAumentoPrecios(n, tipo, redondeo, v.prendas);
    setOcupado(false);
    if (!r.ok) return setMsg({ texto: r.motivo, mala: true });
    setMsg({ texto: `Listo: ${r.prendas} prendas subieron ${n}%. Cada local ya las ve como «Etiqueta vieja» en Control de stock.`, mala: false });
    setVista(null); setPct("");
    setVersion((x) => x + 1);
  }
  async function deshacer(id: number) {
    if (!window.confirm("¿Deshacer este aumento? Los precios vuelven a como estaban antes.")) return;
    setOcupado(true);
    const r = await deshacerAumentoPrecios(id);
    setOcupado(false);
    if (!r.ok) return setMsg({ texto: r.motivo, mala: true });
    setMsg({ texto: `Aumento deshecho en ${r.prendas} prendas.${r.sinTocar.length ? ` No se tocaron (cambiaron después): ${r.sinTocar.join(", ")}` : ""}`, mala: r.sinTocar.length > 0 });
    setVersion((x) => x + 1);
  }
  const ultimo = hechos?.aumentos.find((a) => !a.deshecho)?.id;

  return (
    <div style={{ display: "grid", gap: 14 }}>
      <div>
        <h1>Aumentar precios</h1>
        <p className="aviso" style={{ marginTop: -8 }}>Sube el precio de lista (efectivo y tarjeta se calculan solos). No cambia ventas hechas, deudas de clientes ni promos de precio fijo. <strong>Conviene hacerlo con los locales cerrados</strong> y reetiquetar enseguida desde Control de stock.</p>
      </div>
      <form className="tarjeta fila" onSubmit={ver} style={{ gap: 12, flexWrap: "wrap", alignItems: "end" }}>
        <label className="campo" style={{ margin: 0 }}><span><strong>Subir</strong> %</span><input type="text" inputMode="decimal" value={pct} onChange={(e) => setPct(e.target.value.replace(/[^\d.,]/g, ""))} placeholder="20" style={{ width: 90, fontSize: 22 }} /></label>
        <label className="campo" style={{ margin: 0 }}><span>A qué</span>
          <select value={tipo} onChange={(e) => setTipo(e.target.value)}><option value="">Toda la ropa</option>{hechos?.categorias.map((c) => <option key={c.codigo} value={c.codigo}>{c.nombre}</option>)}</select></label>
        <label className="campo" style={{ margin: 0 }}><span>Redondear</span>
          <select value={redondeo} onChange={(e) => setRedondeo(Number(e.target.value))}><option value={100}>a $100</option><option value={500}>a $500</option><option value={1}>sin redondear</option></select></label>
        <button className="principal" disabled={ocupado || !(n > 0)}>Ver cómo quedaría</button>
      </form>
      {msg && <p className={`alerta${msg.mala ? " mala" : ""}`} role="alert" style={{ margin: 0 }}>{msg.texto}</p>}
      {v && (
        <div className="tarjeta" style={{ display: "grid", gap: 8, overflowX: "auto" }}>
          <strong>Cambian {v.prendas} prendas · {v.conStock} tienen stock ({v.unidades} unidades para reetiquetar)</strong>
          <table>
            <thead><tr><th>Ejemplos</th><th className="der">Hoy</th><th className="der">Quedaría</th></tr></thead>
            <tbody>{v.ejemplos.map((x) => <tr key={x.sku}><td>{x.nombre} <span className="interno">{x.sku}</span></td><td className="der">{pesos(x.antes)}{x.efectivoAntes ? ` (efvo ${pesos(x.efectivoAntes)})` : ""}</td><td className="der"><strong>{pesos(x.despues)}</strong>{x.efectivoDespues ? ` (efvo ${pesos(x.efectivoDespues)})` : ""}</td></tr>)}</tbody>
          </table>
          <button className="principal boton-cobrar" disabled={ocupado || v.prendas === 0} onClick={aplicar}>Aplicar el {n}% a {v.prendas} prendas</button>
        </div>
      )}
      {!!hechos?.aumentos.length && (
        <div className="tarjeta" style={{ overflowX: "auto" }}>
          <strong>Aumentos hechos</strong>
          <table>
            <thead><tr><th>Fecha</th><th>Quién</th><th>Cuánto</th><th className="der">Prendas</th><th></th></tr></thead>
            <tbody>{hechos.aumentos.map((a) => (
              <tr key={a.id}><td>{fecha(a.creado)}</td><td>{a.por}</td><td>{a.pct}% · {a.categoria ?? "toda la ropa"}</td><td className="der">{a.productos}</td>
                <td>{a.deshecho ? <span className="aviso">Deshecho {fecha(a.deshecho)}</span> : a.id === ultimo ? <button className="chico" disabled={ocupado} onClick={() => deshacer(a.id)}>Deshacer</button> : null}</td></tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </div>
  );
}
