import { pool } from "./db";
import { DEPOSITO, empresa } from "./empresa.config";

// Checklist del Deposito: lo que ingreso (se cargo y etiqueto) para ir separandolo por local. Solo lee; el envio se arma con el de siempre.
const TZ = "America/Argentina/Buenos_Aires";
export type PeriodoReparto = "hoy" | "semana" | "todo";
export type FilaReparto = {
  sku: string; nombre: string; tipo: string; precio: number;
  llego: number;                      // unidades cargadas en el periodo (0 en "todo")
  hay: number;                        // en el Deposito ahora
  stock: Record<string, number>;      // lo que ya tiene cada local
  enviado: Record<string, number>;    // mandado desde el Deposito desde que ingreso (sin lo devuelto)
};

export async function listaReparto(periodo: PeriodoReparto): Promise<FilaReparto[]> {
  const dias = periodo === "semana" ? 6 : 0;
  const locales = empresa.sucursales.map((s) => s.id).filter((s) => s !== DEPOSITO);
  const inicio = `(((now() at time zone '${TZ}')::date - ${dias})::timestamp at time zone '${TZ}')`;
  // En "todo": lo que hay en el Deposito, y como "enviado" lo de los ultimos 7 dias.
  const base = periodo === "todo"
    ? `select s.sku, 0 as llego, now() - interval '7 days' as desde, now() as orden from stock s where s.sucursal_id = $1 and s.cantidad > 0`
    : `select m.sku, sum(m.cantidad)::int as llego, min(m.creado_en) as desde, min(m.creado_en) as orden
       from movimientos m where m.tipo = 'carga' and m.hasta = $1 and m.creado_en >= ${inicio} group by m.sku`;
  const r = await pool.query<FilaReparto>(
    `with ing as (${base})
     select p.sku, p.nombre, p.tipo, p.precio_lista as precio, ing.llego,
       coalesce((select cantidad from stock where sku = p.sku and sucursal_id = $1), 0)::int as hay,
       coalesce((select jsonb_object_agg(sucursal_id, cantidad) from stock where sku = p.sku and sucursal_id = any($2)), '{}'::jsonb) as stock,
       coalesce((select jsonb_object_agg(x.hasta, x.n) from (
          select t.hasta, sum(case when t.estado = 'devuelto' then t.cantidad_recibida else t.cantidad end)::int as n
          from traslados t where t.sku = p.sku and t.desde = $1 and t.creado_en >= ing.desde group by t.hasta) x where x.n > 0), '{}'::jsonb) as enviado
     from ing join productos p on p.sku = ing.sku and p.activo
     order by ing.orden, p.nombre, p.sku`,
    [DEPOSITO, locales],
  );
  return r.rows;
}
