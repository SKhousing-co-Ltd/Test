alter table public.meter_reading_contract
  drop constraint if exists meter_reading_contract_split_items_check;

alter table public.meter_reading_contract
  add constraint meter_reading_contract_split_items_check
  check (split_items <@ array['rent', 'common', 'storage', 'signage', 'variable']::text[]);
