-- AppSuite support request v2: classify by the approval number and assign by property.
alter table public.appsuite_record
  add column if not exists president_approval_status text,
  add column if not exists president_approval_fetched_at timestamptz;

alter table public.change_request
  add column if not exists appsuite_code varchar(3),
  add column if not exists classification_category varchar(24),
  add column if not exists source_change_pending boolean not null default false;

alter table public.change_request_action_log
  drop constraint if exists ck_change_request_action_log_type;
alter table public.change_request_action_log
  add constraint ck_change_request_action_log_type check (action_type in (
    'created', 'draft_saved', 'status_changed', 'resolved', 'applied', 'excluded', 'commented',
    'cancellation_confirmed', 'follow_up_created',
    'assignment_changed', 'classification_changed', 'source_updated', 'source_update_acknowledged'
  ));

create table public.appsuite_request_code_classification (
  appsuite_code varchar(3) primary key,
  display_name text not null,
  action_type varchar(24) not null,
  is_enabled boolean not null default true,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  constraint ck_appsuite_request_code_format check (appsuite_code ~ '^[A-Z0-9]{2,3}$'),
  constraint ck_appsuite_request_action_type check (action_type in ('contract_create', 'contract_update', 'contract_terminate', 'other', 'excluded'))
);

insert into public.appsuite_request_code_classification(appsuite_code, display_name, action_type, is_enabled) values
  ('CAN', '取下申請', 'other', true), ('KEI', 'オフィス承継', 'contract_update', true),
  ('KYO', 'オフィス共同利用', 'contract_update', true), ('NMR', 'オフィス新規契約（複数区画）', 'contract_create', true),
  ('NOB', 'オフィス駐輪場新規契約', 'contract_create', true), ('NOC', 'オフィス駐車場新規契約', 'contract_create', true),
  ('NOU', '駐車場賃上げ', 'contract_update', true), ('NRC', 'レジ駐車場新規契約', 'contract_create', true),
  ('NRR', 'レジ新規契約', 'contract_create', true), ('NSR', 'オフィス新規契約（単区画）', 'contract_create', true),
  ('ORU', 'オフィス賃上げ', 'contract_update', true), ('RCC', '契約変更', 'other', true),
  ('SGN', '看板新規契約', 'contract_create', true), ('TEN', '転貸契約', 'contract_update', true),
  ('ZOC', '駐車場増車', 'contract_create', true), ('ZOR', 'オフィス貸室増床', 'contract_create', true),
  ('BCA', 'オフィス解約', 'contract_terminate', true), ('CCA', '駐車場・駐輪場解約', 'contract_terminate', true),
  ('ICA', '設置物解約', 'contract_terminate', true), ('RCA', 'レジ解約', 'contract_terminate', true),
  ('TE', '対象外', 'excluded', true), ('BU', '対象外', 'excluded', true), ('SHU', '対象外', 'excluded', true)
on conflict (appsuite_code) do update set display_name = excluded.display_name, action_type = excluded.action_type,
  is_enabled = excluded.is_enabled, updated_at = now();

create table public.appsuite_request_assignment_rule (
  appsuite_code varchar(3) not null references public.appsuite_request_code_classification(appsuite_code) on delete cascade,
  property_id uuid not null references public.asset_master(asset_id) on delete restrict,
  assigned_to uuid not null references auth.users(id) on delete restrict,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (appsuite_code, property_id)
);

create table public.change_request_source_revision (
  change_request_source_revision_id uuid primary key default gen_random_uuid(),
  change_request_id uuid not null references public.change_request(change_request_id) on delete cascade,
  previous_payload jsonb not null,
  next_payload jsonb not null,
  source_updated_at timestamptz,
  acknowledged_at timestamptz,
  acknowledged_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint ck_change_request_source_revision_payloads check (
    jsonb_typeof(previous_payload) = 'object' and jsonb_typeof(next_payload) = 'object'
  )
);

create index on public.change_request_source_revision(change_request_id, created_at desc);
create index if not exists ix_change_request_v2_queue on public.change_request(classification_category, assigned_to, status, created_at desc);

alter table public.appsuite_request_code_classification enable row level security;
alter table public.appsuite_request_assignment_rule enable row level security;
alter table public.change_request_source_revision enable row level security;

create policy "active users read AppSuite request classifications" on public.appsuite_request_code_classification
  for select to authenticated using (public.current_account_is_active());
create policy "active users read AppSuite request assignment rules" on public.appsuite_request_assignment_rule
  for select to authenticated using (public.current_account_is_active());
create policy "active users read request source revisions" on public.change_request_source_revision
  for select to authenticated using (public.current_account_is_active());

grant select on public.appsuite_request_code_classification, public.appsuite_request_assignment_rule,
  public.change_request_source_revision to authenticated;

create or replace function public.save_appsuite_request_code_classification(
  p_appsuite_code text, p_display_name text, p_action_type text, p_is_enabled boolean default true
) returns void language plpgsql security definer set search_path = public as $$
declare v_code text := upper(trim(p_appsuite_code));
begin
  if public.current_account_role() not in ('admin', 'manager') then raise exception '管理者またはマネージャー権限が必要です'; end if;
  if v_code !~ '^[A-Z0-9]{2,3}$' then raise exception '申請コードは2〜3文字の英数字で指定してください'; end if;
  if coalesce(trim(p_display_name), '') = '' then raise exception '分類名を入力してください'; end if;
  if p_action_type not in ('contract_create', 'contract_update', 'contract_terminate', 'other', 'excluded') then raise exception '処理分類が正しくありません'; end if;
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

create or replace function public.save_appsuite_request_assignment(
  p_appsuite_code text, p_property_id uuid, p_assigned_to uuid
) returns void language plpgsql security definer set search_path = public as $$
begin
  if public.current_account_role() not in ('admin', 'manager') then raise exception '管理者またはマネージャー権限が必要です'; end if;
  if not exists (select 1 from public.appsuite_request_code_classification where appsuite_code = upper(trim(p_appsuite_code)) and action_type <> 'excluded') then raise exception '有効な申請コードを選択してください'; end if;
  if not exists (select 1 from public.asset_master where asset_id = p_property_id) then raise exception '物件が見つかりません'; end if;
  if not exists (
    select 1 from public.user_profiles up join public.employee_master em on em.employee_id = up.employee_id
     where up.user_id = p_assigned_to and up.role = 'staff' and up.account_status = 'active' and em.employment_status = 'active'
  ) then raise exception '有効な担当者アカウントを選択してください'; end if;
  insert into public.appsuite_request_assignment_rule(appsuite_code, property_id, assigned_to, updated_by, updated_at)
  values (upper(trim(p_appsuite_code)), p_property_id, p_assigned_to, auth.uid(), now())
  on conflict (appsuite_code, property_id) do update set assigned_to = excluded.assigned_to, updated_by = auth.uid(), updated_at = now();
end;
$$;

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
end;
$$;

grant execute on function public.save_appsuite_request_code_classification(text, text, text, boolean) to authenticated;
grant execute on function public.save_appsuite_request_assignment(text, uuid, uuid) to authenticated;
grant execute on function public.assign_support_request(uuid, uuid) to authenticated;
revoke all on function public.save_appsuite_request_code_classification(text, text, text, boolean) from public, anon;
revoke all on function public.save_appsuite_request_assignment(text, uuid, uuid) from public, anon;
revoke all on function public.assign_support_request(uuid, uuid) from public, anon;

-- Prevent the legacy app-id routing from producing a second request for SK/SKH cases.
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
  if coalesce(new.president_approval_status, public.appsuite_text_value(new.raw_payload, '社長決裁')) <> '社長決裁済'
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
    v_summary := case when v_target_count = 1 then '対象稟議を確認し、取消方法を選択してください。' else concat('対象稟議の一致件数は', v_target_count, '件です。対象を確認してください.') end;
    v_validation_status := case when v_target_count = 1 then 'valid' else 'error' end;
    v_validation_message := v_summary;
  elsif v_config.processing_type = 'contract_create' then
    v_title := concat('AppSuite新規契約: ', coalesce(new.property_name, '物件未設定'), ' / ', coalesce(new.tenant_name, '契約者未設定'));
    v_summary := '決裁済み申請です。契約内容とリーシング区画を確認してください。'; v_validation_message := 'テナント、契約内容、リーシング区画を登録してください.';
  elsif v_config.processing_type = 'contract_terminate' then
    v_title := concat('AppSuite契約解約: ', coalesce(new.property_name, '物件未設定'), ' / ', coalesce(new.tenant_name, '契約者未設定'));
    v_summary := '決裁済み解約申請です。対象契約と終了内容を確認してください。'; v_validation_message := '対象契約と終了日、必要な処理を登録してください.';
  else
    v_title := concat('AppSuite契約変更: ', coalesce(new.property_name, '物件未設定'), ' / ', coalesce(new.tenant_name, '契約者未設定'));
    v_summary := '決裁済み申請です。申請原文と現在の契約を照合し、変更内容を手入力してください。'; v_validation_message := '対象契約と反映する変更、または対象項目なしの理由を登録してください.';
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
     or coalesce(new.president_approval_status, public.appsuite_text_value(new.raw_payload, '社長決裁')) <> '社長決裁済' then return new; end if;
  v_code := substring(upper(trim(new.ringi_number)) from '^SKH?-([A-Z0-9]{2,3})-');
  if v_code is null then return new; end if;
  -- Historical cases already linked to a contract or reviewed as complete stay in history.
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
    if v_existing.source_payload is not distinct from new.raw_payload
       and v_existing.request_type = v_request_type
       and v_existing.appsuite_code = v_code
       and v_existing.classification_category = v_category
       and v_existing.title = v_title
       and v_existing.summary = v_summary then
      return new;
    end if;
    if v_existing.source_payload is distinct from new.raw_payload then
      insert into public.change_request_source_revision(change_request_id, previous_payload, next_payload, source_updated_at)
      values(v_existing.change_request_id, v_existing.source_payload, new.raw_payload, new.source_updated_at);
      update public.change_request set source_payload = new.raw_payload, source_change_pending = true,
        source_appsuite_record_id = new.appsuite_record_id, request_type = v_request_type,
        appsuite_code = v_code, classification_category = v_category,
        title = v_title, summary = v_summary where change_request_id = v_existing.change_request_id;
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
        when v_assigned_to is null then '物件と申請コードの担当者割当がありません。'
        else '申請内容を確認してください。' end);
  end if;
  return new;
end;
$$;

drop trigger if exists enqueue_support_request_v2_from_appsuite on public.appsuite_record;
create trigger enqueue_support_request_v2_from_appsuite
  after insert or update of president_approval_status, ringi_number, raw_payload, is_present, is_cancelled, president_approval_fetched_at
  on public.appsuite_record for each row execute function public.enqueue_support_request_v2_from_appsuite();

-- Populate the new normalized approval field from already-synced form payloads.
-- Rows with no value remain eligible for a one-time get_data enrichment on the next sync.
update public.appsuite_record
   set president_approval_status = public.appsuite_text_value(raw_payload, '社長決裁'),
       president_approval_fetched_at = case when raw_payload ? '社長決裁' then coalesce(president_approval_fetched_at, now()) else president_approval_fetched_at end
 where president_approval_status is distinct from public.appsuite_text_value(raw_payload, '社長決裁')
    or (raw_payload ? '社長決裁' and president_approval_fetched_at is null);

update public.appsuite_record r
   set workflow_processed_at = coalesce(r.workflow_processed_at, now()),
       workflow_processed_reason = coalesce(r.workflow_processed_reason, 'support_request_v2_existing_contract_link')
 where coalesce(r.president_approval_status, public.appsuite_text_value(r.raw_payload, '社長決裁')) = '社長決裁済'
   and coalesce(trim(r.ringi_number), '') <> ''
   and (exists (select 1 from public.workflow_contract_link wcl where wcl.appsuite_record_id = r.appsuite_record_id)
     or exists (select 1 from public.workflow_historical_contract_link whl where whl.appsuite_record_id = r.appsuite_record_id))
   and r.workflow_processed_at is null;

update public.change_request cr set status = 'excluded'
 where cr.source_type = 'desknets' and cr.status in ('draft', 'open', 'in_review', 'on_hold')
   and exists (select 1 from public.appsuite_record r where r.appsuite_record_id = cr.source_appsuite_record_id
     and (coalesce(trim(r.ringi_number), '') = ''
       or coalesce(r.president_approval_status, public.appsuite_text_value(r.raw_payload, '社長決裁')) <> '社長決裁済'
       or exists (select 1 from public.appsuite_request_code_classification c
         where c.appsuite_code = substring(upper(trim(r.ringi_number)) from '^SKH?-([A-Z0-9]{2,3})-')
           and (not c.is_enabled or c.action_type = 'excluded'))));

create or replace function public.acknowledge_change_request_source_update(p_change_request_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_request public.change_request;
begin
  select * into v_request from public.change_request where change_request_id = p_change_request_id for update;
  if not found then raise exception '対応依頼が見つかりません'; end if;
  if public.current_account_role() not in ('admin', 'manager') and (v_request.assigned_to is null or v_request.assigned_to <> auth.uid()) then raise exception '担当者に割り当てられた依頼だけ確認できます'; end if;
  update public.change_request_source_revision set acknowledged_at = now(), acknowledged_by = auth.uid()
   where change_request_id = p_change_request_id and acknowledged_at is null;
  update public.change_request set source_change_pending = false where change_request_id = p_change_request_id;
  insert into public.change_request_action_log(change_request_id, action_type, details)
  values(p_change_request_id, 'source_update_acknowledged', '{}'::jsonb);
end;
$$;
grant execute on function public.acknowledge_change_request_source_update(uuid) to authenticated;
revoke all on function public.acknowledge_change_request_source_update(uuid) from public, anon;

create or replace function public.confirm_other_support_request(
  p_change_request_id uuid, p_expected_row_version integer
) returns public.change_request language plpgsql security definer set search_path = public as $$
declare v_request public.change_request; v_previous_status varchar(20);
begin
  if not public.current_account_is_active() then raise exception '有効なアカウントが必要です'; end if;
  select * into v_request from public.change_request where change_request_id = p_change_request_id for update;
  if not found then raise exception '対応依頼が見つかりません'; end if;
  if v_request.source_type <> 'desknets' or v_request.classification_category <> 'other' then raise exception 'その他分類のAppSuite対応依頼だけ完了できます'; end if;
  if public.current_account_role() not in ('admin', 'manager') and (public.current_account_role() <> 'staff' or v_request.assigned_to is distinct from auth.uid()) then raise exception '自分に割り当てられた依頼のみ完了できます'; end if;
  if v_request.source_change_pending then raise exception 'AppSuite原文の変更内容を確認してから完了してください'; end if;
  if v_request.row_version <> p_expected_row_version or v_request.status not in ('open', 'in_review', 'on_hold') then raise exception '依頼が更新されています。再読み込みしてください'; end if;
  v_previous_status := v_request.status;
  update public.change_request set status = 'applied', resolved_at = now(), resolved_by = auth.uid(), applied_at = now(), applied_by = auth.uid()
   where change_request_id = p_change_request_id returning * into v_request;
  insert into public.change_request_action_log(change_request_id, action_type, previous_status, next_status, details, performed_by)
  values(p_change_request_id, 'applied', v_previous_status, 'applied', jsonb_build_object('completion_mode', 'manual_confirmation_only'), auth.uid());
  return v_request;
end;
$$;
grant execute on function public.confirm_other_support_request(uuid, integer) to authenticated;
revoke all on function public.confirm_other_support_request(uuid, integer) from public, anon;

create or replace function public.guard_support_request_v2_write()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_request public.change_request;
begin
  if auth.uid() is null then return new; end if;
  if current_setting('app.support_request_v2_internal', true) = 'approval_cancellation' then return new; end if;
  if tg_table_name = 'change_request' then
    if new.appsuite_code is null then return new; end if;
    if public.current_account_role() in ('admin', 'manager') then return new; end if;
    if public.current_account_role() <> 'staff' then raise exception '担当者権限が必要です'; end if;
    if tg_op = 'INSERT' then
      if new.assigned_to is distinct from auth.uid() then raise exception '自分に割り当てられた依頼のみ作成できます'; end if;
    else
      if old.assigned_to is distinct from auth.uid() then raise exception '自分に割り当てられた依頼のみ更新できます'; end if;
      if new.assigned_to is distinct from old.assigned_to then raise exception '担当者の変更は管理者またはマネージャーが行います'; end if;
    end if;
    return new;
  end if;
  if tg_table_name = 'change_request_item' then
    select * into v_request from public.change_request where change_request_id = new.change_request_id;
    if not found then raise exception '対応依頼が見つかりません'; end if;
    if public.current_account_role() in ('admin', 'manager') then return new; end if;
    if public.current_account_role() <> 'staff' or v_request.assigned_to is distinct from auth.uid() then raise exception '自分に割り当てられた依頼のみ更新できます'; end if;
    return new;
  end if;
  return new;
end;
$$;

drop trigger if exists guard_support_request_v2_write on public.change_request;
create trigger guard_support_request_v2_write before insert or update on public.change_request
  for each row execute function public.guard_support_request_v2_write();
drop trigger if exists guard_support_request_v2_item_write on public.change_request_item;
create trigger guard_support_request_v2_item_write before insert or update on public.change_request_item
  for each row execute function public.guard_support_request_v2_write();

create or replace function public.log_support_request_v2_assignment_change()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if old.assigned_to is distinct from new.assigned_to then
    insert into public.change_request_action_log(change_request_id, action_type, details, performed_by)
    values(new.change_request_id, 'assignment_changed', jsonb_build_object('previous_assigned_to', old.assigned_to, 'assigned_to', new.assigned_to), auth.uid());
  end if;
  return new;
end;
$$;
drop trigger if exists log_support_request_v2_assignment_change on public.change_request;
create trigger log_support_request_v2_assignment_change after update of assigned_to on public.change_request
  for each row execute function public.log_support_request_v2_assignment_change();

create or replace function public.log_support_request_v2_classification_change()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if old.classification_category is distinct from new.classification_category then
    insert into public.change_request_action_log(change_request_id, action_type, details, performed_by)
    values(new.change_request_id, 'classification_changed', jsonb_build_object('previous_category', old.classification_category, 'category', new.classification_category), auth.uid());
  end if;
  return new;
end;
$$;
drop trigger if exists log_support_request_v2_classification_change on public.change_request;
create trigger log_support_request_v2_classification_change after update of classification_category on public.change_request
  for each row execute function public.log_support_request_v2_classification_change();

comment on table public.appsuite_request_code_classification is '社長決裁済の対応依頼を稟議番号コードから分類する設定。分類は将来のコード追加に対応する。';
comment on table public.appsuite_request_assignment_rule is '物件と稟議番号コードの組み合わせによる対応依頼の初期担当者割当。';
comment on table public.change_request_source_revision is '同期後にAppSuite原文が変わった場合の前後比較と確認履歴。';

-- Keep the established cancellation UI for CAN while limiting it to assigned staff and CEO-approved targets.
create or replace function public.list_approval_cancellation_candidates(p_change_request_id uuid)
returns table (
  appsuite_record_id uuid, ringi_number varchar, property_name text, tenant_name text,
  approval_status varchar, is_cancelled boolean, lease_contract_id uuid
)
language plpgsql security definer set search_path = public as $$
declare v_request public.change_request; v_target_ringi text; v_source_id uuid;
begin
  if not public.current_account_is_active() then raise exception '有効なアカウントが必要です'; end if;
  select * into v_request from public.change_request where change_request_id = p_change_request_id;
  if not found or v_request.request_type <> 'approval_cancel' then raise exception '取消対応依頼が見つかりません'; end if;
  if public.current_account_role() not in ('admin', 'manager') and v_request.assigned_to is distinct from auth.uid() then raise exception '自分に割り当てられた依頼だけ参照できます'; end if;
  if v_request.source_change_pending then raise exception 'AppSuite原文の変更内容を先に確認してください'; end if;
  select public.appsuite_json_text(source_record.raw_payload, '取下稟議番号'), source_record.appsuite_record_id
    into v_target_ringi, v_source_id from public.appsuite_record source_record
   where source_record.appsuite_record_id = v_request.source_appsuite_record_id
     and coalesce(source_record.president_approval_status, public.appsuite_text_value(source_record.raw_payload, '社長決裁')) = '社長決裁済';
  if not found then raise exception '社長決裁済みの取下申請が見つかりません'; end if;
  return query
  select target.appsuite_record_id, target.ringi_number, target.property_name, target.tenant_name,
    target.approval_status, target.is_cancelled,
    (select request.lease_contract_id from public.change_request request where request.source_appsuite_record_id = target.appsuite_record_id and request.status = 'applied' order by request.applied_at desc nulls last limit 1)
  from public.appsuite_record target
  where target.is_present and target.appsuite_record_id <> v_source_id
    and public.normalize_appsuite_ringi_number(target.ringi_number) = public.normalize_appsuite_ringi_number(v_target_ringi)
    and coalesce(target.president_approval_status, public.appsuite_text_value(target.raw_payload, '社長決裁')) = '社長決裁済'
  order by target.source_updated_at desc nulls last, target.created_at desc;
end;
$$;

create or replace function public.confirm_approval_cancellation(
  p_change_request_id uuid, p_expected_row_version integer, p_mode text, p_note text
) returns public.change_request language plpgsql security definer set search_path = public as $$
declare
  v_request public.change_request; v_source public.appsuite_record; v_target public.appsuite_record;
  v_contract_id uuid; v_follow_up_id uuid;
begin
  if not public.current_account_is_active() then raise exception '有効なアカウントが必要です'; end if;
  select * into v_request from public.change_request where change_request_id = p_change_request_id and request_type = 'approval_cancel' for update;
  if not found then raise exception '取消対応依頼が見つかりません'; end if;
  if public.current_account_role() not in ('admin', 'manager') and (public.current_account_role() <> 'staff' or v_request.assigned_to is distinct from auth.uid()) then raise exception '自分に割り当てられた依頼だけ確定できます'; end if;
  if v_request.source_change_pending then raise exception 'AppSuite原文の変更内容を確認してから確定してください'; end if;
  if v_request.row_version <> p_expected_row_version or v_request.status <> 'resolved' then raise exception '確認済みの取消依頼、または最新のバージョンが見つかりません'; end if;
  if p_mode not in ('source_only', 'create_contract_follow_up') or v_request.proposed_payload ->> 'mode' <> p_mode then raise exception '確認済みの取消方法と一致しません'; end if;
  if nullif(btrim(p_note), '') is null then raise exception '最終確認メモを入力してください'; end if;
  select * into v_source from public.appsuite_record where appsuite_record_id = v_request.source_appsuite_record_id for update;
  select * into v_target from public.appsuite_record where appsuite_record_id = v_request.target_appsuite_record_id for update;
  if not found or coalesce(v_target.president_approval_status, public.appsuite_text_value(v_target.raw_payload, '社長決裁')) <> '社長決裁済' then raise exception '社長決裁済みの取消対象稟議が見つかりません'; end if;
  if public.normalize_appsuite_ringi_number(v_target.ringi_number) <> public.normalize_appsuite_ringi_number(public.appsuite_json_text(v_source.raw_payload, '取下稟議番号')) then raise exception '取消申請の取下稟議番号と対象稟議が一致しません'; end if;
  if v_target.is_cancelled then raise exception '対象稟議は既に取消済みです'; end if;
  perform set_config('app.support_request_v2_internal', 'approval_cancellation', true);
  update public.appsuite_record set is_cancelled = true, cancelled_at = now(), cancelled_by = auth.uid(), cancellation_reason = btrim(p_note), cancelled_by_appsuite_record_id = v_source.appsuite_record_id where appsuite_record_id = v_target.appsuite_record_id;
  update public.change_request set status = 'excluded', resolved_at = null, resolved_by = null where source_appsuite_record_id = v_target.appsuite_record_id and status in ('draft', 'open', 'in_review', 'on_hold', 'resolved');
  select lease_contract_id into v_contract_id from public.change_request where source_appsuite_record_id = v_target.appsuite_record_id and status = 'applied' order by applied_at desc nulls last limit 1;
  if p_mode = 'create_contract_follow_up' then
    if v_contract_id is null then raise exception '反映済み契約がないため、契約処置タスクは作成できません'; end if;
    insert into public.change_request(source_type, source_record_key, request_type, status, title, summary, source_payload, proposed_payload, source_appsuite_record_id, target_appsuite_record_id, lease_contract_id)
    values('manual', concat('cancellation-follow-up:', v_request.change_request_id), 'contract_cancellation_review', 'open', concat('取消済み稟議の契約処置確認: ', coalesce(v_target.ringi_number, v_target.data_id)), '元稟議は取消済みです。反映済み契約は自動変更せず、必要な処置を確認してください。', v_source.raw_payload, '{}'::jsonb, v_source.appsuite_record_id, v_target.appsuite_record_id, v_contract_id)
    returning change_request_id into v_follow_up_id;
    insert into public.change_request_item(change_request_id, entity_type, entity_id, validation_status, validation_message) values(v_follow_up_id, 'lease_contract', v_contract_id, 'pending', '契約を維持・修正・終了するか確認してください。');
    insert into public.change_request_action_log(change_request_id, action_type, details, performed_by) values(p_change_request_id, 'follow_up_created', jsonb_build_object('follow_up_change_request_id', v_follow_up_id, 'lease_contract_id', v_contract_id), auth.uid());
  end if;
  update public.change_request set status = 'applied', applied_at = now(), applied_by = auth.uid(), resolution_payload = resolution_payload || jsonb_build_object('mode', p_mode, 'final_note', btrim(p_note), 'follow_up_change_request_id', v_follow_up_id) where change_request_id = p_change_request_id returning * into v_request;
  insert into public.change_request_action_log(change_request_id, action_type, previous_status, next_status, details, performed_by) values(p_change_request_id, 'cancellation_confirmed', 'resolved', 'applied', jsonb_build_object('target_appsuite_record_id', v_target.appsuite_record_id, 'mode', p_mode, 'follow_up_change_request_id', v_follow_up_id), auth.uid());
  return v_request;
end;
$$;
grant execute on function public.list_approval_cancellation_candidates(uuid) to authenticated;
grant execute on function public.confirm_approval_cancellation(uuid, integer, text, text) to authenticated;
