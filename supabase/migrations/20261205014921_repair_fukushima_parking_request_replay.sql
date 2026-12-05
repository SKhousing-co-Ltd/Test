create or replace function public.enqueue_support_request_v2_from_appsuite()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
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
  v_effective_assignee uuid;
begin
  if not new.is_present or new.is_cancelled or coalesce(trim(new.ringi_number), '') = ''
     or coalesce(new.president_approval_status, public.appsuite_text_value(new.raw_payload, '社長決裁')) <> '社長決裁済' then
    return new;
  end if;

  v_code := substring(upper(trim(new.ringi_number)) from '^SKH?-([A-Z0-9]{2,3})-');
  if v_code is null then return new; end if;

  v_rule := null;
  select * into v_rule from public.appsuite_request_code_classification where appsuite_code = v_code;
  if found and (not v_rule.is_enabled or v_rule.action_type = 'excluded') then return new; end if;

  v_request_type := case when v_code = 'CAN' then 'approval_cancel'
    when found and v_rule.action_type in ('contract_create', 'contract_update', 'contract_terminate') then v_rule.action_type else 'other' end;

  -- Applied contract-create requests are durable evidence that this Ringi was
  -- already processed, even when an older workflow did not create a link row.
  if v_request_type = 'contract_create' and exists (
    select 1 from public.change_request request
     where request.source_type = 'desknets'
       and request.source_record_key = v_key
       and request.request_type = 'contract_create'
       and request.status = 'applied'
       and request.lease_contract_id is not null
  ) then
    update public.appsuite_record record
       set workflow_processed_at = coalesce(record.workflow_processed_at, now()),
           workflow_processed_reason = coalesce(record.workflow_processed_reason, 'support_request_v2_existing_applied_contract')
     where record.appsuite_record_id = new.appsuite_record_id;
    return new;
  end if;

  if exists (select 1 from public.workflow_contract_link where appsuite_record_id = new.appsuite_record_id)
     or exists (select 1 from public.workflow_historical_contract_link where appsuite_record_id = new.appsuite_record_id) then
    return new;
  end if;

  v_category := case when not found then 'unclassified' else case v_rule.action_type
    when 'contract_create' then 'new_contract' when 'contract_update' then 'change'
    when 'contract_terminate' then 'termination' when 'other' then 'other' else 'unclassified' end end;
  select am.asset_id into v_property_id from public.asset_master am
   where lower(trim(am.asset_name)) = lower(trim(public.appsuite_contract_property(new.raw_payload))) limit 1;
  if v_property_id is not null then
    select assigned_to into v_assigned_to from public.appsuite_request_assignment_rule
     where appsuite_code = v_code and property_id = v_property_id;
  end if;

  v_title := case v_category when 'new_contract' then '新規契約' when 'change' then '契約変更'
    when 'termination' then '解約' when 'other' then 'その他' else '未分類' end
    || ': ' || coalesce(new.property_name, '物件未設定') || ' / ' || coalesce(new.tenant_name, '契約者未設定');
  v_summary := case v_category
    when 'new_contract' then '社長決裁済です。契約条件と区画を確認し、新しい契約レコードを作成してください。'
    when 'change' then '社長決裁済です。原契約と変更内容を確認し、反映項目を入力してください。'
    when 'termination' then '社長決裁済です。対象契約・区画と解約日を確認してください。'
    when 'other' then '社長決裁済です。申請内容を確認し、必要な手動処理を行ってください。'
    else '申請コードが未分類です。管理者またはマネージャーに分類と担当者割当を依頼してください。' end;

  select * into v_existing from public.change_request
   where source_type = 'desknets' and source_record_key = v_key
     and status not in ('applied', 'excluded')
   order by created_at limit 1 for update;
  if found then
    if v_existing.source_payload is not distinct from new.raw_payload
       and v_existing.request_type = v_request_type and v_existing.appsuite_code = v_code
       and v_existing.classification_category = v_category and v_existing.title = v_title
       and v_existing.summary = v_summary then
      return new;
    end if;
    if v_existing.source_payload is distinct from new.raw_payload then
      insert into public.change_request_source_revision(change_request_id, previous_payload, next_payload, source_updated_at)
      values (v_existing.change_request_id, v_existing.source_payload, new.raw_payload, new.source_updated_at);
      update public.change_request set source_payload = new.raw_payload, source_change_pending = true,
        source_appsuite_record_id = new.appsuite_record_id, request_type = v_request_type,
        appsuite_code = v_code, classification_category = v_category, title = v_title, summary = v_summary
       where change_request_id = v_existing.change_request_id;
      insert into public.change_request_action_log(change_request_id, action_type, details)
      values (v_existing.change_request_id, 'source_updated', jsonb_build_object('appsuite_code', v_code));
    else
      update public.change_request set request_type = v_request_type, appsuite_code = v_code,
        classification_category = v_category, title = v_title, summary = v_summary
       where change_request_id = v_existing.change_request_id;
    end if;
    v_request_id := v_existing.change_request_id;
    v_effective_assignee := v_existing.assigned_to;
  else
    insert into public.change_request(source_type, source_record_key, request_type, status, title, summary,
      source_payload, proposed_payload, source_appsuite_record_id, appsuite_code, classification_category, assigned_to)
    values ('desknets', v_key, v_request_type, 'open', v_title, v_summary, new.raw_payload, '{}'::jsonb,
      new.appsuite_record_id, v_code, v_category, v_assigned_to)
    returning change_request_id into v_request_id;
    v_effective_assignee := v_assigned_to;
  end if;

  if not exists (select 1 from public.change_request_item where change_request_id = v_request_id) then
    insert into public.change_request_item(change_request_id, entity_type, validation_status, validation_message)
    values (v_request_id, 'other', case when v_category = 'unclassified' or v_effective_assignee is null then 'warning' else 'pending' end,
      case when v_category = 'unclassified' then '申請コードを管理者またはマネージャーが分類してください。'
        when v_effective_assignee is null then '物件と申請コードの担当者割当がありません。'
        else '申請内容を確認してください。' end);
  else
    update public.change_request_item set
      validation_status = case when v_category = 'unclassified' or v_effective_assignee is null then 'warning' else 'pending' end,
      validation_message = case when v_category = 'unclassified' then '申請コードを管理者またはマネージャーが分類してください。'
        when v_effective_assignee is null then '物件と申請コードの担当者割当がありません。'
        else '申請内容を確認してください。' end
     where change_request_id = v_request_id and entity_type = 'other'
       and entity_id is null and field_name is null and validation_status = 'warning';
  end if;
  return new;
end;
$$;

create or replace function public.prevent_duplicate_appsuite_contract_create()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status = 'applied' and old.status <> 'applied'
     and new.source_type = 'desknets' and new.request_type = 'contract_create'
     and exists (
       select 1 from public.change_request previous
        where previous.change_request_id <> new.change_request_id
          and previous.source_type = 'desknets'
          and previous.source_record_key = new.source_record_key
          and previous.request_type = 'contract_create'
          and previous.status = 'applied'
          and previous.lease_contract_id is not null
     )
     and not exists (
       select 1 from public.workflow_contract_link link
        where link.appsuite_record_id = new.source_appsuite_record_id
     ) then
    raise exception '同じ稟議から契約が既に作成されています。既存契約との照合処理を使用してください';
  end if;
  return new;
end;
$$;

drop trigger if exists prevent_duplicate_appsuite_contract_create on public.change_request;
create trigger prevent_duplicate_appsuite_contract_create
  before update of status on public.change_request
  for each row execute function public.prevent_duplicate_appsuite_contract_create();

do $$
declare
  v_record public.appsuite_record%rowtype;
  v_applied_request public.change_request%rowtype;
  v_reviewed_request public.change_request%rowtype;
  v_contract public.lease_contract%rowtype;
  v_contract_unit public.lease_contract_unit%rowtype;
  v_property_id uuid;
  v_unit_id uuid;
  v_start date;
  v_end date;
  v_fee numeric;
  v_deposit numeric;
  v_scope text;
  v_count integer;
  v_existing_link_count integer;
begin
  select * into v_record from public.appsuite_record where app_id = '84' and data_id = '6' for update;
  if not found then
    raise notice '福島P-11のデータ修正をスキップします（appsuite_record 84:6 がありません）';
    return;
  end if;
  if v_record.ringi_number <> 'SK-ZOC-250303' then
    raise notice '福島P-11のデータ修正をスキップします（appsuite_record 84:6 が対象稟議ではありません）';
    return;
  end if;

  select count(*) into v_count from public.change_request request
   where request.source_type = 'desknets' and request.source_record_key = '84:6'
     and request.request_type = 'contract_create' and request.status = 'applied'
     and request.lease_contract_id is not null;
  if v_count <> 1 then raise exception '対象稟議の処理済み契約が一意ではありません'; end if;
  select * into v_applied_request from public.change_request request
   where request.source_type = 'desknets' and request.source_record_key = '84:6'
     and request.request_type = 'contract_create' and request.status = 'applied'
     and request.lease_contract_id is not null for update;

  select count(*) into v_count from public.change_request request
   where request.source_type = 'desknets' and request.source_record_key = '84:6'
     and request.request_type = 'contract_create' and request.status = 'resolved'
     and request.lease_contract_id is null
     and request.proposed_payload #>> '{contract,contract_type}' = 'parking';
  if v_count <> 1 then raise exception '対象稟議の修正済み駐車場依頼を一意に特定できません'; end if;
  select * into v_reviewed_request from public.change_request request
   where request.source_type = 'desknets' and request.source_record_key = '84:6'
     and request.request_type = 'contract_create' and request.status = 'resolved'
     and request.lease_contract_id is null
     and request.proposed_payload #>> '{contract,contract_type}' = 'parking' for update;

  v_property_id := nullif(v_reviewed_request.proposed_payload #>> '{contract,property_id}', '')::uuid;
  v_unit_id := nullif(v_reviewed_request.proposed_payload #>> '{units,0,unit_id}', '')::uuid;
  v_start := nullif(v_reviewed_request.proposed_payload #>> '{contract,contract_start_date}', '')::date;
  v_end := nullif(v_reviewed_request.proposed_payload #>> '{contract,contract_end_date}', '')::date;
  v_fee := nullif(v_reviewed_request.proposed_payload #>> '{units,0,monthly_rent_amount}', '')::numeric;
  v_deposit := nullif(v_reviewed_request.proposed_payload #>> '{units,0,deposit_amount}', '')::numeric;
  if v_property_id is null or v_unit_id is null or v_start is null or v_end is null or v_fee is null
     or jsonb_array_length(v_reviewed_request.proposed_payload -> 'units') <> 1 then
    raise exception '対象稟議の駐車場契約条件が未完成です';
  end if;

  select * into v_contract from public.lease_contract contract
   where contract.lease_contract_id = v_applied_request.lease_contract_id for update;
  if not found or v_contract.tenant_id is distinct from nullif(v_reviewed_request.proposed_payload #>> '{contract,tenant_id}', '')::uuid then
    raise exception '対象契約のテナントが修正済み依頼と一致しません';
  end if;
  select count(*) into v_count from public.lease_contract_unit contract_unit
   join public.unit_master unit on unit.unit_id = contract_unit.unit_id
   where contract_unit.lease_contract_id = v_contract.lease_contract_id
     and contract_unit.unit_id = v_unit_id and unit.unit_code = 'P-11'
     and unit.property_id = v_property_id and unit.unit_type = 'parking';
  if v_count <> 1 then raise exception '既存契約の駐車区画P-11を一意に特定できません'; end if;
  select * into v_contract_unit from public.lease_contract_unit contract_unit
   where contract_unit.lease_contract_id = v_contract.lease_contract_id and contract_unit.unit_id = v_unit_id for update;
  if v_contract_unit.monthly_rent_amount is distinct from v_fee
     or v_contract_unit.deposit_amount is distinct from v_deposit then
    raise exception '既存契約の賃料または敷金が修正済み依頼と一致しません';
  end if;

  v_scope := case when v_record.raw_payload #>> '{テナント種別,val}' ~ '外部' then 'external'
                  when v_record.raw_payload #>> '{テナント種別,val}' ~ '内部' then 'internal' end;
  if v_scope is distinct from 'external' then
    raise exception '稟議のテナント種別が外部駐車場契約と一致しません';
  end if;
  select count(*) into v_existing_link_count from public.workflow_contract_link link
   where link.appsuite_record_id = v_record.appsuite_record_id
     and link.lease_contract_id <> v_contract.lease_contract_id;
  if v_existing_link_count > 0 then raise exception '稟議に別契約へのリンクが存在します'; end if;

  update public.lease_contract set contract_type = 'parking', contract_start_date = v_start,
    contract_end_date = v_end, updated_at = now()
   where lease_contract_id = v_contract.lease_contract_id;
  update public.lease_contract_unit set lease_start_date = v_start, lease_end_date = v_end, updated_at = now()
   where lease_contract_unit_id = v_contract_unit.lease_contract_unit_id;

  insert into public.parking_contract_detail(lease_contract_id, property_id, parking_scope, main_lease_contract_id)
  values (v_contract.lease_contract_id, v_property_id, v_scope, null)
  on conflict (lease_contract_id) do update set property_id = excluded.property_id,
    parking_scope = excluded.parking_scope, main_lease_contract_id = null, updated_at = now();

  -- This repair is an audited data correction; the normal write trigger requires an
  -- authenticated admin user, which a migration session intentionally does not have.
  alter table public.parking_fee_history
    disable trigger close_parking_fee_change_request_after_write;

  insert into public.parking_fee_history(parking_lease_contract_unit_id, parking_scope,
    main_lease_contract_unit_id, monthly_parking_fee, effective_from, effective_to, created_by)
  values (v_contract_unit.lease_contract_unit_id, v_scope, null, v_fee, v_start, v_end, v_applied_request.applied_by)
  on conflict (parking_lease_contract_unit_id, effective_from) do update set
    parking_scope = excluded.parking_scope, main_lease_contract_unit_id = null,
    monthly_parking_fee = excluded.monthly_parking_fee, effective_to = excluded.effective_to, updated_at = now();

  alter table public.parking_fee_history
    enable trigger close_parking_fee_change_request_after_write;

  update public.workflow_contract_link
     set link_role = 'primary', effective_date = v_start,
         confirmed_at = coalesce(confirmed_at, v_applied_request.applied_at),
         confirmed_by = coalesce(confirmed_by, v_applied_request.applied_by), link_source = 'import'
   where appsuite_record_id = v_record.appsuite_record_id
     and lease_contract_id = v_contract.lease_contract_id
     and lease_contract_unit_id is null;
  if not found then
    insert into public.workflow_contract_link(appsuite_record_id, lease_contract_id, link_role,
      effective_date, confirmed_at, confirmed_by, link_source)
    select v_record.appsuite_record_id, v_contract.lease_contract_id, 'primary', v_start,
      v_applied_request.applied_at, v_applied_request.applied_by, 'import'
    where not exists (
      select 1 from public.workflow_contract_link link
       where link.appsuite_record_id = v_record.appsuite_record_id
         and link.lease_contract_id = v_contract.lease_contract_id
         and link.lease_contract_unit_id is null
    );
  end if;

  update public.appsuite_record set workflow_processed_at = coalesce(workflow_processed_at, now()),
    workflow_processed_reason = coalesce(workflow_processed_reason, 'support_request_v2_existing_applied_contract')
   where appsuite_record_id = v_record.appsuite_record_id;
end;
$$;
