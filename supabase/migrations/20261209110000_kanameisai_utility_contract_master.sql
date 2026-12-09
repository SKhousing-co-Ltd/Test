-- Shared DB destination for KANAMEISAI utility contracts.
create table public.kanameisai_utility_contract_master (
  external_contract_id text primary key,
  asset_id uuid not null references public.asset_master(asset_id) on delete restrict,
  report_category text not null check (report_category in ('electricity', 'water', 'gas')),
  is_active boolean not null default true,
  updated_at timestamptz not null default now()
);
create index kanameisai_utility_contract_asset_category_idx
  on public.kanameisai_utility_contract_master(asset_id, report_category) where is_active;

-- Absence is meaningful only after that asset's contracts have been synchronized.
create table public.kanameisai_utility_contract_sync (
  asset_id uuid primary key references public.asset_master(asset_id) on delete cascade,
  synced_at timestamptz not null default now()
);

alter table public.kanameisai_utility_contract_master enable row level security;
alter table public.kanameisai_utility_contract_sync enable row level security;
grant select on public.kanameisai_utility_contract_master, public.kanameisai_utility_contract_sync to authenticated;
grant select, insert, update, delete on public.kanameisai_utility_contract_master, public.kanameisai_utility_contract_sync to service_role;
create policy kanameisai_utility_contract_admin_read on public.kanameisai_utility_contract_master
  for select to authenticated using (public.current_account_is_admin());
create policy kanameisai_utility_contract_sync_admin_read on public.kanameisai_utility_contract_sync
  for select to authenticated using (public.current_account_is_admin());
