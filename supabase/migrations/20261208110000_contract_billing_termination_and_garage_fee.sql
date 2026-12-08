alter table public.lease_contract
  add column if not exists prorate_on_move_out boolean not null default false,
  add column if not exists garage_certificate_fee_amount numeric(12, 2) not null default 10000
    check (garage_certificate_fee_amount >= 0);

-- Existing contracts use the same defaults as newly created contracts.
update public.lease_contract
set prorate_on_move_out = false,
    garage_certificate_fee_amount = 10000
where prorate_on_move_out is distinct from false
   or garage_certificate_fee_amount is distinct from 10000;

comment on column public.lease_contract.prorate_on_move_out is '解約月の固定費を解約日まで日割りする';
comment on column public.lease_contract.garage_certificate_fee_amount is '駐車場契約の車庫証明発行手数料（税抜）';

alter table public.garage_certificate_records
  add column if not exists lease_contract_id uuid references public.lease_contract(lease_contract_id);

create or replace function public.update_lease_contract_additional_billing_terms(
  p_lease_contract_id uuid,
  p_prorate_on_move_out boolean,
  p_garage_certificate_fee_amount numeric
) returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.current_account_is_active()
     or not (public.current_account_role() = 'admin' or public.current_account_is_accounting_department()) then
    raise exception '請求条件を更新する権限がありません';
  end if;
  if p_prorate_on_move_out is null or p_garage_certificate_fee_amount is null
     or p_garage_certificate_fee_amount < 0 then
    raise exception '請求条件の値が不正です';
  end if;
  update public.lease_contract
  set prorate_on_move_out = p_prorate_on_move_out,
      garage_certificate_fee_amount = p_garage_certificate_fee_amount,
      updated_at = now()
  where lease_contract_id = p_lease_contract_id;
  if not found then raise exception '契約が見つかりません'; end if;
end;
$$;
revoke all on function public.update_lease_contract_additional_billing_terms(uuid, boolean, numeric) from public, anon;
grant execute on function public.update_lease_contract_additional_billing_terms(uuid, boolean, numeric) to authenticated;
