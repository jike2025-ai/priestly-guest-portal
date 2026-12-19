-- Front-desk manual discount: records who gave it, the normal stay price and the agreed price.
alter table bookings
  add column if not exists discount_from integer,
  add column if not exists discount_final integer,
  add column if not exists discount_by text,
  add column if not exists discount_at timestamptz;
