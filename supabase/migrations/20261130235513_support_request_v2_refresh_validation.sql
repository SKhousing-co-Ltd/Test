-- Refresh only the untouched system placeholder after classification or assignment.
create or replace function public.assign_support_request(p_change_request_id uuid, p_assigned_to uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_request public.change_request;
begin
  if public.current_account_role() not in ('admin', 'manager') then raise exception '管理者またはマネージャー権限が必要です'; end if;
  select * into v_request from public.change_request where change_request_id = p_change_request_id for update;
  if not found or v_request.source_type <> 'desknets' or v_request.appsuite_code is null then raise exception 'AppSuite対応依頼が見つかりません'; end if;
  if v_request.status not in ('open', 'in_review', 'on_hold') then raise exception '未完了の依頼だけ担当者を変更できます'; end if;
  if p_assigned_to is not null and not exists (
    select 1 from public.user_profiles up join public.employee_master em on em.employee_id = up.employee_id
     where up.user_id = p_assigned_to and up.role = 'staff' and up.account_status = 'active' and em.employment_status = 'active'
  ) then raise exception '有効な担当者アカウントを選択してください'; end if;
  update public.change_request set assigned_to = p_assigned_to where change_request_id = p_change_request_id;
  update public.change_request_item set
    validation_status = case when v_request.classification_category = 'unclassified' or p_assigned_to is null then 'warning' else 'pending' end,
    validation_message = case when v_request.classification_category = 'unclassified' then '申請コードを管理者またはマネージャーが分類してください。'
      when p_assigned_to is null then '物件と申請コードの担当者を割り当ててください。'
      else '申請内容を確認してください。' end
   where change_request_id = p_change_request_id and entity_type = 'other' and entity_id is null
     and field_name is null and validation_status = 'warning';
end;
$$;

create or replace function public.enqueue_support_request_v2_from_appsuite()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_code text; v_rule public.appsuite_request_code_classification; v_property_id uuid; v_assigned_to uuid;
  v_request_type varchar(50); v_category varchar(24); v_request_id uuid; v_title text; v_summary text;
  v_key text := concat(new.app_id, ':', new.data_id); v_existing public.change_request; v_effective_assignee uuid;
begin
  if not new.is_present or new.is_cancelled or coalesce(trim(new.ringi_number), '') = ''
     or coalesce(new.president_approval_status, public.appsuite_text_value(new.raw_payload, '社長決裁')) <> '社長決裁済' then return new; end if;
  v_code := substring(upper(trim(new.ringi_number)) from '^SKH?-([A-Z0-9]{2,3})-');
  if v_code is null then return new; end if;
  if exists (select 1 from public.workflow_contract_link where appsuite_record_id = new.appsuite_record_id)
     or exists (select 1 from public.workflow_historical_contract_link where appsuite_record_id = new.appsuite_record_id) then return new; end if;
  select * into v_rule from public.appsuite_request_code_classification where appsuite_code = v_code;
  if found and (not v_rule.is_enabled or v_rule.action_type = 'excluded') then return new; end if;
  v_category := case when not found then 'unclassified' else case v_rule.action_type
    when 'contract_create' then 'new_contract' when 'contract_update' then 'change'
    when 'contract_terminate' then 'termination' when 'other' then 'other' else 'unclassified' end end;
  v_request_type := case when v_code = 'CAN' then 'approval_cancel'
    when found and v_rule.action_type in ('contract_create', 'contract_update', 'contract_terminate') then v_rule.action_type else 'other' end;
  select am.asset_id into v_property_id from public.asset_master am where lower(trim(am.asset_name)) = lower(trim(public.appsuite_contract_property(new.raw_payload))) limit 1;
  if v_property_id is not null then select assigned_to into v_assigned_to from public.appsuite_request_assignment_rule where appsuite_code = v_code and property_id = v_property_id; end if;
  v_title := case v_category when 'new_contract' then '新規契約' when 'change' then '契約変更' when 'termination' then '解約' when 'other' then 'その他' else '未分類' end
    || ': ' || coalesce(new.property_name, '物件未設定') || ' / ' || coalesce(new.tenant_name, '契約者未設定');
  v_summary := case v_category when 'new_contract' then '社長決裁済です。契約条件と区画を確認し、新しい契約レコードを作成してください。'
    when 'change' then '社長決裁済です。原契約と変更内容を確認し、反映項目を入力してください。'
    when 'termination' then '社長決裁済です。対象契約・区画と解約日を確認してください。'
    when 'other' then '社長決裁済です。申請内容を確認し、必要な手動処理を行ってください。'
    else '申請コードが未分類です。管理者またはマネージャーに分類と担当者割当を依頼してください。' end;
  select * into v_existing from public.change_request where source_type = 'desknets' and source_record_key = v_key and status not in ('applied', 'excluded') order by created_at limit 1 for update;
  if found then
    if v_existing.source_payload is not distinct from new.raw_payload and v_existing.request_type = v_request_type and v_existing.appsuite_code = v_code
       and v_existing.classification_category = v_category and v_existing.title = v_title and v_existing.summary = v_summary then return new; end if;
    if v_existing.source_payload is distinct from new.raw_payload then
      insert into public.change_request_source_revision(change_request_id, previous_payload, next_payload, source_updated_at) values(v_existing.change_request_id, v_existing.source_payload, new.raw_payload, new.source_updated_at);
      update public.change_request set source_payload = new.raw_payload, source_change_pending = true, source_appsuite_record_id = new.appsuite_record_id,
        request_type = v_request_type, appsuite_code = v_code, classification_category = v_category, title = v_title, summary = v_summary where change_request_id = v_existing.change_request_id;
      insert into public.change_request_action_log(change_request_id, action_type, details) values(v_existing.change_request_id, 'source_updated', jsonb_build_object('appsuite_code', v_code));
    else
      update public.change_request set request_type = v_request_type, appsuite_code = v_code, classification_category = v_category, title = v_title, summary = v_summary where change_request_id = v_existing.change_request_id;
    end if;
    v_request_id := v_existing.change_request_id;
    v_effective_assignee := v_existing.assigned_to;
  else
    insert into public.change_request(source_type, source_record_key, request_type, status, title, summary, source_payload, proposed_payload, source_appsuite_record_id, appsuite_code, classification_category, assigned_to)
    values('desknets', v_key, v_request_type, 'open', v_title, v_summary, new.raw_payload, '{}'::jsonb, new.appsuite_record_id, v_code, v_category, v_assigned_to) returning change_request_id into v_request_id;
    v_effective_assignee := v_assigned_to;
  end if;
  if not exists(select 1 from public.change_request_item where change_request_id = v_request_id) then
    insert into public.change_request_item(change_request_id, entity_type, validation_status, validation_message)
    values(v_request_id, 'other', case when v_category = 'unclassified' or v_assigned_to is null then 'warning' else 'pending' end,
      case when v_category = 'unclassified' then '申請コードを管理者またはマネージャーが分類してください。' when v_assigned_to is null then '物件と申請コードの担当者割当がありません。' else '申請内容を確認してください。' end);
  else
    update public.change_request_item set
      validation_status = case when v_category = 'unclassified' or v_effective_assignee is null then 'warning' else 'pending' end,
      validation_message = case when v_category = 'unclassified' then '申請コードを管理者またはマネージャーが分類してください。'
        when v_effective_assignee is null then '物件と申請コードの担当者割当がありません。' else '申請内容を確認してください。' end
     where change_request_id = v_request_id and entity_type = 'other' and entity_id is null and field_name is null and validation_status = 'warning';
  end if;
  return new;
end;
$$;
revoke all on function public.enqueue_support_request_v2_from_appsuite() from public, anon, authenticated;
grant execute on function public.assign_support_request(uuid, uuid) to authenticated;
