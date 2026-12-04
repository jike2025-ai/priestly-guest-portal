-- Morning / evening shift that staff pick when they sign in
alter table public.staff_shifts add column if not exists shift_type text;
