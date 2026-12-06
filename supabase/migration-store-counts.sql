-- Store counts (what is in the store). Sets the STORE number only; the bar ("In stock") numbers are not changed.
-- Run once in Supabase (SQL editor). Running it again just sets the same numbers.
with s(name, qty) as (values
  ('smirnoff ice can',33),
  ('smirnoff double black can',21),
  ('deblek sweet red',7),
  ('baron romero',7),
  ('veleta red grape',24),
  ('chamdor',7),
  ('gucci wine',6),
  ('hennessy',2),
  ('campari',3),
  ('vasino',4),
  ('orijin bitters bottle',4),
  ('four cousins',2),
  ('deblek sweet white',3),
  ('deblek sweet rosé',3),
  ('ascon agor',12),
  ('glenfiddich',1),
  ('carlo rossi',3),
  ('4th street',8),
  ('martell',4),
  ('orijin bitters',9),
  ('v smartic',7),
  ('water',59),
  ('heineken small',17),
  ('medium stout',5),
  ('small stout',17),
  ('trophy stout',8),
  ('coke',37),
  ('fanta',37),
  ('fayrouz can',10),
  ('maltina bottle',7),
  ('amstel bottle',26),
  ('monster',4),
  ('pure heaven',9),
  ('origin beer',3),
  ('legend big',9),
  ('black bullet',18),
  ('chi exotic',20),
  ('nutri milk',29),
  ('hollandia yogurt',17),
  ('chivita',16),
  ('nosco yogurt',9)
), old as (
  select i.id, i.name, i.store_qty as before, s.qty from public.bar_items i join s on lower(i.name) = s.name where i.section = 'Bar'
), upd as (
  update public.bar_items i set track = true, store_qty = old.qty
    from old where i.id = old.id
  returning i.id, i.name
)
insert into public.stock_moves (item_id, item_name, kind, store_delta, bar_delta, note, by_name)
select old.id, old.name, 'store count', old.qty - old.before, 0, 'Store count entered', 'Admin' from old;
