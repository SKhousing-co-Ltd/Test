alter table public.billing_invoice_split_setting
  add column if not exists other_invoice_number integer not null default 1;

do $$ begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'billing_invoice_split_other_invoice_number_positive'
      and conrelid = 'public.billing_invoice_split_setting'::regclass
  ) then
    alter table public.billing_invoice_split_setting
      add constraint billing_invoice_split_other_invoice_number_positive
      check (other_invoice_number >= 1 and other_invoice_number <= split_count);
  end if;
end $$;
