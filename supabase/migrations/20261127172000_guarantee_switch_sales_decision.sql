alter table public.initial_guarantee_fee_management
  add column switch_declined_at timestamptz,
  add column switch_declined_by uuid references auth.users(id);
alter table public.initial_guarantee_fee_management
  add constraint initial_guarantee_fee_switch_decision_check check (switch_approved_at is null or switch_declined_at is null);

create or replace function public.sync_guarantee_code_switch_requests(p_today date default (now() at time zone 'Asia/Tokyo')::date)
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
  where contract.contract_start_date <= p_today and fee.switch_approved_at is null and fee.switch_declined_at is null
    and not exists (select 1 from public.change_request request where request.source_type='manual' and request.source_record_key='guarantee-code-switch:'||fee.initial_guarantee_fee_id);
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

create function public.decline_guarantee_tenant_code_switch(p_fee_id uuid)
returns void language plpgsql security definer set search_path=public,pg_temp as $$
declare v_fee public.initial_guarantee_fee_management%rowtype;
begin
  if not (public.current_account_is_admin() or public.current_account_department_id() = (select department_id from public.department_master where department_name='営業部')) then raise exception '営業部のみ判断できます'; end if;
  select * into v_fee from public.initial_guarantee_fee_management where initial_guarantee_fee_id=p_fee_id for update;
  if not found then raise exception '管理対象がありません'; end if;
  if v_fee.code_switched_at is not null or v_fee.switch_approved_at is not null then raise exception '切替可・切替済みの案件は対象外にできません'; end if;
  update public.initial_guarantee_fee_management set switch_declined_at=now(),switch_declined_by=auth.uid() where initial_guarantee_fee_id=p_fee_id;
  update public.change_request set status='applied',resolved_at=now(),resolved_by=auth.uid(),applied_at=now(),applied_by=auth.uid(),row_version=row_version+1
    where source_type='manual' and source_record_key='guarantee-code-switch:'||p_fee_id and status in ('open','in_review','on_hold','resolved');
end;
$$;
revoke all on function public.decline_guarantee_tenant_code_switch(uuid) from public,anon;
grant execute on function public.decline_guarantee_tenant_code_switch(uuid) to authenticated;

create or replace function public.recheck_open_change_requests()
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare target record; result jsonb; checked_count integer:=0; applied_count integer:=0; open_count integer:=0; skipped_count integer:=0;
begin
  if auth.uid() is null or not (select public.current_account_is_active()) then raise exception '有効なアカウントが必要です'; end if;
  for target in select request.change_request_id,request.row_version from public.change_request request
    where request.status in ('open','in_review','on_hold')
      and request.request_type not in ('contract_term_type_confirmation','contract_renewal_due','fixed_term_contract_end')
      and coalesce(request.source_record_key,'') not like 'guarantee-code-switch:%'
    order by request.updated_at desc,request.change_request_id loop
    result:=private.recheck_change_request_internal(target.change_request_id,target.row_version);
    checked_count:=checked_count+1;
    case result->>'outcome' when 'applied' then applied_count:=applied_count+1; when 'open' then open_count:=open_count+1; else skipped_count:=skipped_count+1; end case;
  end loop;
  return jsonb_build_object('checked_count',checked_count,'applied_count',applied_count,'open_count',open_count,'skipped_count',skipped_count);
end;
$$;
