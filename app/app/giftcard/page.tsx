"use client";
import { useEffect, useRef, useState } from "react";
import { anularGiftCard, buscarGiftCards, obtenerMediosPago, venderGiftCard } from "@/app/actions";
import { TicketGiftCard } from "@/components/TicketGiftCard";
import { empresa } from "@/lib/empresa.config";
import { useSucursal } from "@/lib/hooks";
import { ticketGiftCardEscpos } from "@/lib/escpos";
import { imprimirTicketPreferido } from "@/lib/imprimirTicket";
import { nombreSucursal, pesos, type GiftCard, type MedioPago } from "@/lib/util";

const dia = (iso: string) => new Date(iso).toLocaleDateString("es-AR");

export default function GiftCardPage() {
  const [sucursal] = useSucursal();
  const [medios, setMedios] = useState<MedioPago[]>([]);
  const [monto, setMonto] = useState<number | null>(null);
  const [medioId, setMedioId] = useState<string | null>(null);
  const [comprador, setComprador] = useState("");
  const [aviso, setAviso] = useState("");
  const [guardando, setGuardando] = useState(false);
  const [gift, setGift] = useState<GiftCard | null>(null); // la que se muestra e imprime
  const [aImprimir, setAImprimir] = useState(false);
  const [texto, setTexto] = useState("");
  const [lista, setLista] = useState<GiftCard[] | null>(null);
  const clave = useRef("");

  useEffect(() => {
    let vivo = true;
    obtenerMediosPago().then((r) => vivo && r.ok && setMedios(r.medios));
    return () => { vivo = false; };
  }, []);

  useEffect(() => {
    if (!aImprimir) return;
    const t = setTimeout(() => {
      setAImprimir(false);
      if (gift) imprimirTicketPreferido(() => ticketGiftCardEscpos(gift)).then((m) => m && setAviso(m));
    }, 100);
    return () => clearTimeout(t);
  }, [aImprimir, gift]);

  const medio = medios.find((m) => m.id === medioId);
  const alcanza = (pct: number) => Math.round((monto ?? 0) / (1 + pct / 100));

  async function vender() {
    if (!monto || !medio || guardando) return;
    if (!window.confirm(`¿Cobraste ${pesos(monto)} en ${medio.nombre}? Se emite la gift card.`)) return;
    setGuardando(true);
    if (!clave.current) clave.current = crypto.randomUUID();
    const r = await venderGiftCard(sucursal, { monto, medioId: medio.id, comprador, clave: `${clave.current}-${sucursal}-${monto}-${medio.id}` });
    setGuardando(false);
    if (!r.ok) return setAviso(r.motivo);
    clave.current = "";
    setAviso("");
    setGift(r.gift);
    setLista(null);
    setMonto(null);
    setMedioId(null);
    setComprador("");
    setAImprimir(true);
  }

  async function buscar(e: React.FormEvent) {
    e.preventDefault();
    const r = await buscarGiftCards(texto);
    if (!r.ok) { setLista(null); return setAviso(r.motivo); }
    setAviso("");
    setLista(r.lista);
  }

  async function anular(g: GiftCard) {
    const motivo = window.prompt(`Anular la gift card ${g.codigo} de ${pesos(g.monto)}. ¿Por qué? (si se cobró, devolvé la plata al cliente)`);
    if (!motivo) return;
    const r = await anularGiftCard(g.codigo, motivo);
    if (!r.ok) return setAviso(r.motivo);
    setAviso(`Gift card ${r.codigo} anulada.`);
    setGift(null);
    setLista(null);
  }

  const estado = (g: GiftCard) => (g.anulada ? "ANULADA" : g.saldo <= 0 ? "Usada" : `Saldo ${pesos(g.saldo)}`);

  return (
    <>
      <h1 className="no-print">Gift card · {nombreSucursal(sucursal)}</h1>
      <p className="error no-print" role="alert" style={{ margin: "8px 0" }}>{aviso}</p>

      <div className="tarjeta no-print" style={{ display: "grid", gap: 10 }}>
        <strong style={{ fontSize: 18 }}>1. ¿De cuánto?</strong>
        <div className="fila" style={{ gap: 8, flexWrap: "wrap" }}>
          {empresa.giftCards.map((m) => (
            <button key={m} className={`medio ${m === monto ? "elegido" : ""}`} aria-pressed={m === monto} onClick={() => setMonto(m)}>
              <span className="medio-monto">{pesos(m)}</span>
            </button>
          ))}
        </div>
        <label className="campo" style={{ margin: 0 }}>
          <span>O escribí otro monto</span>
          <input inputMode="numeric" value={monto ? monto.toLocaleString("es-AR") : ""} placeholder="ej. 25.000" style={{ fontSize: 22, maxWidth: 220 }}
            onChange={(e) => setMonto(Number(e.target.value.replace(/\D/g, "").slice(0, 9)) || null)} />
        </label>
        {monto !== null && monto > empresa.giftCardMaxima && <p className="error" style={{ margin: 0 }}>El máximo es {pesos(empresa.giftCardMaxima)}. Revisá que no sobre un cero.</p>}
        <strong style={{ fontSize: 18 }}>2. ¿Cómo la paga?</strong>
        <div className="medios">
          {medios.map((m) => (
            <button key={m.id} className={`medio ${m.id === medioId ? "elegido" : ""}`} aria-pressed={m.id === medioId} onClick={() => setMedioId(m.id)}>
              <span className="medio-nombre">{m.nombre}</span>
              {monto && <span className="medio-pct">alcanza para {pesos(alcanza(m.ajustePct))} de lista</span>}
            </button>
          ))}
        </div>
        <label className="campo" style={{ margin: 0 }}>
          <span>Nombre de quien la compra <span className="aviso">(sirve para encontrarla si la pierde)</span></span>
          <input value={comprador} maxLength={80} onChange={(e) => setComprador(e.target.value)} placeholder="ej. Laura Gómez" />
        </label>
        <button className="principal boton-cobrar" disabled={!monto || monto > empresa.giftCardMaxima || !medio || guardando} onClick={vender}>
          {guardando ? "Emitiendo…" : monto && medio ? `Cobrar ${pesos(monto)} en ${medio.nombre} y emitir` : "Elegí el monto y cómo paga"}
        </button>
      </div>

      {gift && (
        <div className="tarjeta no-print" style={{ marginTop: 16 }}>
          <h2 style={{ marginTop: 0 }}>Gift card {gift.codigo} · {pesos(gift.monto)} · {estado(gift)}</h2>
          <div className="fila" style={{ gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
            {!gift.anulada && <button onClick={() => setAImprimir(true)}>Imprimir</button>}
            {!gift.anulada && gift.saldo === gift.monto && <button className="chico" onClick={() => anular(gift)}>Anular (cargada por error)</button>}
          </div>
          <div style={{ boxShadow: "0 0 0 1px var(--borde)", width: "fit-content" }}><TicketGiftCard gift={gift} /></div>
        </div>
      )}
      {gift && !gift.anulada && <div className="solo-ticket" aria-hidden="true"><TicketGiftCard gift={gift} /></div>}

      <div className="tarjeta no-print" style={{ marginTop: 16 }}>
        <h2 style={{ marginTop: 0 }}>Buscar una gift card</h2>
        <form className="fila" onSubmit={buscar}>
          <input value={texto} onChange={(e) => setTexto(e.target.value)} placeholder="Código (empieza con G) o nombre de quien la compró" style={{ flex: 1, minWidth: 220 }} />
          <button type="submit">Buscar</button>
        </form>
        {lista && (lista.length === 0 ? <p className="aviso">No se encontró ninguna.</p> : (
          <table>
            <thead><tr><th>Código</th><th>Fecha</th><th>Compró</th><th>Local</th><th className="der">Monto</th><th className="der">Estado</th><th></th></tr></thead>
            <tbody>
              {lista.map((g) => (
                <tr key={g.codigo}>
                  <td className="mono">{g.codigo}</td><td>{dia(g.creada)}</td><td>{g.comprador ?? "—"}</td><td>{nombreSucursal(g.sucursal)}</td>
                  <td className="der">{pesos(g.monto)}</td><td className="der"><strong>{estado(g)}</strong></td>
                  <td className="der"><button className="chico" onClick={() => setGift(g)}>Ver</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        ))}
      </div>
    </>
  );
}
