alter table public.asset_tenant_billing_settings
  add column invoice_issue_month_offset smallint not null default 0
  check (invoice_issue_month_offset in (-1, 0));

comment on column public.asset_tenant_billing_settings.invoice_issue_month_offset is
  '請求対象月に対する発行月。-1=前月、0=当月';
