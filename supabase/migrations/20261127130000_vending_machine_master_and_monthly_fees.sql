-- 自販機マスタとKANAMEISAIから受け取る月次販売フィーの保存先。
create table public.vending_machine (
  vending_machine_id uuid primary key default gen_random_uuid(),
  asset_id uuid not null references public.asset_master(asset_id) on delete restrict,
  machine_name text not null check (length(btrim(machine_name)) > 0),
  machine_code text,
  installation_location text not null default '',
  operator_name text not null default '',
  kanameisai_reference text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id),
  unique (asset_id, machine_code)
);
create index vending_machine_asset_idx on public.vending_machine(asset_id, is_active);
comment on table public.vending_machine is 'ビルに設置した自販機のマスタ。KANAMEISAI識別子は連携準備用。';

create table public.vending_monthly_fee (
  vending_machine_id uuid not null references public.vending_machine(vending_machine_id) on delete restrict,
  fee_month date not null check (fee_month = date_trunc('month', fee_month)::date),
  expected_amount numeric(14,0) not null check (expected_amount >= 0),
  source_reference text,
  source_updated_at timestamptz,
  imported_at timestamptz not null default now(),
  primary key (vending_machine_id, fee_month)
);
create index vending_monthly_fee_month_idx on public.vending_monthly_fee(fee_month);
comment on table public.vending_monthly_fee is '自販機別・月別の販売フィー予定額。KANAMEISAI連携で登録する。';

alter table public.vending_machine enable row level security;
alter table public.vending_monthly_fee enable row level security;
grant select on public.vending_machine, public.vending_monthly_fee to authenticated;
grant insert, update on public.vending_machine to authenticated;
grant select, insert, update, delete on public.vending_machine, public.vending_monthly_fee to service_role;
create policy vending_machine_read on public.vending_machine for select to authenticated
  using (public.current_account_is_active());
create policy vending_machine_admin_insert on public.vending_machine for insert to authenticated
  with check (public.current_account_is_active() and public.current_account_role() = 'admin');
create policy vending_machine_admin_update on public.vending_machine for update to authenticated
  using (public.current_account_is_active() and public.current_account_role() = 'admin')
  with check (public.current_account_is_active() and public.current_account_role() = 'admin');
create policy vending_monthly_fee_read on public.vending_monthly_fee for select to authenticated
  using (public.current_account_is_active());

create function public.touch_vending_machine()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
  new.updated_at := now();
  new.updated_by := auth.uid();
  return new;
end;
$$;
create trigger touch_vending_machine before insert or update on public.vending_machine
  for each row execute function public.touch_vending_machine();
