-- SQL NULL must fail the approval check instead of falling through PL/pgSQL IF.
create or replace function public.enqueue_contract_change_request_from_appsuite()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_config public.appsuite_application;
  v_request_id uuid;
  v_target_ringi text;
  v_target_id uuid;
  v_target_count integer := 0;
  v_title text;
  v_summary text;
  v_validation_status varchar(20) := 'pending';
  v_validation_message text;
begin
  if coalesce(new.ringi_number, '') ~* '^SKH?-([A-Z0-9]{2,3})-' then return new; end if;
  if coalesce(trim(new.ringi_number), '') = '' then return new; end if;
  select * into v_config from public.appsuite_application where app_id = new.app_id;
  if not found or v_config.business_domain not in ('lease_contract', 'workflow_control') or not new.is_present or new.is_cancelled then return new; end if;
  if coalesce(new.president_approval_status, public.appsuite_text_value(new.raw_payload, '社長決裁')) is distinct from '社長決裁済'
     or coalesce(new.source_updated_at, new.source_created_at, new.created_at) < v_config.workflow_start_at then return new; end if;
  if tg_op = 'UPDATE' and old.revision is not distinct from new.revision and old.raw_payload is not distinct from new.raw_payload
     and old.approval_status is not distinct from new.approval_status and old.is_present is not distinct from new.is_present then return new; end if;
  if v_config.processing_type = 'approval_cancel' then
    v_target_ringi := public.appsuite_json_text(new.raw_payload, '取下稟議番号');
    select count(*), min(appsuite_record_id::text)::uuid into v_target_count, v_target_id from public.appsuite_record
     where appsuite_record_id <> new.appsuite_record_id and is_present
       and public.normalize_appsuite_ringi_number(ringi_number) = public.normalize_appsuite_ringi_number(v_target_ringi)
       and lower(coalesce(approval_status, '')) in ('approved', 'completed', '承認済み', '完了', '承認', '決裁済み', '社長決裁済');
    if v_target_count <> 1 then v_target_id := null; end if;
    v_title := concat('決裁済み稟議取消: ', coalesce(v_target_ringi, '対象稟議番号未設定'));
    v_summary := case when v_target_count = 1 then '対象稟議を確認し、取消方法を選択してください。' else concat('対象稟議の一致件数は', v_target_count, '件です。対象を確認してください。') end;
    v_validation_status := case when v_target_count = 1 then 'valid' else 'error' end;
    v_validation_message := v_summary;
  elsif v_config.processing_type = 'contract_create' then
    v_title := concat('AppSuite新規契約: ', coalesce(new.property_name, '物件未設定'), ' / ', coalesce(new.tenant_name, '契約者未設定'));
    v_summary := '決裁済み申請です。契約内容とリーシング区画を確認してください。'; v_validation_message := 'テナント、契約内容、リーシング区画を登録してください。';
  elsif v_config.processing_type = 'contract_terminate' then
    v_title := concat('AppSuite契約解約: ', coalesce(new.property_name, '物件未設定'), ' / ', coalesce(new.tenant_name, '契約者未設定'));
    v_summary := '決裁済み解約申請です。対象契約と終了内容を確認してください。'; v_validation_message := '対象契約と終了日、必要な処理を登録してください。';
  else
    v_title := concat('AppSuite契約変更: ', coalesce(new.property_name, '物件未設定'), ' / ', coalesce(new.tenant_name, '契約者未設定'));
    v_summary := '決裁済み申請です。申請原文と現在の契約を照合し、変更内容を手入力してください。'; v_validation_message := '対象契約と反映する変更、または対象項目なしの理由を登録してください。';
  end if;
  insert into public.change_request(source_type, source_record_key, request_type, status, title, summary, source_payload, proposed_payload, source_appsuite_record_id, target_appsuite_record_id)
  values ('desknets', concat(new.app_id, ':', new.data_id), v_config.processing_type, 'open', v_title, v_summary,
    new.raw_payload, case when v_config.processing_type = 'approval_cancel' then jsonb_build_object('target_ringi_number', v_target_ringi, 'target_match_count', v_target_count) else '{}'::jsonb end,
    new.appsuite_record_id, v_target_id)
  on conflict (source_type, source_record_key, request_type) where source_record_key is not null and status not in ('applied', 'excluded')
  do update set source_payload = excluded.source_payload, source_appsuite_record_id = excluded.source_appsuite_record_id,
    target_appsuite_record_id = coalesce(public.change_request.target_appsuite_record_id, excluded.target_appsuite_record_id),
    summary = case when public.change_request.status in ('applied', 'excluded') then public.change_request.summary else excluded.summary end
  returning change_request_id into v_request_id;
  if not exists (select 1 from public.change_request_item where change_request_id = v_request_id) then
    insert into public.change_request_item(change_request_id, entity_type, validation_status, validation_message) values (v_request_id, 'other', v_validation_status, v_validation_message);
  end if;
  return new;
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
begin
  if not new.is_present or new.is_cancelled or coalesce(trim(new.ringi_number), '') = ''
     or coalesce(new.president_approval_status, public.appsuite_text_value(new.raw_payload, '社長決裁')) is distinct from '社長決裁済' then return new; end if;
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
  select am.asset_id into v_property_id from public.asset_master am
   where lower(trim(am.asset_name)) = lower(trim(public.appsuite_contract_property(new.raw_payload))) limit 1;
  if v_property_id is not null then
    select assigned_to into v_assigned_to from public.appsuite_request_assignment_rule where appsuite_code = v_code and property_id = v_property_id;
  end if;
  v_title := case v_category when 'new_contract' then '新規契約' when 'change' then '契約変更' when 'termination' then '解約' when 'other' then 'その他' else '未分類' end
    || ': ' || coalesce(new.property_name, '物件未設定') || ' / ' || coalesce(new.tenant_name, '契約者未設定');
  v_summary := case v_category when 'new_contract' then '社長決裁済です。契約条件と区画を確認し、新しい契約レコードを作成してください。'
    when 'change' then '社長決裁済です。原契約と変更内容を確認し、反映項目を入力してください。'
    when 'termination' then '社長決裁済です。対象契約・区画と解約日を確認してください。'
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
        source_appsuite_record_id = new.appsuite_record_id, request_type = v_request_type, appsuite_code = v_code,
        classification_category = v_category, title = v_title, summary = v_summary where change_request_id = v_existing.change_request_id;
      insert into public.change_request_action_log(change_request_id, action_type, details)
      values(v_existing.change_request_id, 'source_updated', jsonb_build_object('appsuite_code', v_code));
    else
      update public.change_request set request_type = v_request_type, appsuite_code = v_code,
        classification_category = v_category, title = v_title, summary = v_summary
       where change_request_id = v_existing.change_request_id;
    end if;
    v_request_id := v_existing.change_request_id;
  else
    insert into public.change_request(source_type, source_record_key, request_type, status, title, summary, source_payload,
      proposed_payload, source_appsuite_record_id, appsuite_code, classification_category, assigned_to)
    values('desknets', v_key, v_request_type, 'open', v_title, v_summary, new.raw_payload, '{}'::jsonb,
      new.appsuite_record_id, v_code, v_category, v_assigned_to) returning change_request_id into v_request_id;
  end if;
  if not exists(select 1 from public.change_request_item where change_request_id = v_request_id) then
    insert into public.change_request_item(change_request_id, entity_type, validation_status, validation_message)
    values(v_request_id, 'other', case when v_category = 'unclassified' or v_assigned_to is null then 'warning' else 'pending' end,
      case when v_category = 'unclassified' then '申請コードを管理者またはマネージャーが分類してください。'
        when v_assigned_to is null then '物件と申請コードの担当者割当がありません。' else '申請内容を確認してください.' end);
  end if;
  return new;
end;
$$;
