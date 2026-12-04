-- Bar stock: store counts, bar (in stock) counts, refill requests, movement history, extra categories.
-- Run once in Supabase (SQL editor) after migration-bar.sql. Safe to run again.
alter table public.bar_items add column if not exists track boolean not null default false;     -- counted? (turns on when stock is entered)
alter table public.bar_items add column if not exists store_qty integer not null default 0 check (store_qty >= 0);
alter table public.bar_items add column if not exists bar_qty integer not null default 0 check (bar_qty >= 0);
alter table public.bar_items add column if not exists low_at integer not null default 3;         -- "low" warning at or below this

create table if not exists public.bar_requests (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null,
  item_name text not null,
  qty integer not null check (qty > 0),
  note text,
  status text not null default 'pending',          -- pending | approved | declined
  requested_by text not null,
  requested_at timestamptz not null default now(),
  resolved_by text,
  resolved_at timestamptz,
  qty_approved integer,
  response text
);
alter table public.bar_requests enable row level security;
create index if not exists bar_requests_status on public.bar_requests (status, requested_at desc);

create table if not exists public.stock_moves (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null,
  item_name text not null,
  kind text not null,                               -- received | transfer | return | store count | bar count
  store_delta integer not null default 0,
  bar_delta integer not null default 0,
  note text,
  by_name text,
  at timestamptz not null default now()
);
alter table public.stock_moves enable row level security;
create index if not exists stock_moves_at on public.stock_moves (at desc);

create table if not exists public.bar_cats (
  id uuid primary key default gen_random_uuid(),
  section text not null default 'Bar',
  name text not null,
  unique (section, name)
);
alter table public.bar_cats enable row level security;
