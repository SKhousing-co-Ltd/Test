update public.managed_special_billing_setting
set invoice_item_1 = 'YYYY/M/D発行分',
    invoice_item_2 = 'その他',
    updated_at = now()
where kind = 'garage_certificate';

alter table public.managed_special_billing_setting
  add constraint garage_certificate_invoice_items_fixed check (
    kind <> 'garage_certificate'
    or (invoice_item_1 = 'YYYY/M/D発行分' and invoice_item_2 = 'その他')
  );

create view public.garage_certificate_invoice_line with (security_invoker = true) as
select
  record.id as garage_certificate_record_id,
  record.lease_contract_id,
  record.batch_id,
  (extract(year from record.issued_on)::integer::text || '/'
    || extract(month from record.issued_on)::integer::text || '/'
    || extract(day from record.issued_on)::integer::text || '発行分') as invoice_item_1,
  'その他'::text as invoice_item_2,
  record.quantity,
  '部'::text as unit,
  record.unit_fee_amount as unit_price,
  record.quantity * record.unit_fee_amount as amount_excluding_tax,
  '車庫証明発行手数料'::text as notes,
  setting.account_code,
  setting.subaccount_code,
  account.official_name as account_name,
  subaccount.official_name as subaccount_name
from public.garage_certificate_records record
cross join public.managed_special_billing_setting setting
left join public.kanameisai_account account on account.account_code = setting.account_code
left join public.kanameisai_subaccount subaccount
  on subaccount.account_code = setting.account_code and subaccount.subaccount_code = setting.subaccount_code
where setting.kind = 'garage_certificate';

grant select on public.garage_certificate_invoice_line to authenticated;
