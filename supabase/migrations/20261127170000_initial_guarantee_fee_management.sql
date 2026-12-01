-- Guarantee-company contracts are identified from the approval by staff until the approval flag exists.
create table public.initial_guarantee_fee_management (
  initial_guarantee_fee_id uuid primary key default gen_random_uuid(),
  lease_contract_id uuid not null unique references public.lease_contract(lease_contract_id),
  property_id uuid not null references public.asset_master(asset_id),
  tenant_id uuid not null references public.tenant_master(tenant_id),
  guarantee_company_name text not null default '',
  rent_gross_amount numeric(14,0) not null check (rent_gross_amount >= 0),
  parking_gross_amount numeric(14,0) not null default 0 check (parking_gross_amount >= 0),
  fee_amount numeric(14,0) generated always as (round((rent_gross_amount + parking_gross_amount) * 0.8)) stored,
  tax_category text not null default '不課税' check (tax_category = '不課税'),
  payment_due_date date,
  invoice_month date check (invoice_month is null or invoice_month = date_trunc('month',invoice_month)::date),
  invoice_record_id text,
  invoiced_at timestamptz,
  received_at date,
  received_amount numeric(14,0) check (received_amount is null or received_amount >= 0),
  payment_to_guarantor_date date,
  payment_to_guarantor_amount numeric(14,0) check (payment_to_guarantor_amount is null or payment_to_guarantor_amount >= 0),
  code_before text not null default '',
  code_after text not null default '',
  switch_approved_at timestamptz,
  switch_approved_by uuid references auth.users(id),
  code_switched_at timestamptz,
  code_switched_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((payment_to_guarantor_date is null) = (payment_to_guarantor_amount is null)),
  check (received_at is null or received_amount >= fee_amount),
  check (invoiced_at is null or invoice_record_id is not null),
  check (code_switched_at is null or switch_approved_at is not null)
);
create index initial_guarantee_fee_property_idx on public.initial_guarantee_fee_management(property_id,created_at desc);
alter table public.initial_guarantee_fee_management enable row level security;
grant select,insert,update on public.initial_guarantee_fee_management to authenticated;
create policy initial_guarantee_fee_read on public.initial_guarantee_fee_management for select to authenticated using (public.current_account_is_active());
create policy initial_guarantee_fee_insert on public.initial_guarantee_fee_management for insert to authenticated with check (public.current_account_is_admin() or public.current_account_department_id() = (select department_id from public.department_master where department_name='営業部'));
create policy initial_guarantee_fee_update on public.initial_guarantee_fee_management for update to authenticated using (public.current_account_is_admin() or public.current_account_department_id() in (select department_id from public.department_master where department_name in ('営業部','総務経理部'))) with check (public.current_account_is_admin() or public.current_account_department_id() in (select department_id from public.department_master where department_name in ('営業部','総務経理部')));
create trigger initial_guarantee_fee_updated_at before update on public.initial_guarantee_fee_management for each row execute function public.set_updated_at();

-- Reuse the existing special-billing account and invoice item editor.
alter table public.managed_special_billing_setting drop constraint managed_special_billing_setting_kind_check;
alter table public.managed_special_billing_setting add constraint managed_special_billing_setting_kind_check check (kind in ('deposit','garage_certificate','security_card','guarantee_fee'));
insert into public.managed_special_billing_setting(kind,invoice_item_1,invoice_item_2,account_code,subaccount_code)
select 'guarantee_fee','その他','初回保証委託料','0',''
on conflict (kind) do nothing;

create function public.switch_guarantee_tenant_code(p_fee_id uuid, p_after_code text)
returns void language plpgsql security definer set search_path=public,pg_temp as $$
declare v_fee public.initial_guarantee_fee_management%rowtype; v_code public.billing_code%rowtype;
begin
  if not (public.current_account_is_admin() or public.current_account_department_id() = (select department_id from public.department_master where department_name='営業部')) then raise exception '営業部のみコードを切り替えられます'; end if;
  select * into v_fee from public.initial_guarantee_fee_management where initial_guarantee_fee_id=p_fee_id for update;
  if not found then raise exception '管理対象がありません'; end if;
  if v_fee.code_switched_at is not null then raise exception 'コードは切替済みです'; end if;
  if v_fee.switch_approved_at is null then raise exception '営業部の切替判断が必要です'; end if;
  if nullif(btrim(p_after_code),'') is null or btrim(p_after_code) <> v_fee.code_after then raise exception '切替先コードを確認してください'; end if;
  select * into v_code from public.billing_code where property_id=v_fee.property_id and tenant_id=v_fee.tenant_id and is_primary and is_active for update;
  if not found or v_code.issue_code <> v_fee.code_before then raise exception '切替前コードが現在の主コードと一致しません'; end if;
  if exists (select 1 from public.billing_code where property_id=v_fee.property_id and issue_code=v_fee.code_after) then raise exception '切替先コードはすでに使用されています'; end if;
  update public.billing_code set issue_code=v_fee.code_after where billing_code_id=v_code.billing_code_id;
  update public.initial_guarantee_fee_management set code_switched_at=now(),code_switched_by=auth.uid() where initial_guarantee_fee_id=p_fee_id;
  update public.change_request set status='applied',resolved_at=now(),resolved_by=auth.uid(),applied_at=now(),applied_by=auth.uid(),row_version=row_version+1
  where source_type='manual' and source_record_key='guarantee-code-switch:'||p_fee_id and status in ('open','in_review','on_hold','resolved');
end;
$$;
revoke all on function public.switch_guarantee_tenant_code(uuid,text) from public,anon;
grant execute on function public.switch_guarantee_tenant_code(uuid,text) to authenticated;

-- A pending sales request becomes visible on or after the contract start date.
create function public.sync_guarantee_code_switch_requests(p_today date default (now() at time zone 'Asia/Tokyo')::date)
returns integer language plpgsql security definer set search_path=public,pg_temp as $$
declare v_count integer;
begin
  if auth.uid() is null or not public.current_account_is_active() then raise exception '対応依頼を同期する権限がありません'; end if;
  insert into public.change_request(source_type,source_record_key,request_type,status,title,summary,lease_contract_id,source_payload)
  select 'manual','guarantee-code-switch:'||fee.initial_guarantee_fee_id,'other','open',
    '保証会社利用・テナントコード切替判断',
    '営業部：保証契約の開始を確認し、コード切替の可否を判断してください。',
    fee.lease_contract_id,
    jsonb_build_object('task_department','営業部','initial_guarantee_fee_id',fee.initial_guarantee_fee_id)
  from public.initial_guarantee_fee_management fee
  join public.lease_contract contract on contract.lease_contract_id=fee.lease_contract_id
  where contract.contract_start_date <= p_today and fee.switch_approved_at is null
    and not exists (select 1 from public.change_request request where request.source_type='manual' and request.source_record_key='guarantee-code-switch:'||fee.initial_guarantee_fee_id);
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;
revoke all on function public.sync_guarantee_code_switch_requests(date) from public,anon;
grant execute on function public.sync_guarantee_code_switch_requests(date) to authenticated;

create function public.guard_initial_guarantee_fee_update()
returns trigger language plpgsql set search_path=public,pg_temp as $$
begin
  if new.lease_contract_id is distinct from old.lease_contract_id or new.property_id is distinct from old.property_id
    or new.tenant_id is distinct from old.tenant_id or new.code_before is distinct from old.code_before then
    raise exception '登録済み契約と切替前コードは変更できません';
  end if;
  if new.switch_approved_at is distinct from old.switch_approved_at or new.code_after is distinct from old.code_after then
    if not (public.current_account_is_admin() or public.current_account_department_id() = (select department_id from public.department_master where department_name='営業部')) then raise exception '営業部のみコード切替を判断できます'; end if;
    if old.switch_approved_at is not null and new.code_after is distinct from old.code_after then raise exception '切替判断後は切替先コードを変更できません'; end if;
    if new.switch_approved_at is distinct from old.switch_approved_at then new.switch_approved_by := auth.uid(); end if;
  end if;
  if new.invoice_record_id is distinct from old.invoice_record_id or new.invoiced_at is distinct from old.invoiced_at or new.received_at is distinct from old.received_at or new.received_amount is distinct from old.received_amount
    or new.payment_to_guarantor_date is distinct from old.payment_to_guarantor_date or new.payment_to_guarantor_amount is distinct from old.payment_to_guarantor_amount then
    if not (public.current_account_is_admin() or public.current_account_is_accounting_department()) then raise exception '総務経理部のみ請求・入金状態を変更できます'; end if;
  end if;
  if new.code_switched_at is distinct from old.code_switched_at and current_user <> 'postgres' then
    raise exception 'コード切替は専用処理から実行してください';
  end if;
  return new;
end;
$$;
create trigger guard_initial_guarantee_fee_update before update on public.initial_guarantee_fee_management for each row execute function public.guard_initial_guarantee_fee_update();
