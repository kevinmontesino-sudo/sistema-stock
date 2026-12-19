-- La promo de feria vale SOLO en White y SOLO con efectivo (decidido 19/12/2026). Se puede correr mas de una vez.
update promos set sucursales = '{white}', medios = '{efectivo}' where nombre = 'Feria: 5 por $10.000';
