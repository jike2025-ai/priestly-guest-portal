-- Opening stock for the bar (the "In stock" count). Run once in Supabase (SQL editor) after migration-bar-v3.sql.
-- It only fills items that are not counted yet, so running it again will not overwrite later counts.
-- Food is never counted. Water is left alone (already entered).
with s(name, qty) as (values
  ('heineken big',0),
  ('heineken small',14),
  ('medium stout',17),
  ('small stout',16),
  ('smirnoff ice bottle',19),
  ('desperado',16),
  ('trophy beer',9),
  ('trophy stout',15),
  ('hero',5),
  ('life',0),
  ('star',10),
  ('odogwu bitters',13),
  ('orijin bitters',0),
  ('vitamilk',0),
  ('vita banana',0),
  ('sprite',1),
  ('coke',5),
  ('fanta',5),
  ('fayrouz bottle',0),
  ('fayrouz can',17),
  ('maltina bottle',23),
  ('maltina can',0),
  ('amstel bottle',22),
  ('amstel can',0),
  ('monster',11),
  ('pure heaven',19),
  ('legend big',10),
  ('origin beer',15),
  ('smirnoff ice can',8),
  ('smirnoff double black can',9),
  ('black bullet',13),
  ('budweiser',6),
  ('flying fish',0),
  ('v smartic',1),
  ('chi exotic',2),
  ('chivita',1),
  ('hollandia yogurt',0),
  ('nosco yogurt',6),
  ('nutri milk',5),
  ('dudu fruit',0),
  ('dudu yogurt',0),
  ('four cousins',3),
  ('baron romero',3),
  ('ascon agor',1),
  ('carlo rossi',1),
  ('martell',1),
  ('vasino',2),
  ('hennessy',2),
  ('glenfiddich',2),
  ('black label',0),
  ('campari',2),
  ('chamdor',1),
  ('veleta red grape',0),
  ('veleta peach',0),
  ('4th street',1),
  ('gucci wine',15),
  ('angel red grape',3),
  ('d''angelus gold wine',2),
  ('orijin bitters bottle',1),
  ('deblek sweet white',2),
  ('deblek sweet red',1),
  ('deblek sweet rosé',2)
), upd as (
  update public.bar_items i
     set track = true, bar_qty = s.qty, store_qty = 0
    from s
   where i.section = 'Bar' and i.track = false and lower(i.name) = s.name
  returning i.id, i.name, s.qty
)
insert into public.stock_moves (item_id, item_name, kind, store_delta, bar_delta, note, by_name)
select id, name, 'bar count', 0, qty, 'Opening stock', 'Admin' from upd;

-- shisha accessories (hidden from the menu, counted only; set a price later if you sell them)
insert into public.bar_items (section, category, name, price, active, sort, track, bar_qty, store_qty)
select 'Bar', 'Shisha accessories', v.name, 0, false, 9000, true, v.qty, 0
  from (values ('Shisha flavours', 27), ('Shisha foils', 46), ('Shisha tips', 193)) as v(name, qty)
 where not exists (select 1 from public.bar_items b where lower(b.name) = lower(v.name));
