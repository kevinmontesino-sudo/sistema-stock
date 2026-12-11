-- Pack Regalo: producto interno "3 pares de soquetes sueltos". Su stock son las porciones que quedan de las docenas abiertas.
-- Codigo fijo fuera de la numeracion normal (ver empresa.packRegalo.porcion). Se puede correr mas de una vez.
insert into productos (sku, tipo, nombre, nombre_norm, precio_lista)
select 'MED900001', 'MED', 'Soquetes 3 pares', 'soquetes 3 pares', 1800
 where not exists (select 1 from productos where sku = 'MED900001');
