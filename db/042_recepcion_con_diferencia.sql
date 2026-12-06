-- Recibir con la cantidad que realmente llego: si llegan menos, queda anotado quien avisó que falta (el deposito lo ve en el frente);
-- si llegan de mas, se anota cuantas y el deposito lo marca como visto. Aplicar ANTES de desplegar; se puede correr mas de una vez.
alter table traslados add column if not exists faltante_por text;
alter table traslados add column if not exists faltante_en timestamptz;
alter table traslados add column if not exists de_mas integer not null default 0;
alter table traslados add column if not exists de_mas_visto_en timestamptz;
