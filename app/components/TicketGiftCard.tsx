/* eslint-disable @next/next/no-img-element */
import { empresa } from "@/lib/empresa.config";
import { CodigoBarras } from "@/components/CodigoBarras";
import { nombreSucursal, pesos, type GiftCard } from "@/lib/util";

// Lo que se le entrega al cliente (mismo contenido que ticketGiftCardEscpos en lib/escpos.ts).
export function TicketGiftCard({ gift }: { gift: GiftCard }) {
  return (
    <div className="ticket">
      <img src="/logo-negro.png" alt={empresa.nombre} className="ticket-logo" />
      <div className="centro">{nombreSucursal(gift.sucursal)}</div>
      <div className="centro"><strong>GIFT CARD</strong></div>
      <div className="centro">Emitida: {new Date(gift.creada).toLocaleDateString("es-AR")}</div>
      {gift.comprador && <div className="centro">A nombre de: {gift.comprador}</div>}
      <hr />
      <div className="linea"><span className="total-t">VALOR</span><span className="total-t">{pesos(gift.monto)}</span></div>
      <div className="centro">Comprada en {gift.medio}</div>
      {gift.saldo !== gift.monto && <div className="linea"><span><strong>Saldo disponible</strong></span><span><strong>{pesos(gift.saldo)}</strong></span></div>}
      <div className="centro" style={{ marginTop: 6 }}><strong>Sin vencimiento</strong></div>
      <CodigoBarras valor={gift.codigo} ancho="62mm" />
      <div className="centro">Presentala en la caja: se descuenta del total de tu compra. Si te sobra, queda a tu favor.</div>
      <div className="centro">Guardá este código: vale como plata.</div>
      <hr />
      <div className="centro">Documento interno</div>
      <div className="centro">No válido como factura</div>
    </div>
  );
}
