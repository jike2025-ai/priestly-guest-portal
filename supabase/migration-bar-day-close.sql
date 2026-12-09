-- Closing the day at the bar: the evening shift closes the day, the supervisor approves it.
-- Already applied to the live database. Safe to run again.
create table if not exists public.bar_day_close (
  day date primary key,
  closed_by text not null,
  closed_shift text,
  closed_at timestamptz not null default now(),
  report jsonb not null,
  status text not null default 'pending',
  approved_by text,
  approved_at timestamptz
);
alter table public.bar_day_close enable row level security;
