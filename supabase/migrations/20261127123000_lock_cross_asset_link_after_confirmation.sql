-- 当月の請求書・請求明細を確定した後の請求先変更は、先に確定取消を求める。
create function public.guard_cross_asset_link_after_confirmation()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare source_asset uuid; old_target_asset uuid; new_target_asset uuid; current_month date := date_trunc('month',now() at time zone 'Asia/Tokyo')::date;
begin
  select u.property_id into source_asset from public.lease_contract_unit cu join public.unit_master u on u.unit_id=cu.unit_id where cu.lease_contract_id=coalesce(new.lease_contract_id,old.lease_contract_id) limit 1;
  select u.property_id into old_target_asset from public.lease_contract_unit cu join public.unit_master u on u.unit_id=cu.unit_id where cu.lease_contract_id=old.main_lease_contract_id limit 1;
  select u.property_id into new_target_asset from public.lease_contract_unit cu join public.unit_master u on u.unit_id=cu.unit_id where cu.lease_contract_id=new.main_lease_contract_id limit 1;
  if exists (
    select 1 from public.tenant_invoice_sheet s
    cross join lateral jsonb_each(coalesce(s.sheet->'invoiceStatuses','{}'::jsonb)) status
    where s.billing_month=current_month and s.asset_id in (source_asset,old_target_asset,new_target_asset)
      and status.value->>'state'='issued'
  ) or exists (
    select 1 from public.revenue_posting_source s
    where s.billing_month=current_month and s.asset_id in (source_asset,old_target_asset,new_target_asset) and s.released_at is null
  ) then raise exception '当月の請求書または請求明細が確定済みです。先に確定取消してください'; end if;
  return coalesce(new,old);
end;
$$;
revoke all on function public.guard_cross_asset_link_after_confirmation() from public,anon,authenticated;
create trigger guard_cross_asset_link_after_confirmation
  before insert or update or delete on public.lease_contract_cross_asset_billing
  for each row execute function public.guard_cross_asset_link_after_confirmation();
