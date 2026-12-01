-- 従契約の請求書を、同一テナントの別ビルにある主契約へまとめる。
create table public.lease_contract_cross_asset_billing (
  lease_contract_id uuid primary key references public.lease_contract(lease_contract_id) on delete cascade,
  main_lease_contract_id uuid not null references public.lease_contract(lease_contract_id) on delete restrict,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id),
  constraint cross_asset_contracts_differ check (lease_contract_id <> main_lease_contract_id)
);
create index lease_contract_cross_asset_billing_main_idx on public.lease_contract_cross_asset_billing(main_lease_contract_id);
alter table public.lease_contract_cross_asset_billing enable row level security;
grant select on public.lease_contract_cross_asset_billing to authenticated;
create policy lease_contract_cross_asset_billing_read on public.lease_contract_cross_asset_billing
  for select to authenticated using (public.current_account_is_active());

create function public.set_lease_contract_cross_asset_billing(p_lease_contract_id uuid, p_main_lease_contract_id uuid)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare source_tenant uuid; target_tenant uuid; source_asset uuid; target_asset uuid;
begin
  if not public.current_account_is_active() or not (public.current_account_role() = 'admin' or public.current_account_is_accounting_department()) then
    raise exception '請求条件を更新する権限がありません';
  end if;
  select tenant_id into source_tenant from public.lease_contract where lease_contract_id = p_lease_contract_id;
  if source_tenant is null then raise exception '従契約が見つかりません'; end if;
  if p_main_lease_contract_id is null then
    delete from public.lease_contract_cross_asset_billing where lease_contract_id = p_lease_contract_id;
    return;
  end if;
  select tenant_id into target_tenant from public.lease_contract where lease_contract_id = p_main_lease_contract_id;
  select u.property_id into source_asset from public.lease_contract_unit cu join public.unit_master u on u.unit_id = cu.unit_id where cu.lease_contract_id = p_lease_contract_id limit 1;
  select u.property_id into target_asset from public.lease_contract_unit cu join public.unit_master u on u.unit_id = cu.unit_id where cu.lease_contract_id = p_main_lease_contract_id limit 1;
  if target_tenant is distinct from source_tenant or source_asset is null or target_asset is null or source_asset = target_asset then
    raise exception '同じテナントの別ビルにある主契約を指定してください';
  end if;
  if exists (select 1 from public.lease_contract_cross_asset_billing where lease_contract_id = p_main_lease_contract_id) then
    raise exception '別の主契約に紐づく契約は主契約にできません';
  end if;
  insert into public.lease_contract_cross_asset_billing(lease_contract_id,main_lease_contract_id,updated_by)
  values (p_lease_contract_id,p_main_lease_contract_id,auth.uid())
  on conflict (lease_contract_id) do update set main_lease_contract_id=excluded.main_lease_contract_id,updated_at=now(),updated_by=auth.uid();
end;
$$;
revoke all on function public.set_lease_contract_cross_asset_billing(uuid,uuid) from public, anon;
grant execute on function public.set_lease_contract_cross_asset_billing(uuid,uuid) to authenticated;
