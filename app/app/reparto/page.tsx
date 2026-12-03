"use client";
import { useEffect, useState } from "react";
import { listarReparto, moverStock } from "@/app/actions";
import { DEPOSITO, empresa } from "@/lib/empresa.config";
import type { FilaReparto, PeriodoReparto } from "@/lib/reparto";
import { nombreSucursal, pesos } from "@/lib/util";

// Checklist para separar lo que ingreso: cuantas van a cada local, Guardar, y queda armado el envio.
const LOCALES = ["zelarrayan", "sanlorenzo", "white"];
const num = (v: string | undefined) => parseInt(v ?? "") || 0;

export default function Reparto() {
  const [periodo, setPeriodo] = useState<PeriodoReparto>("hoy");
  const [datos, setDatos] = useState<{ periodo: PeriodoReparto; filas: FilaReparto[] } | null>(null);
  const [ver, setVer] = useState<"falta" | "separadas" | "todas">("falta");
  const [q, setQ] = useState("");
  const [tipo, setTipo] = useState("");
  const [puesto, setPuesto] = useState<Record<string, Record<string, string>>>({});
  const [guardando, setGuardando] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ texto: string; mala: boolean } | null>(null);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let vivo = true;
    const traer = () => listarReparto(periodo).then((r) => {
      if (!vivo) return;
      if (r.ok) setDatos({ periodo, filas: r.filas }); else setMsg({ texto: r.motivo, mala: true });
    });
    traer();
    // Se actualiza solo: lo que se va cargando y lo que separan los demas aparece sin recargar la pagina.
    const t = setInterval(traer, 30_000);
    return () => { vivo = false; clearInterval(t); };
  }, [periodo, version]);

  const filas = datos?.periodo === periodo ? datos.filas : null;
  const separada = (f: FilaReparto) => Object.keys(f.enviado).length > 0 || f.hay === 0;
  const palabras = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const delFiltro = (filas ?? []).filter((f) => (!tipo || f.tipo === tipo) && palabras.every((p) => `${f.sku} ${f.nombre}`.toLowerCase().includes(p)));
  const hechas = delFiltro.filter(separada).length;
  const conChecklist = periodo !== "todo";
  const visibles = !conChecklist || ver === "todas" ? delFiltro : delFiltro.filter((f) => separada(f) === (ver === "separadas"));
  const tipos = empresa.tipos.filter((t) => (filas ?? []).some((f) => f.tipo === t.codigo));

  async function guardar(f: FilaReparto) {
    if (guardando) return;
    const reparto = Object.fromEntries(LOCALES.map((l) => [l, num(puesto[f.sku]?.[l])]).filter(([, n]) => (n as number) > 0)) as Record<string, number>;
    const total = Object.values(reparto).reduce((s, n) => s + n, 0);
    if (!total) return setMsg({ texto: `Poné cuántas de ${f.nombre} van a cada local.`, mala: true });
    if (total > f.hay) return setMsg({ texto: `${f.nombre}: querés mandar ${total} y en el Depósito hay ${f.hay}.`, mala: true });
    setGuardando(f.sku);
    const r = await moverStock(f.sku, DEPOSITO, reparto);
    setGuardando(null);
    if (!r.ok) { setVersion((v) => v + 1); return setMsg({ texto: r.motivo, mala: true }); }
    setPuesto((p) => { const n = { ...p }; delete n[f.sku]; return n; });
    setMsg({ texto: `✓ ${f.nombre}: ${Object.entries(reparto).map(([l, n]) => `${nombreSucursal(l)} ${n}`).join(" · ")}. Quedan ${f.hay - total} en el Depósito.`, mala: false });
    setVersion((v) => v + 1);
  }

  return (
    <div style={{ display: "grid", gap: 12 }}>
      <div>
        <h1>Depósito · separar para los locales</h1>
        <p className="aviso" style={{ marginTop: -8 }}>Poné cuántas van a cada local y tocá <strong>Guardar</strong>: el envío queda armado y a cada local le aparece para recibirlo.</p>
      </div>
      <div className="fila" style={{ gap: 8, flexWrap: "wrap" }}>
        {([["hoy", "Ingresó hoy"], ["semana", "Últimos 7 días"], ["todo", "Todo el depósito"]] as const).map(([k, t]) => (
          <button key={k} type="button" className={periodo === k ? "principal" : ""} onClick={() => { setPeriodo(k); setMsg(null); }}>{t}</button>
        ))}
      </div>
      <div className="fila" style={{ gap: 8, flexWrap: "wrap" }}>
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar: nombre o código" aria-label="Buscar prenda" style={{ flex: 1, minWidth: 200 }} />
        <select value={tipo} onChange={(e) => setTipo(e.target.value)} aria-label="Categoría">
          <option value="">Todas las categorías</option>
          {tipos.map((t) => <option key={t.codigo} value={t.codigo}>{t.nombre}</option>)}
        </select>
      </div>
      {conChecklist && filas && (
        <>
          <p style={{ margin: 0 }}><strong>{hechas} de {delFiltro.length}</strong> prendas separadas</p>
          <div className="fila" style={{ gap: 8, flexWrap: "wrap" }}>
            <button type="button" className={ver === "falta" ? "chico on" : "chico"} onClick={() => setVer("falta")}>Falta separar ({delFiltro.length - hechas})</button>
            <button type="button" className={ver === "separadas" ? "chico on" : "chico"} onClick={() => setVer("separadas")}>Separadas ({hechas})</button>
            <button type="button" className={ver === "todas" ? "chico on" : "chico"} onClick={() => setVer("todas")}>Todas ({delFiltro.length})</button>
          </div>
        </>
      )}
      {msg && <p className={`alerta${msg.mala ? " mala" : ""}`} role="status" style={{ margin: 0, position: "sticky", top: 8, zIndex: 5 }}>{msg.texto}</p>}
      {!filas ? <p className="aviso">Cargando…</p> : visibles.length === 0 ? (
        <p className="aviso">{filas.length === 0 ? (periodo === "hoy" ? "Todavía no se cargó mercadería hoy. Probá «Últimos 7 días»." : "No hay prendas para mostrar.")
          : conChecklist && ver === "falta" && delFiltro.length > 0 ? "¡Está todo separado! 🎉" : "Ninguna prenda coincide."}</p>
      ) : (
        visibles.slice(0, 100).map((f) => {
          const mando = LOCALES.reduce((s, l) => s + num(puesto[f.sku]?.[l]), 0);
          return (
            <form key={f.sku} className="tarjeta" style={{ display: "grid", gap: 8 }} onSubmit={(e) => { e.preventDefault(); guardar(f); }}>
              <div className="fila" style={{ justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <span>{conChecklist && <span aria-hidden>{separada(f) ? "✅ " : "⬜ "}</span>}<strong>{f.nombre}</strong> <span className="mono aviso">{f.sku} · {pesos(f.precio)}</span></span>
                <span>{f.llego > 0 && <span className="aviso">ingresaron {f.llego} · </span>}en depósito <strong>{f.hay}</strong></span>
              </div>
              {Object.keys(f.enviado).length > 0 && (
                <p className="aviso" style={{ margin: 0 }}>Ya enviado: {LOCALES.filter((l) => f.enviado[l]).map((l) => `${nombreSucursal(l)} ${f.enviado[l]}`).join(" · ")}</p>
              )}
              <div className="fila" style={{ gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
                {LOCALES.map((l) => (
                  <label key={l} style={{ display: "grid", gap: 2 }}>
                    <span>{nombreSucursal(l)} <small className="aviso">tiene {f.stock[l] ?? 0}</small></span>
                    <input type="number" inputMode="numeric" min={0} max={f.hay} placeholder="0" disabled={f.hay === 0} style={{ width: 110 }}
                      value={puesto[f.sku]?.[l] ?? ""} onChange={(e) => setPuesto((p) => ({ ...p, [f.sku]: { ...p[f.sku], [l]: e.target.value } }))} />
                  </label>
                ))}
                <button className="principal" disabled={!!guardando || mando === 0 || mando > f.hay}>{guardando === f.sku ? "Guardando…" : "Guardar"}</button>
                {mando > 0 && <span className={mando > f.hay ? "sin-stock" : "aviso"}>{mando > f.hay ? `Te pasás por ${mando - f.hay}` : `quedan ${f.hay - mando}`}</span>}
              </div>
            </form>
          );
        })
      )}
      {visibles.length > 100 && <p className="aviso">Se muestran 100 de {visibles.length}: buscá por nombre o elegí la categoría.</p>}
    </div>
  );
}
