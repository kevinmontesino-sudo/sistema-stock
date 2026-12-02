"use client";
import { useEffect, useState } from "react";
import { agregarVendedorAVentas, ventasSinVendedor } from "@/app/actions";
import { useSesion } from "@/components/SesionContext";
import { empresa } from "@/lib/empresa.config";
import { useSucursal } from "@/lib/hooks";
import { nombreSucursal, pesos } from "@/lib/util";

// Comisiones anotadas en papel: se pone el vendedor a ventas que se cobraron sin vendedor. Queda en la auditoria.
type Ok = Extract<Awaited<ReturnType<typeof ventasSinVendedor>>, { ok: true }>;
const hoy = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Argentina/Buenos_Aires" });
const hora = (iso: string) => new Date(iso).toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

export default function AgregarComision() {
  const sesion = useSesion();
  const elige = sesion?.sucursalFija === null;
  const [sucGuardada] = useSucursal();
  const [sucElegida, setSucElegida] = useState<string | null>(null);
  const sucursal = sucElegida ?? sucGuardada;
  const [dia, setDia] = useState(hoy());
  const [codigo, setCodigo] = useState("");
  const [buscado, setBuscado] = useState("");
  const [datos, setDatos] = useState<Ok | null>(null);
  const [elegidas, setElegidas] = useState<Record<string, true>>({});
  const [vendedor, setVendedor] = useState(0);
  const [msg, setMsg] = useState<{ texto: string; mala: boolean } | null>(null);
  const [version, setVersion] = useState(0);
  const [ocupado, setOcupado] = useState(false);

  useEffect(() => {
    let vivo = true;
    ventasSinVendedor(sucursal, dia, buscado).then((r) => {
      if (!vivo) return;
      if (r.ok) { setDatos(r); setElegidas({}); } else { setDatos(null); setMsg({ texto: r.motivo, mala: true }); }
    });
    return () => { vivo = false; };
  }, [sucursal, dia, buscado, version]);

  const ventas = datos?.ventas ?? [];
  const marcadas = ventas.filter((v) => elegidas[v.codigo]);
  const total = marcadas.reduce((s, v) => s + v.total, 0);

  async function guardar() {
    const v = datos?.vendedores.find((x) => x.id === vendedor);
    if (!v || !marcadas.length) return setMsg({ texto: "Tildá las ventas y elegí el vendedor.", mala: true });
    if (!window.confirm(`¿Sumarle a ${v.nombre} ${marcadas.length} venta(s) por ${pesos(total)}? Queda anotado a tu nombre.`)) return;
    setOcupado(true);
    const r = await agregarVendedorAVentas(marcadas.map((x) => x.codigo), vendedor);
    setOcupado(false);
    if (!r.ok) return setMsg({ texto: r.motivo, mala: true });
    setMsg({ texto: `Listo: ${r.ventas} venta(s) por ${pesos(r.total)} quedaron para ${r.vendedor}.`, mala: false });
    setVersion((x) => x + 1);
  }

  return (
    <div style={{ display: "grid", gap: 12 }}>
      <div>
        <h1>Agregar comisión · {nombreSucursal(sucursal)}</h1>
        <p className="aviso" style={{ marginTop: -8 }}>Para las comisiones anotadas en papel: elegí el día, tildá las ventas y poné quién las vendió. Solo aparecen las que se cobraron <strong>sin vendedor</strong>.</p>
      </div>
      <div className="fila" style={{ gap: 12, flexWrap: "wrap" }}>
        {elige && <select value={sucursal} onChange={(e) => setSucElegida(e.target.value)}>{empresa.sucursales.map((s) => <option key={s.id} value={s.id}>{s.nombre}</option>)}</select>}
        <label className="fila" style={{ gap: 6 }}>Día <input type="date" value={dia} max={hoy()} onChange={(e) => { setDia(e.target.value); setCodigo(""); setBuscado(""); setMsg(null); }} /></label>
        <form className="fila" style={{ gap: 6 }} onSubmit={(e) => { e.preventDefault(); setBuscado(codigo.trim().toUpperCase()); setMsg(null); }}>
          <input type="text" value={codigo} onChange={(e) => setCodigo(e.target.value)} placeholder="o el código del ticket (V…)" />
          <button className="chico">Buscar</button>
        </form>
      </div>
      {msg && <p className={`alerta${msg.mala ? " mala" : ""}`} role="status" style={{ margin: 0 }}>{msg.texto}</p>}
      <div className="tarjeta" style={{ overflowX: "auto" }}>
        {ventas.length === 0 ? <p className="aviso">No hay ventas sin vendedor {buscado ? "con ese código" : "ese día"}.</p> : (
          <table>
            <thead><tr><th></th><th>Fecha</th><th>Ticket</th><th>Prendas</th><th className="der">Total</th><th>Agregado a</th></tr></thead>
            <tbody>
              {ventas.map((v) => (
                <tr key={v.codigo}>
                  <td><input type="checkbox" aria-label={`Venta ${v.codigo}`} checked={!!elegidas[v.codigo]} onChange={(e) => setElegidas((m) => { const n = { ...m }; if (e.target.checked) n[v.codigo] = true; else delete n[v.codigo]; return n; })} /></td>
                  <td>{hora(v.fecha)}</td><td className="mono">{v.codigo}</td><td>{v.prendas}</td><td className="der">{pesos(v.total)}</td>
                  <td>{v.vendedor ? <>{v.vendedor} <small className="aviso">(por {v.por})</small></> : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="fila" style={{ gap: 8, flexWrap: "wrap" }}>
        <select value={vendedor} onChange={(e) => setVendedor(Number(e.target.value))}>
          <option value={0}>¿Quién vendió?</option>
          {datos?.vendedores.map((v) => <option key={v.id} value={v.id}>{v.nombre}{v.sucursalId !== sucursal ? ` (${nombreSucursal(v.sucursalId)})` : ""}</option>)}
        </select>
        <button className="principal" disabled={ocupado || !marcadas.length || !vendedor} onClick={guardar}>Agregar a {marcadas.length} venta(s) · {pesos(total)}</button>
      </div>
    </div>
  );
}
