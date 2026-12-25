alter table public.lease_contract drop constraint if exists ck_lease_contract_status;
alter table public.lease_contract add constraint ck_lease_contract_status
  check (contract_status in ('draft', 'scheduled', 'active', 'terminated', 'expired', 'cancelled'));
alter table public.lease_contract drop constraint if exists lease_contract_contract_status_check;
alter table public.lease_contract add constraint lease_contract_contract_status_check
  check (contract_status in ('draft', 'scheduled', 'active', 'terminated', 'expired', 'cancelled'));

alter table public.appsuite_request_code_classification drop constraint if exists ck_appsuite_request_action_type;
alter table public.appsuite_request_code_classification add constraint ck_appsuite_request_action_type
  check (action_type in ('contract_create', 'contract_update', 'contract_terminate', 'contract_cancel', 'other', 'excluded'));

create or replace function public.save_appsuite_request_code_classification(
  p_appsuite_code text, p_display_name text, p_action_type text, p_is_enabled boolean default true
) returns void language plpgsql security definer set search_path = public as $$
declare v_code text := upper(trim(p_appsuite_code));
begin
  if public.current_account_role() <> 'admin' then raise exception 'システム管理者権限が必要です'; end if;
  if v_code !~ '^[A-Z0-9]{2,3}$' then raise exception '申請コードは2〜3文字の英数字で指定してください'; end if;
  if coalesce(trim(p_display_name), '') = '' then raise exception '分類名を入力してください'; end if;
  if p_action_type not in ('contract_create', 'contract_update', 'contract_terminate', 'contract_cancel', 'other', 'excluded') then raise exception '処理分類が正しくありません'; end if;
  insert into public.appsuite_request_code_classification(appsuite_code, display_name, action_type, is_enabled, updated_by, updated_at)
  values (v_code, trim(p_display_name), p_action_type, coalesce(p_is_enabled, true), auth.uid(), now())
  on conflict (appsuite_code) do update set display_name = excluded.display_name, action_type = excluded.action_type,
    is_enabled = excluded.is_enabled, updated_by = auth.uid(), updated_at = now();
  if not coalesce(p_is_enabled, true) or p_action_type = 'excluded' then
    update public.change_request set status = 'excluded'
     where source_type = 'desknets' and appsuite_code = v_code and status in ('open', 'in_review', 'on_hold');
  end if;
  update public.appsuite_record set president_approval_status = president_approval_status
   where upper(substring(upper(ringi_number) from '^SKH?-([A-Z0-9]{2,3})-')) = v_code;
end;
$$;

create or replace function public.enqueue_support_request_v2_from_appsuite()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_code text;
  v_rule public.appsuite_request_code_classification;
  v_property_id uuid;
  v_assigned_to uuid;
  v_request_type varchar(50);
  v_category varchar(24);
  v_request_id uuid;
  v_title text;
  v_summary text;
  v_key text := concat(new.app_id, ':', new.data_id);
  v_existing public.change_request;
  v_cancel_target_ringi text;
begin
  if lower(trim(coalesce(new.approval_status, ''))) in ('否認', '否決', '却下', 'denied', 'rejected') then
    insert into public.change_request_action_log(change_request_id, action_type, previous_status, next_status, details)
    select request.change_request_id, 'excluded', request.status, 'excluded',
      jsonb_build_object('reason', 'appsuite_approval_denied', 'approval_status', new.approval_status,
        'appsuite_record_id', new.appsuite_record_id)
      from public.change_request request
     where request.source_type = 'desknets'
       and request.source_appsuite_record_id = new.appsuite_record_id
       and request.status in ('draft', 'open', 'in_review', 'on_hold');
    update public.change_request request set status = 'excluded'
     where request.source_type = 'desknets' and request.source_appsuite_record_id = new.appsuite_record_id
       and request.status in ('draft', 'open', 'in_review', 'on_hold');
    return new;
  end if;
  if not new.is_present or new.is_cancelled or coalesce(trim(new.ringi_number), '') = ''
     or coalesce(new.president_approval_status, public.appsuite_text_value(new.raw_payload, '社長決裁')) is distinct from '社長決裁済' then return new; end if;
  v_code := substring(upper(trim(new.ringi_number)) from '^SKH?-([A-Z0-9]{2,3})-');
  if v_code is null then return new; end if;
  if exists (select 1 from public.workflow_contract_link where appsuite_record_id = new.appsuite_record_id)
     or exists (select 1 from public.workflow_historical_contract_link where appsuite_record_id = new.appsuite_record_id) then return new; end if;
  select * into v_rule from public.appsuite_request_code_classification where appsuite_code = v_code;
  if found and (not v_rule.is_enabled or v_rule.action_type = 'excluded') then return new; end if;
  v_cancel_target_ringi := public.appsuite_json_text(new.raw_payload, '取下稟議番号');
  v_category := case when v_code = 'CAN' and coalesce(trim(v_cancel_target_ringi), '') <> '' then 'other'
    when not found then 'unclassified' else case v_rule.action_type
      when 'contract_create' then 'new_contract' when 'contract_update' then 'change'
      when 'contract_terminate' then 'termination' when 'contract_cancel' then 'cancel'
      when 'other' then 'other' else 'unclassified' end end;
  v_request_type := case when v_code = 'CAN' and coalesce(trim(v_cancel_target_ringi), '') <> '' then 'approval_cancel'
    when found and v_rule.action_type in ('contract_create', 'contract_update', 'contract_terminate', 'contract_cancel') then v_rule.action_type
    else 'other' end;
  select am.asset_id into v_property_id from public.asset_master am
   where lower(trim(am.asset_name)) = lower(trim(public.appsuite_contract_property(new.raw_payload))) limit 1;
  if v_property_id is not null then
    select assigned_to into v_assigned_to from public.appsuite_request_assignment_rule where appsuite_code = v_code and property_id = v_property_id;
  end if;
  v_title := case v_category when 'new_contract' then '新規契約' when 'change' then '契約変更'
    when 'termination' then '解約' when 'cancel' then 'キャンセル' when 'other' then 'その他' else '未分類' end
    || ': ' || coalesce(new.property_name, '物件未設定') || ' / ' || coalesce(new.tenant_name, '契約者未設定');
  v_summary := case v_category when 'new_contract' then '社長決裁済です。契約条件と区画を確認し、新しい契約レコードを作成してください。'
    when 'change' then '社長決裁済です。原契約と変更内容を確認し、反映項目を入力してください。'
    when 'termination' then '社長決裁済です。対象契約・区画と解約日を確認してください。'
    when 'cancel' then '社長決裁済です。同一物件の対象契約を選択してキャンセルしてください。'
    when 'other' then '社長決裁済です。申請内容を確認し、必要な手動処理を行ってください。'
    else '申請コードが未分類です。管理者またはマネージャーに分類と担当者割当を依頼してください。' end;
  select * into v_existing from public.change_request where source_type = 'desknets' and source_record_key = v_key
    and status not in ('applied', 'excluded') order by created_at limit 1 for update;
  if found then
    if v_existing.source_payload is not distinct from new.raw_payload and v_existing.request_type = v_request_type
       and v_existing.appsuite_code = v_code and v_existing.classification_category = v_category
       and v_existing.title = v_title and v_existing.summary = v_summary then return new; end if;
    if v_existing.source_payload is distinct from new.raw_payload then
      insert into public.change_request_source_revision(change_request_id, previous_payload, next_payload, source_updated_at)
      values(v_existing.change_request_id, v_existing.source_payload, new.raw_payload, new.source_updated_at);
      update public.change_request set source_payload = new.raw_payload, source_change_pending = true,
        source_appsuite_record_id = new.appsuite_record_id, request_type = v_request_type,
        appsuite_code = v_code, classification_category = v_category, title = v_title, summary = v_summary
       where change_request_id = v_existing.change_request_id;
      insert into public.change_request_action_log(change_request_id, action_type, details)
      values(v_existing.change_request_id, 'source_updated', jsonb_build_object('appsuite_code', v_code));
    else
      update public.change_request set request_type = v_request_type, appsuite_code = v_code,
        classification_category = v_category, title = v_title, summary = v_summary
       where change_request_id = v_existing.change_request_id;
    end if;
    v_request_id := v_existing.change_request_id;
  else
    insert into public.change_request(source_type, source_record_key, request_type, status, title, summary,
      source_payload, proposed_payload, source_appsuite_record_id, appsuite_code, classification_category, assigned_to)
    values('desknets', v_key, v_request_type, 'open', v_title, v_summary, new.raw_payload, '{}'::jsonb,
      new.appsuite_record_id, v_code, v_category, v_assigned_to) returning change_request_id into v_request_id;
  end if;
  if not exists(select 1 from public.change_request_item where change_request_id = v_request_id) then
    insert into public.change_request_item(change_request_id, entity_type, validation_status, validation_message)
    values(v_request_id, 'other', case when v_category = 'unclassified' or v_assigned_to is null then 'warning' else 'pending' end,
      case when v_category = 'unclassified' then '申請コードを管理者またはマネージャーが分類してください。'
        when v_assigned_to is null then '物件と申請コードの担当者割当がありません。'
        else '申請内容を確認してください。' end);
  end if;
  return new;
end;
$$;

create or replace function public.complete_appsuite_contract_cancellation(
  p_change_request_id uuid, p_expected_row_version integer, p_lease_contract_ids uuid[]
) returns public.change_request
language plpgsql security definer set search_path = public as $$
declare
  v_request public.change_request;
  v_previous_status varchar(20);
  v_requested_count integer;
  v_target_count integer;
  v_property_count integer;
  v_property_id uuid;
  v_previous_contract_statuses jsonb;
begin
  if not public.current_account_is_active() then raise exception '有効なアカウントが必要です'; end if;
  select * into v_request from public.change_request where change_request_id = p_change_request_id for update;
  if not found or v_request.source_type <> 'desknets' or v_request.request_type <> 'contract_cancel'
     or v_request.classification_category <> 'cancel' then raise exception '契約キャンセル依頼が見つかりません'; end if;
  if public.current_account_role() not in ('admin', 'manager')
     and (public.current_account_role() <> 'staff' or v_request.assigned_to is distinct from auth.uid()) then
    raise exception '自分に割り当てられた依頼のみ完了できます';
  end if;
  if v_request.source_change_pending then raise exception 'AppSuite原文の変更内容を確認してから完了してください'; end if;
  if v_request.row_version <> p_expected_row_version or v_request.status not in ('open', 'in_review', 'on_hold') then
    raise exception '依頼が更新されています。再読み込みしてください';
  end if;
  if coalesce(array_length(p_lease_contract_ids, 1), 0) = 0 then raise exception 'キャンセルする契約を選択してください'; end if;
  select count(distinct id) into v_requested_count from unnest(p_lease_contract_ids) as id;
  if v_requested_count <> cardinality(p_lease_contract_ids) then raise exception '契約が重複して選択されています'; end if;
  select count(distinct contract.lease_contract_id), count(distinct unit.property_id), min(unit.property_id::text)::uuid
    into v_target_count, v_property_count, v_property_id
    from public.lease_contract contract
    join unnest(p_lease_contract_ids) as selected(lease_contract_id) using (lease_contract_id)
    join public.lease_contract_unit contract_unit using (lease_contract_id)
    join public.unit_master unit using (unit_id)
   where contract.contract_status in ('draft', 'scheduled', 'active');
  if v_target_count <> v_requested_count then raise exception '対象契約が見つからないか、キャンセル可能な状態ではありません'; end if;
  if v_property_count <> 1 or v_property_id is null then raise exception '同一物件の契約だけを選択してください'; end if;
  select jsonb_object_agg(lease_contract_id::text, contract_status) into v_previous_contract_statuses
    from public.lease_contract where lease_contract_id = any(p_lease_contract_ids);
  select status into v_previous_status from public.change_request where change_request_id = p_change_request_id;
  update public.lease_contract set contract_status = 'cancelled', row_version = row_version + 1, updated_at = now()
   where lease_contract_id = any(p_lease_contract_ids) and contract_status in ('draft', 'scheduled', 'active');
  if not found then raise exception '対象契約はすでに更新されています。再読み込みしてください'; end if;
  update public.change_request set status = 'applied', resolved_at = now(), resolved_by = auth.uid(),
    applied_at = now(), applied_by = auth.uid()
   where change_request_id = p_change_request_id and row_version = p_expected_row_version returning * into v_request;
  if not found then raise exception '依頼が更新されています。再読み込みしてください'; end if;
  insert into public.change_request_action_log(change_request_id, action_type, previous_status, next_status, details, performed_by)
  values(v_request.change_request_id, 'applied', v_previous_status, 'applied',
    jsonb_build_object('completion_mode', 'contract_cancellation', 'lease_contract_ids', to_jsonb(p_lease_contract_ids),
      'previous_contract_statuses', v_previous_contract_statuses, 'next_contract_status', 'cancelled', 'property_id', v_property_id), auth.uid());
  return v_request;
end;
$$;

revoke all on function public.complete_appsuite_contract_cancellation(uuid, integer, uuid[]) from public, anon;
grant execute on function public.complete_appsuite_contract_cancellation(uuid, integer, uuid[]) to authenticated;

create or replace function public.list_approval_cancellation_contract_candidates(
  p_change_request_id uuid, p_target_appsuite_record_id uuid
) returns table (
  lease_contract_id uuid, property_id uuid, property_name text, tenant_name text,
  contract_status varchar, contract_start_date date, contract_end_date date
)
language plpgsql security definer set search_path = public as $$
declare
  v_request public.change_request;
begin
  if not public.current_account_is_active() then raise exception 'An active account is required'; end if;
  select * into v_request from public.change_request where change_request_id = p_change_request_id;
  if not found or v_request.request_type <> 'approval_cancel' then raise exception 'Approval cancellation request was not found'; end if;
  if public.current_account_role() not in ('admin', 'manager')
     and (public.current_account_role() <> 'staff' or v_request.assigned_to is distinct from auth.uid()) then
    raise exception 'You cannot access this request';
  end if;
  if v_request.source_change_pending then raise exception 'Review the latest AppSuite source first'; end if;
  if not exists (
    select 1 from public.list_approval_cancellation_candidates(p_change_request_id) candidate
     where candidate.appsuite_record_id = p_target_appsuite_record_id
  ) then raise exception 'Target approval is not a candidate for this request'; end if;

  return query
  with linked_contracts as (
    select link.lease_contract_id
      from public.workflow_contract_link link
     where link.appsuite_record_id = p_target_appsuite_record_id
    union
    select request.lease_contract_id
      from public.change_request request
     where request.source_appsuite_record_id = p_target_appsuite_record_id
       and request.status = 'applied' and request.lease_contract_id is not null
  )
  select contract.lease_contract_id, min(unit.property_id::text)::uuid, min(asset.asset_name),
         max(tenant.tenant_name), contract.contract_status, contract.contract_start_date, contract.contract_end_date
    from linked_contracts linked
    join public.lease_contract contract using (lease_contract_id)
    join public.lease_contract_unit contract_unit using (lease_contract_id)
    join public.unit_master unit using (unit_id)
    join public.asset_master asset on asset.asset_id = unit.property_id
    left join public.tenant_master tenant using (tenant_id)
   where contract.contract_status in ('draft', 'scheduled', 'active')
   group by contract.lease_contract_id, contract.contract_status, contract.contract_start_date, contract.contract_end_date
  having count(distinct unit.property_id) = 1
   order by contract.contract_start_date desc nulls last, contract.lease_contract_id;
end;
$$;

create or replace function public.confirm_approval_cancellation_with_contracts(
  p_change_request_id uuid, p_expected_row_version integer, p_mode text, p_note text,
  p_lease_contract_ids uuid[]
) returns public.change_request
language plpgsql security definer set search_path = public as $$
declare
  v_request public.change_request;
  v_requested_count integer;
  v_eligible_count integer;
  v_updated_count integer;
  v_property_count integer;
  v_source_record_id uuid;
  v_target_record_id uuid;
  v_previous_contract_statuses jsonb;
begin
  if not public.current_account_is_active() then raise exception 'An active account is required'; end if;
  select * into v_request from public.change_request
   where change_request_id = p_change_request_id and request_type = 'approval_cancel' for update;
  if not found then raise exception 'Approval cancellation request was not found'; end if;
  if v_request.row_version <> p_expected_row_version or v_request.status <> 'resolved' then
    raise exception 'Request is not resolved at the expected version';
  end if;
  if v_request.source_change_pending then raise exception 'Review the latest AppSuite source first'; end if;
  if coalesce(cardinality(p_lease_contract_ids), 0) = 0 then raise exception 'Select at least one contract'; end if;
  select count(distinct selected.lease_contract_id) into v_requested_count
    from unnest(p_lease_contract_ids) selected(lease_contract_id);
  if v_requested_count <> cardinality(p_lease_contract_ids) then raise exception 'Duplicate contracts were selected'; end if;
  v_source_record_id := v_request.source_appsuite_record_id;
  v_target_record_id := v_request.target_appsuite_record_id;
  if v_target_record_id is null then raise exception 'Save the target approval before confirming'; end if;

  select count(distinct contract.lease_contract_id), count(distinct unit.property_id)
    into v_eligible_count, v_property_count
    from unnest(p_lease_contract_ids) selected(lease_contract_id)
    join public.lease_contract contract using (lease_contract_id)
    join public.lease_contract_unit contract_unit using (lease_contract_id)
    join public.unit_master unit using (unit_id)
   where contract.contract_status in ('draft', 'scheduled', 'active')
     and (
       exists (select 1 from public.workflow_contract_link link
                where link.appsuite_record_id = v_target_record_id
                  and link.lease_contract_id = contract.lease_contract_id)
       or exists (select 1 from public.change_request applied_request
                   where applied_request.source_appsuite_record_id = v_target_record_id
                     and applied_request.status = 'applied'
                     and applied_request.lease_contract_id = contract.lease_contract_id)
     );
  if v_eligible_count <> v_requested_count then raise exception 'A selected contract is no longer eligible or is not linked to the target approval'; end if;
  if v_property_count <> 1 then raise exception 'Select contracts from one property only'; end if;
  select jsonb_object_agg(contract.lease_contract_id::text, contract.contract_status)
    into v_previous_contract_statuses
    from public.lease_contract contract where contract.lease_contract_id = any(p_lease_contract_ids);

  update public.lease_contract contract
     set contract_status = 'cancelled', row_version = contract.row_version + 1, updated_at = now()
   where contract.lease_contract_id = any(p_lease_contract_ids)
     and contract.contract_status in ('draft', 'scheduled', 'active');
  get diagnostics v_updated_count = row_count;
  if v_updated_count <> v_requested_count then raise exception 'Selected contracts changed; reload and try again'; end if;

  insert into public.workflow_contract_link(
    appsuite_record_id, lease_contract_id, link_role, link_source, confirmed_at, confirmed_by
  )
  select v_source_record_id, selected.lease_contract_id, 'related', 'manual', now(), auth.uid()
    from unnest(p_lease_contract_ids) selected(lease_contract_id)
  on conflict (appsuite_record_id, lease_contract_id) do nothing;

  insert into public.change_request_action_log(change_request_id, action_type, details, performed_by)
  values (p_change_request_id, 'contracts_cancelled',
    jsonb_build_object('lease_contract_ids', to_jsonb(p_lease_contract_ids),
      'previous_contract_statuses', v_previous_contract_statuses, 'next_contract_status', 'cancelled'), auth.uid());

  select * into v_request from public.confirm_approval_cancellation(
    p_change_request_id, p_expected_row_version, p_mode, p_note
  );
  return v_request;
end;
$$;

revoke all on function public.list_approval_cancellation_contract_candidates(uuid, uuid) from public, anon;
grant execute on function public.list_approval_cancellation_contract_candidates(uuid, uuid) to authenticated;

create or replace function public.save_approval_cancellation_with_contracts(
  p_change_request_id uuid, p_expected_row_version integer, p_target_appsuite_record_id uuid,
  p_mode text, p_note text, p_lease_contract_ids uuid[]
) returns public.change_request
language plpgsql security definer set search_path = public as $$
declare
  v_request public.change_request;
  v_saved_request public.change_request;
  v_requested_count integer;
  v_candidate_count integer;
  v_property_count integer;
begin
  v_request := public.save_approval_cancellation_draft(
    p_change_request_id, p_expected_row_version, p_target_appsuite_record_id, p_mode, p_note
  );
  if coalesce(cardinality(p_lease_contract_ids), 0) = 0 then raise exception 'Select at least one contract'; end if;
  select count(distinct selected.lease_contract_id) into v_requested_count
    from unnest(p_lease_contract_ids) selected(lease_contract_id);
  if v_requested_count <> cardinality(p_lease_contract_ids) then raise exception 'Duplicate contracts were selected'; end if;
  select count(distinct candidate.lease_contract_id), count(distinct candidate.property_id)
    into v_candidate_count, v_property_count
    from public.list_approval_cancellation_contract_candidates(p_change_request_id, p_target_appsuite_record_id) candidate
   where candidate.lease_contract_id = any(p_lease_contract_ids);
  if v_candidate_count <> v_requested_count then raise exception 'A selected contract is not an eligible candidate'; end if;
  if v_property_count <> 1 then raise exception 'Select contracts from one property only'; end if;
  update public.change_request
     set proposed_payload = proposed_payload || jsonb_build_object('lease_contract_ids', to_jsonb(p_lease_contract_ids))
   where change_request_id = p_change_request_id and row_version = v_request.row_version
  returning * into v_saved_request;
  if not found then raise exception 'Request changed while saving contract selection'; end if;
  insert into public.change_request_action_log(change_request_id, action_type, details, performed_by)
  values (p_change_request_id, 'draft_saved', jsonb_build_object('lease_contract_ids', to_jsonb(p_lease_contract_ids)), auth.uid());
  return v_saved_request;
end;
$$;

revoke all on function public.save_approval_cancellation_with_contracts(uuid, integer, uuid, text, text, uuid[]) from public, anon;
grant execute on function public.save_approval_cancellation_with_contracts(uuid, integer, uuid, text, text, uuid[]) to authenticated;
revoke all on function public.confirm_approval_cancellation_with_contracts(uuid, integer, text, text, uuid[]) from public, anon;
grant execute on function public.confirm_approval_cancellation_with_contracts(uuid, integer, text, text, uuid[]) to authenticated;

update public.appsuite_request_code_classification
   set action_type = 'contract_cancel', updated_at = now()
 where appsuite_code = 'CAN';
