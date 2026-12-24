alter table public.meter_reading_contract
  add column if not exists surcharge_billable jsonb not null default '{}'::jsonb;
