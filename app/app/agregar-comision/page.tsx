"use client";
import { useEffect, useState } from "react";
import { agregarVendedorAVentas, quitarComisionCompartida, ventasSinVendedor } from "@/app/actions";
import { useSesion } from "@/components/SesionContext";
import { empresa } from "@/lib/empresa.config";
import { useSucursal } from "@/lib/hooks";
import { nombreSucursal, pesos } from "@/lib/util";

// Comisiones anotadas en papel: se pone el vendedor a ventas que se cobraron sin vendedor, o se comparte una venta. Queda en la auditoria.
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
  const [segundo, setSegundo] = useState(0);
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

  // Las que ya tienen vendedor desde la caja solo se pueden compartir.
  const conVendedorDeCaja = marcadas.filter((v) => !v.libre).length;
  const faltaVendedor = marcadas.some((v) => v.libre && !v.vendedor) && !vendedor;
  const puedeGuardar = marcadas.length > 0 && !faltaVendedor && (segundo > 0 || (vendedor > 0 && conVendedorDeCaja === 0));

  async function guardar() {
    const a = datos?.vendedores.find((x) => x.id === vendedor);
    const b = datos?.vendedores.find((x) => x.id === segundo);
    if (!puedeGuardar) return;
    const que = b ? `Compartir ${marcadas.length} venta(s) por ${pesos(total)}, mitad y mitad, ${a ? `entre ${a.nombre} y ${b.nombre}` : `con ${b.nombre}`}` : `Sumarle a ${a!.nombre} ${marcadas.length} venta(s) por ${pesos(total)}`;
    if (!window.confirm(`¿${que}? Queda anotado a tu nombre.`)) return;
    setOcupado(true);
    const r = await agregarVendedorAVentas(marcadas.map((x) => x.codigo), vendedor || null, segundo || null);
    setOcupado(false);
    if (!r.ok) return setMsg({ texto: r.motivo, mala: true });
    setMsg({ texto: `Listo: ${r.ventas} venta(s) por ${pesos(r.total)} ${r.compartido ? `compartidas${r.vendedor ? ` entre ${r.vendedor} y ${r.compartido}` : ` con ${r.compartido}`}` : `quedaron para ${r.vendedor}`}.`, mala: false });
    setVendedor(0);
    setSegundo(0);
    setVersion((x) => x + 1);
  }

  async function quitar(codigoVenta: string) {
    if (!window.confirm(`¿Sacar la comisión compartida de la venta ${codigoVenta}? Queda toda para el primer vendedor.`)) return;
    const r = await quitarComisionCompartida(codigoVenta);
    setMsg(r.ok ? { texto: `Listo: ${codigoVenta} ya no se comparte con ${r.quitado}.`, mala: false } : { texto: r.motivo, mala: true });
    if (r.ok) setVersion((x) => x + 1);
  }

  return (
    <div style={{ display: "grid", gap: 12 }}>
      <div>
        <h1>Agregar comisión · {nombreSucursal(sucursal)}</h1>
        <p className="aviso" style={{ marginTop: -8 }}>Para las comisiones anotadas en papel: elegí el día (o buscá el ticket, la prenda o el monto), tildá las ventas y poné quién las vendió. A las cobradas <strong>sin vendedor</strong> se les pone quién vendió; cualquier venta se puede <strong>compartir</strong> (mitad y mitad).</p>
      </div>
      <div className="fila" style={{ gap: 12, flexWrap: "wrap" }}>
        {elige && <select value={sucursal} onChange={(e) => setSucElegida(e.target.value)}>{empresa.sucursales.map((s) => <option key={s.id} value={s.id}>{s.nombre}</option>)}</select>}
        <label className="fila" style={{ gap: 6 }}>Día <input type="date" value={dia} max={hoy()} onChange={(e) => { setDia(e.target.value); setCodigo(""); setBuscado(""); setMsg(null); }} /></label>
        <form className="fila" style={{ gap: 6 }} onSubmit={(e) => { e.preventDefault(); setBuscado(codigo.trim()); setMsg(null); }}>
          <input type="text" value={codigo} onChange={(e) => { setCodigo(e.target.value); if (!e.target.value) setBuscado(""); }} placeholder="Buscar: ticket, prenda o monto" style={{ minWidth: 240 }} />
          <button className="chico">Buscar</button>
          {buscado && <button type="button" className="chico" onClick={() => { setCodigo(""); setBuscado(""); }}>Ver el día</button>}
        </form>
      </div>
      {msg && <p className={`alerta${msg.mala ? " mala" : ""}`} role="status" style={{ margin: 0 }}>{msg.texto}</p>}
      <div className="tarjeta" style={{ overflowX: "auto" }}>
        {ventas.length === 0 ? <p className="aviso">{buscado ? `Ninguna venta de los últimos 90 días coincide con «${buscado}» en ${nombreSucursal(sucursal)}.` : `No hubo ventas ese día en ${nombreSucursal(sucursal)}. Probá otro día, otro local o buscá.`}</p> : (
          <table>
            <thead><tr><th></th><th>Fecha</th><th>Ticket</th><th>Prendas</th><th className="der">Total</th><th>Vendedor</th></tr></thead>
            <tbody>
              {ventas.map((v) => (
                <tr key={v.codigo} style={v.mayorista ? { opacity: 0.55 } : undefined}>
                  <td><input type="checkbox" aria-label={`Venta ${v.codigo}`} disabled={v.mayorista} checked={!!elegidas[v.codigo]} onChange={(e) => setElegidas((m) => { const n = { ...m }; if (e.target.checked) n[v.codigo] = true; else delete n[v.codigo]; return n; })} /></td>
                  <td>{hora(v.fecha)}</td><td className="mono">{v.codigo}</td><td>{v.prendas}</td><td className="der">{pesos(v.total)}</td>
                  <td>{v.mayorista ? <span className="aviso">Mayorista: comisiona al pagar</span> : v.vendedor ? <>{v.vendedor} <small className="aviso">{v.por ? `(agregado por ${v.por})` : "(al cobrar)"}</small></> : <strong>Sin vendedor</strong>}{v.compartido && <><br /><small>Compartida con <strong>{v.compartido}</strong> </small><button type="button" className="chico" onClick={() => quitar(v.codigo)}>Quitar</button></>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="fila" style={{ gap: 8, flexWrap: "wrap" }}>
        <select value={vendedor} onChange={(e) => setVendedor(Number(e.target.value))} aria-label="Quién vendió">
          <option value={0}>¿Quién vendió?</option>
          {datos?.vendedores.map((v) => <option key={v.id} value={v.id}>{v.nombre}{v.sucursalId !== sucursal ? ` (${nombreSucursal(v.sucursalId)})` : ""}</option>)}
        </select>
        <select value={segundo} onChange={(e) => setSegundo(Number(e.target.value))} aria-label="Compartida con">
          <option value={0}>Compartida con… (opcional)</option>
          {datos?.vendedores.map((v) => <option key={v.id} value={v.id}>{v.nombre}{v.sucursalId !== sucursal ? ` (${nombreSucursal(v.sucursalId)})` : ""}</option>)}
        </select>
        <button className="principal" disabled={ocupado || !puedeGuardar} onClick={guardar}>{segundo ? "Compartir" : "Agregar a"} {marcadas.length} venta(s) · {pesos(total)}</button>
        {conVendedorDeCaja > 0 && !segundo && <span className="aviso">Las que ya tienen vendedor solo se pueden compartir: elegí «Compartida con».</span>}
      </div>
    </div>
  );
}
