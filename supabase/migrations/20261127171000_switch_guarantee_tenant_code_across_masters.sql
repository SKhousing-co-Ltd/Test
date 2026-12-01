-- Keep the contract's billing code and tenant master code in sync for future invoices.
create or replace function public.switch_guarantee_tenant_code(p_fee_id uuid, p_after_code text)
returns void language plpgsql security definer set search_path=public,pg_temp as $$
declare v_fee public.initial_guarantee_fee_management%rowtype;
  v_code public.billing_code%rowtype;
  v_tenant_code public.tenant_billing_code%rowtype;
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
  select * into v_tenant_code from public.tenant_billing_code where tenant_id=v_fee.tenant_id and is_primary for update;
  if found and v_tenant_code.billing_code = v_fee.code_before then
    if exists (select 1 from public.tenant_billing_code where billing_code=v_fee.code_after) then raise exception '切替先コードはテナントマスタですでに使用されています'; end if;
    update public.tenant_billing_code set billing_code=v_fee.code_after where tenant_billing_code_id=v_tenant_code.tenant_billing_code_id;
  end if;
  update public.tenant_master set external_tenant_code=v_fee.code_after where tenant_id=v_fee.tenant_id and external_tenant_code=v_fee.code_before;
  update public.billing_code set issue_code=v_fee.code_after where billing_code_id=v_code.billing_code_id;
  update public.initial_guarantee_fee_management set code_switched_at=now(),code_switched_by=auth.uid() where initial_guarantee_fee_id=p_fee_id;
  update public.change_request set status='applied',resolved_at=now(),resolved_by=auth.uid(),applied_at=now(),applied_by=auth.uid(),row_version=row_version+1
  where source_type='manual' and source_record_key='guarantee-code-switch:'||p_fee_id and status in ('open','in_review','on_hold','resolved');
end;
$$;
