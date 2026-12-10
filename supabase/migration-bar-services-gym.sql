-- Services (Swimming, Snooker, Gym) and gym members. Already applied to the live database. Safe to run again.
create table if not exists public.gym_members (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  name text not null, phone text, plan text not null,
  start_on date not null, end_on date not null,
  amount integer not null default 0, tab_id uuid, note text, created_by text, shift text
);
create index if not exists gym_members_end_idx on public.gym_members (end_on);
alter table public.gym_members enable row level security;
update public.bar_items set section='Services', category='Swimming pool', name='Swimming', active=true, track=false where section='Bar' and name='Swimming' and category='Services';
update public.bar_items set section='Services', category='Game room', name='Snooker', active=true, track=false where section='Bar' and name='Snooker' and category='Services';
update public.bar_items set section='Services', category='Gym', name='Gym - day pass', active=false, track=false where section='Bar' and name='Gym' and category='Services';
insert into public.bar_items (section, category, name, price, active, sort, track)
select 'Services','Gym', v.name, 0, false, 9500, false from (values ('Gym - weekly'),('Gym - monthly')) v(name)
where not exists (select 1 from public.bar_items b where b.name=v.name);

-- Membership cards (weekly and monthly members)
alter table gym_members add column if not exists email text;
alter table gym_members add column if not exists no bigint generated always as identity;
alter table gym_members add column if not exists card_sent_at timestamptz;
alter table gym_members add column if not exists notified_at timestamptz;
