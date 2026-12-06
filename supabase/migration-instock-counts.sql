-- Bar "In stock" counts from the new list. Sets the BAR number only; the store numbers are not changed.
-- Safe to run again (it just sets the same numbers).
with s(name, qty) as (values
  ('smirnoff ice can',8),
  ('smirnoff double black can',9),
  ('black bullet',10),
  ('v smartic',1),
  ('chi exotic',2),
  ('chivita',1),
  ('nosco yogurt',6),
  ('nutri milk',5),
  ('four cousins',2),
  ('baron romero',3),
  ('ascon agor',1),
  ('carlo rossi',1),
  ('martell',1),
  ('vasino',2),
  ('hennessy',2),
  ('glenfiddich',2),
  ('campari',2),
  ('chamdor',1),
  ('4th street',1),
  ('heineken small',13),
  ('medium stout',17),
  ('small stout',16),
  ('smirnoff ice bottle',18),
  ('desperado',16),
  ('trophy beer',9),
  ('trophy stout',12),
  ('hero',2),
  ('star',10),
  ('odogwu bitters',13),
  ('fanta',1),
  ('fayrouz can',16),
  ('maltina bottle',20),
  ('amstel bottle',20),
  ('monster',11),
  ('pure heaven',19),
  ('water',12),
  ('legend big',10),
  ('origin beer',15),
  ('gucci wine',3),
  ('angel red grape',3),
  ('d''angelus gold wine',2),
  ('orijin bitters',1),
  ('deblek sweet white',2),
  ('deblek sweet red',1),
  ('deblek sweet rosé',2)
), old as (
  select i.id, i.name, i.bar_qty as before, s.qty from public.bar_items i join s on lower(i.name) = s.name where i.section = 'Bar'
), upd as (
  update public.bar_items i set track = true, bar_qty = old.qty
    from old where i.id = old.id
  returning i.id
)
insert into public.stock_moves (item_id, item_name, kind, store_delta, bar_delta, note, by_name)
select old.id, old.name, 'bar count', 0, old.qty - old.before, 'In stock count entered', 'Admin' from old;

-- new items from the list: services (not counted, hidden until you give them a price under Edit menu)
insert into public.bar_items (section, category, name, price, active, sort, track)
select 'Bar', 'Services', v.name, 0, false, 9500, false
  from (values ('Swimming'), ('Gym'), ('Snooker')) as v(name)
 where not exists (select 1 from public.bar_items b where lower(b.name) = lower(v.name));
