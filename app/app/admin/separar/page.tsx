"use client";
import { useEffect, useState } from "react";
import { listarSeparadores, ponerSeparadorAccion } from "@/app/admin/acciones";
import { nombreSucursal } from "@/lib/util";

// Quien puede entrar desde la ficha a separar mercaderia: se tilda y listo.
type Fila = { fichaId: number; nombre: string; sucursal: string; habilitado: boolean };

export default function QuienSepara() {
  const [datos, setDatos] = useState<{ filas: Fila[]; aviso: string | null; listo: boolean } | null>(null);
  const [q, setQ] = useState("");
  const [msg, setMsg] = useState<{ texto: string; mala: boolean } | null>(null);
  const [ocupado, setOcupado] = useState(false);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let vivo = true;
    listarSeparadores().then((r) => {
      if (!vivo) return;
      if (r.ok) setDatos({ filas: r.filas, aviso: r.aviso, listo: r.configurada }); else setMsg({ texto: r.motivo, mala: true });
    });
    return () => { vivo = false; };
  }, [version]);

  async function cambiar(f: Fila, habilitado: boolean) {
    setOcupado(true);
    const r = await ponerSeparadorAccion({ ...f, habilitado });
    setOcupado(false);
    setMsg(r.ok ? { texto: habilitado ? `${f.nombre} ya puede separar.` : `${f.nombre} ya no puede separar.`, mala: false } : { texto: r.motivo, mala: true });
    setVersion((v) => v + 1);
  }

  const palabras = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filas = (datos?.filas ?? []).filter((f) => palabras.every((p) => `${f.nombre} ${f.sucursal}`.toLowerCase().includes(p)));
  return (
    <div style={{ display: "grid", gap: 12, maxWidth: 560 }}>
      <div>
        <h1>Quién separa mercadería</h1>
        <p className="aviso" style={{ marginTop: -8 }}>Los tildados entran desde el botón <strong>Separar mercadería</strong> de la ficha y solo ven la pantalla {nombreSucursal("deposito")}. Queda anotado qué separó cada uno.</p>
      </div>
      {datos && !datos.listo && <p className="alerta mala" style={{ margin: 0 }}>Falta cargar la clave <strong>PASE_SEPARAR_SECRET</strong> en el servidor: hasta entonces nadie puede entrar desde la ficha.</p>}
      {datos?.aviso && <p className="alerta mala" style={{ margin: 0 }}>{datos.aviso}</p>}
      {msg && <p className={`alerta${msg.mala ? " mala" : ""}`} role="status" style={{ margin: 0 }}>{msg.texto}</p>}
      <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar por nombre o local" aria-label="Buscar empleado" />
      <div className="tarjeta" style={{ display: "grid", gap: 8 }}>
        {!datos ? <p className="aviso">Cargando…</p> : filas.length === 0 ? <p className="aviso">No hay empleados para mostrar.</p> : filas.map((f) => (
          <label key={f.fichaId} className="fila" style={{ gap: 10, flexWrap: "nowrap" }}>
            <input type="checkbox" style={{ flex: "none" }} checked={f.habilitado} disabled={ocupado} onChange={(e) => cambiar(f, e.target.checked)} />
            <span><strong>{f.nombre}</strong> <span className="aviso">{f.sucursal}</span></span>
          </label>
        ))}
      </div>
    </div>
  );
}
