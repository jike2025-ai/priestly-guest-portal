-- Bar v3: split payments (cash + transfer + POS), credit (debt), shift on each sale, daily food availability.
-- Run once in Supabase (SQL editor) after the earlier bar migrations. Safe to run again.
alter table public.bar_tabs add column if not exists payments jsonb;              -- [{m:'cash'|'transfer'|'pos', amt:number}]
alter table public.bar_tabs add column if not exists shift text;                  -- morning | evening (shift of the person who took the sale)
alter table public.bar_tabs add column if not exists debt_note text;              -- phone number or note for a credit sale
alter table public.bar_tabs add column if not exists debt_cleared_at timestamptz;
alter table public.bar_tabs add column if not exists debt_cleared_by text;
alter table public.bar_tabs add column if not exists clear_shift text;
create index if not exists bar_tabs_debt on public.bar_tabs (status, paid_at desc);
create index if not exists bar_tabs_cleared on public.bar_tabs (debt_cleared_at desc);

-- food is not counted; it is simply "available today" or not
alter table public.bar_items add column if not exists avail_on date;
update public.bar_items set track = false, store_qty = 0, bar_qty = 0 where section = 'Food';
