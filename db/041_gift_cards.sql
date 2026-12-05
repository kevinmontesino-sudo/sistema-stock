-- Gift cards: una nota de credito que se COMPRA (codigo G..., sin venta de origen). Se usa como cualquier nota en la caja.
-- La plata entra a la caja el dia que se vende (queda anotada en gift_cards con su medio de pago); no es una venta de prendas.
-- Los registros no se modifican ni se borran: una gift card mal cargada se anula con una fila nueva y queda con saldo 0.
-- Aplicar ANTES de desplegar; se puede correr mas de una vez.
alter table notas_credito alter column venta_id drop not null;

create table if not exists gift_cards (
  nota_id       bigint primary key references notas_credito(id),
  sucursal_id   text not null references sucursales(id),
  medio_pago_id text not null references medios_pago(id),
  monto         integer not null check (monto > 0),
  comprador     text,
  clave         text unique,
  usuario_id    bigint references usuarios(id),
  creado_en     timestamptz not null default now()
);
create index if not exists gift_cards_dia_idx on gift_cards (sucursal_id, creado_en);

create table if not exists gift_cards_anuladas (
  nota_id     bigint primary key references gift_cards(nota_id),
  motivo      text not null,
  usuario_id  bigint references usuarios(id),
  creado_en   timestamptz not null default now()
);

do $$
declare t text;
begin
  foreach t in array array['gift_cards', 'gift_cards_anuladas'] loop
    execute format('drop trigger if exists %I on %I', t || '_inmutable', t);
    execute format('create trigger %I before update or delete on %I for each row execute function bloquear_modificacion()', t || '_inmutable', t);
    execute format('drop trigger if exists %I on %I', t || '_sin_vaciar', t);
    execute format('create trigger %I before truncate on %I for each statement execute function bloquear_vaciado()', t || '_sin_vaciar', t);
  end loop;
  if exists (select 1 from pg_roles where rolname = 'stock_web') then
    grant select, insert on gift_cards, gift_cards_anuladas to stock_web;
  end if;
end;
$$;

-- venta_id ahora puede ser nulo: la proteccion compara con "is distinct from" para que tampoco se pueda completar despues.
create or replace function proteger_notas_credito() returns trigger language plpgsql as $$
begin
  if current_setting('app.mantenimiento', true) = 'on' then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  if tg_op = 'DELETE' then
    raise exception 'Operacion no permitida: las notas de credito no se borran' using errcode = '42501';
  end if;
  if new.id <> old.id or new.codigo <> old.codigo or new.venta_id is distinct from old.venta_id or new.sucursal_id <> old.sucursal_id
     or new.creado_en <> old.creado_en or new.monto_inicial <> old.monto_inicial or new.ajuste_pct <> old.ajuste_pct
     or new.saldo > old.saldo or new.saldo < 0 then
    raise exception 'Operacion no permitida: de una nota de credito solo puede bajar el saldo' using errcode = '42501';
  end if;
  return new;
end;
$$;
