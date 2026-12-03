-- Entrada desde la ficha para SEPARAR mercaderia: rol que solo ve la pantalla Deposito, lista de personas habilitadas (por id de la ficha)
-- y pases de un solo uso. Aplicar ANTES de desplegar; se puede correr mas de una vez.
alter type rol_usuario add value if not exists 'separador';

create table if not exists separadores (
  ficha_id     bigint primary key,
  nombre       text not null,
  sucursal     text not null default '',
  usuario_id   bigint not null references usuarios(id),
  habilitado   boolean not null default true,
  cambiado_en  timestamptz not null default now(),
  cambiado_por text
);

create table if not exists pases_usados (
  nonce          text primary key,
  usado_en       timestamptz not null default now(),
  usuario_id     bigint references usuarios(id),
  entrada_hash   text,             -- paso intermedio entre el pase y la sesion (un solo uso)
  entrada_vence  timestamptz
);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'stock_web') then
    grant select, insert, update on separadores to stock_web;
    grant select, insert, update, delete on pases_usados to stock_web;
  end if;
end;
$$;
