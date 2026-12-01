create table public.asset_tenant_billing_settings (
  asset_id uuid primary key references public.asset_master(asset_id) on delete cascade,
  billing_owner_user_id uuid references public.user_profiles(user_id) on delete set null,
  first_reviewer_user_id uuid references public.user_profiles(user_id) on delete set null,
  invoice_issue_day smallint not null default 1 check (invoice_issue_day between 1 and 31),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id)
);

alter table public.asset_tenant_billing_settings enable row level security;
grant select, insert, update on public.asset_tenant_billing_settings to authenticated;
create policy asset_tenant_billing_settings_read on public.asset_tenant_billing_settings
  for select to authenticated using (public.current_account_is_active());
create policy asset_tenant_billing_settings_insert on public.asset_tenant_billing_settings
  for insert to authenticated with check (public.current_account_is_admin());
create policy asset_tenant_billing_settings_update on public.asset_tenant_billing_settings
  for update to authenticated using (public.current_account_is_admin()) with check (public.current_account_is_admin());

comment on table public.asset_tenant_billing_settings is 'テナント請求対象ビルごとの担当者、一次確認者、毎月の請求書発行日';
