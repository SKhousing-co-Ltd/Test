-- Keep denied AppSuite approvals out of the active support request queue.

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
  if lower(trim(coalesce(new.approval_status, ''))) in ('否認', '否決', '却下', 'denied', 'rejected') then
    insert into public.change_request_action_log(change_request_id, action_type, previous_status, next_status, details)
    select request.change_request_id, 'excluded', request.status, 'excluded',
      jsonb_build_object('reason', 'appsuite_approval_denied', 'approval_status', new.approval_status,
        'appsuite_record_id', new.appsuite_record_id)
      from public.change_request request
     where request.source_type = 'desknets'
       and request.source_appsuite_record_id = new.appsuite_record_id
       and request.status in ('draft', 'open', 'in_review', 'on_hold');

    update public.change_request request
       set status = 'excluded'
     where request.source_type = 'desknets'
       and request.source_appsuite_record_id = new.appsuite_record_id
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

-- Ensure approval-only updates invoke the denial handling above.
drop trigger if exists enqueue_support_request_v2_from_appsuite on public.appsuite_record;
create trigger enqueue_support_request_v2_from_appsuite
  after insert or update of approval_status, president_approval_status, ringi_number, raw_payload, is_present, is_cancelled,
    president_approval_fetched_at, property_name, tenant_name
  on public.appsuite_record for each row execute function public.enqueue_support_request_v2_from_appsuite();

-- Exclude denied approvals that were already left in an active request state.
insert into public.change_request_action_log(change_request_id, action_type, previous_status, next_status, details)
select request.change_request_id, 'excluded', request.status, 'excluded',
  jsonb_build_object('reason', 'appsuite_approval_denied', 'approval_status', record.approval_status,
    'appsuite_record_id', record.appsuite_record_id)
  from public.change_request request
  join public.appsuite_record record on record.appsuite_record_id = request.source_appsuite_record_id
 where request.source_type = 'desknets'
   and request.status in ('draft', 'open', 'in_review', 'on_hold')
   and lower(trim(coalesce(record.approval_status, ''))) in ('否認', '否決', '却下', 'denied', 'rejected');

update public.change_request request
   set status = 'excluded'
  from public.appsuite_record record
 where record.appsuite_record_id = request.source_appsuite_record_id
   and request.source_type = 'desknets'
   and request.status in ('draft', 'open', 'in_review', 'on_hold')
   and lower(trim(coalesce(record.approval_status, ''))) in ('否認', '否決', '却下', 'denied', 'rejected');
