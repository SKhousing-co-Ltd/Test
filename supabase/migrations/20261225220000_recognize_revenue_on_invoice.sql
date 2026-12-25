alter table public.lease_contract
  add column if not exists recognize_on_invoice boolean not null default false;

create or replace function public.set_lease_contract_recognize_on_invoice(
  p_lease_contract_id uuid,
  p_recognize_on_invoice boolean
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.current_account_is_active()
     or not (public.current_account_role() = 'admin' or public.current_account_is_accounting_department()) then
    raise exception '請求条件を更新する権限がありません';
  end if;

  update public.lease_contract
  set recognize_on_invoice = p_recognize_on_invoice,
      updated_at = now()
  where lease_contract_id = p_lease_contract_id;

  if not found then
    raise exception '契約が見つかりません';
  end if;
end;
$$;

revoke all on function public.set_lease_contract_recognize_on_invoice(uuid, boolean) from public, anon;
grant execute on function public.set_lease_contract_recognize_on_invoice(uuid, boolean) to authenticated;
