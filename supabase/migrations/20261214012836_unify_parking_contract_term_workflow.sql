-- Unify parking contracts with the shared contractual term lifecycle.


alter table public.lease_contract drop constraint if exists ck_lease_contract_term_dates;
alter table public.lease_contract add constraint ck_lease_contract_term_dates check (
  ((lease_term_type)::text is distinct from 'fixed_term'::text or contract_end_date is not null)
  and ((lease_term_type)::text is distinct from 'fixed_term'::text or renewal_due_date is null)
  and (renewal_due_date is null or (lease_term_type)::text = 'ordinary'::text)
  and (renewal_due_date is null or contract_start_date is null or renewal_due_date >= contract_start_date)
  and (actual_end_date is null or contract_start_date is null or actual_end_date >= contract_start_date)
  and ((lease_term_type)::text is distinct from 'fixed_term'::text or actual_end_date is null or actual_end_date <= contract_end_date)
);

create or replace function private.sync_contract_deadline_change_requests_internal(
  p_as_of_date date,
  p_lease_contract_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  created_count integer := 0;
  closed_count integer := 0;
  ordinary_lead integer;
  fixed_lead integer;
  target record;
  request_id uuid;
begin
  if p_as_of_date is null then raise exception '基準日は必須です'; end if;

  select lead_days into ordinary_lead
  from public.contract_deadline_notification_setting where issue_type = 'ordinary_renewal';
  select lead_days into fixed_lead
  from public.contract_deadline_notification_setting where issue_type = 'fixed_term_end';

  -- 現在の正本と一致しなくなった期限依頼を対象外にする。
  with stale as (
    select request.change_request_id
    from public.change_request request
    left join public.lease_contract contract on contract.lease_contract_id = request.lease_contract_id
    where request.request_type in (
      'contract_term_type_confirmation', 'contract_renewal_due', 'fixed_term_contract_end'
    )
      and request.status in ('open', 'in_review', 'on_hold')
      and (p_lease_contract_id is null or request.lease_contract_id = p_lease_contract_id)
      and (
        contract.lease_contract_id is null
        or contract.actual_end_date is not null and contract.actual_end_date < p_as_of_date
        or request.request_type = 'contract_term_type_confirmation' and contract.lease_term_type is not null
        or request.request_type = 'contract_renewal_due' and (
          contract.lease_term_type is distinct from 'ordinary'
          or contract.renewal_due_date is distinct from nullif(request.source_payload ->> 'target_date', '')::date
        )
        or request.request_type = 'fixed_term_contract_end' and (
          contract.lease_term_type is distinct from 'fixed_term'
          or contract.contract_end_date is distinct from nullif(request.source_payload ->> 'target_date', '')::date
          or exists (
            select 1 from public.lease_contract successor
            where successor.renewed_from_contract_id = contract.lease_contract_id
              and successor.contract_status <> 'draft'
          )
        )
      )
  )
  update public.change_request request
  set status = 'excluded',
      resolution_payload = request.resolution_payload || jsonb_build_object(
        'reason', 'contract_deadline_current_state_changed', 'checked_at', now()
      )
  from stale where request.change_request_id = stale.change_request_id;
  get diagnostics closed_count = row_count;

  -- 法的契約形態が未確認の主契約。
  for target in
    select contract.lease_contract_id, contract.tenant_id, tenant.tenant_name,
      contract.contract_start_date, contract.row_version
    from public.lease_contract contract
    join public.tenant_master tenant on tenant.tenant_id = contract.tenant_id
    where contract.lease_term_type is null
      and contract.contract_status <> 'draft'
      and (p_lease_contract_id is null or contract.lease_contract_id = p_lease_contract_id)
      and exists (
        select 1 from public.lease_contract_unit contract_unit
        join public.unit_master unit on unit.unit_id = contract_unit.unit_id
        where contract_unit.lease_contract_id = contract.lease_contract_id
      )
  loop
    insert into public.change_request(
      source_type, source_record_key, request_type, status, title, summary,
      source_payload, proposed_payload, lease_contract_id
    ) values (
      'manual', concat('contract-term-type:', target.lease_contract_id, ':0001-01-01'),
      'contract_term_type_confirmation', 'open',
      concat('契約形態確認: ', target.tenant_name),
      '契約書を確認し、普通賃貸借または定期賃貸借を設定してください。',
      jsonb_build_object('target_date', '0001-01-01', 'contract_start_date', target.contract_start_date),
      jsonb_build_object('expected_contract_row_version', target.row_version),
      target.lease_contract_id
    ) on conflict do nothing returning change_request_id into request_id;
    if request_id is not null then
      insert into public.change_request_item(
        change_request_id, entity_type, entity_id, field_name,
        current_value, proposed_value, validation_status, validation_message
      ) values (
        request_id, 'lease_contract', target.lease_contract_id, 'lease_term_type',
        'null'::jsonb, null, 'pending', '契約書による契約形態の確認が必要です'
      );
      created_count := created_count + 1;
    end if;
    request_id := null;
  end loop;

  -- 普通賃貸借の次回更新予定。
  for target in
    select contract.lease_contract_id, tenant.tenant_name, contract.renewal_due_date
    from public.lease_contract contract
    join public.tenant_master tenant on tenant.tenant_id = contract.tenant_id
    where contract.lease_term_type = 'ordinary'
      and contract.renewal_due_date is not null
      and contract.renewal_due_date <= p_as_of_date + ordinary_lead
      and (contract.actual_end_date is null or contract.actual_end_date >= p_as_of_date)
      and (p_lease_contract_id is null or contract.lease_contract_id = p_lease_contract_id)
  loop
    insert into public.change_request(
      source_type, source_record_key, request_type, status, title, summary,
      source_payload, proposed_payload, lease_contract_id
    ) values (
      'manual', concat('contract-renewal:', target.lease_contract_id, ':', target.renewal_due_date),
      'contract_renewal_due', 'open', concat('契約更新確認: ', target.tenant_name),
      concat('次回更新予定日 ', target.renewal_due_date, ' の確認が必要です。'),
      jsonb_build_object('target_date', target.renewal_due_date), '{}'::jsonb,
      target.lease_contract_id
    ) on conflict do nothing returning change_request_id into request_id;
    if request_id is not null then
      insert into public.change_request_item(
        change_request_id, entity_type, entity_id, field_name,
        current_value, proposed_value, validation_status, validation_message
      ) values (
        request_id, 'lease_contract', target.lease_contract_id, 'renewal_due_date',
        to_jsonb(target.renewal_due_date), null, 'pending', '次回更新予定日を設定してください'
      );
      created_count := created_count + 1;
    end if;
    request_id := null;
  end loop;

  -- 定期賃貸借の満了確認。
  for target in
    select contract.lease_contract_id, tenant.tenant_name, contract.contract_end_date
    from public.lease_contract contract
    join public.tenant_master tenant on tenant.tenant_id = contract.tenant_id
    where contract.lease_term_type = 'fixed_term'
      and contract.contract_end_date <= p_as_of_date + fixed_lead
      and (contract.actual_end_date is null or contract.actual_end_date >= p_as_of_date)
      and not exists (
        select 1 from public.lease_contract successor
        where successor.renewed_from_contract_id = contract.lease_contract_id
          and successor.contract_status <> 'draft'
      )
      and (p_lease_contract_id is null or contract.lease_contract_id = p_lease_contract_id)
  loop
    insert into public.change_request(
      source_type, source_record_key, request_type, status, title, summary,
      source_payload, proposed_payload, lease_contract_id
    ) values (
      'manual', concat('fixed-term-end:', target.lease_contract_id, ':', target.contract_end_date),
      'fixed_term_contract_end', 'open', concat('定期賃貸借契約終了確認: ', target.tenant_name),
      concat('契約終了日 ', target.contract_end_date, ' に向けて再契約または退去を確認してください。'),
      jsonb_build_object('target_date', target.contract_end_date), '{}'::jsonb,
      target.lease_contract_id
    ) on conflict do nothing returning change_request_id into request_id;
    if request_id is not null then
      insert into public.change_request_item(
        change_request_id, entity_type, entity_id, field_name,
        current_value, proposed_value, validation_status, validation_message
      ) values (
        request_id, 'lease_contract', target.lease_contract_id, 'contract_end_date',
        to_jsonb(target.contract_end_date), null, 'pending', '再契約・退去・その他確認を選択してください'
      );
      created_count := created_count + 1;
    end if;
    request_id := null;
  end loop;

  return jsonb_build_object(
    'as_of_date', p_as_of_date, 'created_count', created_count, 'closed_count', closed_count
  );
end;
$$;

create or replace function public.confirm_contract_term_type(
  p_change_request_id uuid,
  p_expected_request_row_version integer,
  p_expected_contract_row_version integer,
  p_lease_term_type text,
  p_renewal_due_date date default null,
  p_contract_end_date date default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  request_record public.change_request%rowtype;
  contract_record public.lease_contract%rowtype;
begin
  if auth.uid() is null or not (select public.current_account_is_active())
     or (select public.current_account_role()) not in ('admin', 'user') then
    raise exception '契約形態の確定は管理者またはマネージャーだけが実行できます';
  end if;
  if p_lease_term_type not in ('ordinary', 'fixed_term') then
    raise exception '契約形態を選択してください';
  end if;
  if p_lease_term_type = 'fixed_term' and p_contract_end_date is null then
    raise exception '定期賃貸借の契約終了日は必須です';
  end if;
  if p_lease_term_type = 'fixed_term' and p_renewal_due_date is not null then
    raise exception '定期賃貸借に次回更新予定日は設定できません';
  end if;

  select * into request_record from public.change_request request
  where request.change_request_id = p_change_request_id
    and request.request_type = 'contract_term_type_confirmation'
    and request.row_version = p_expected_request_row_version
    and request.status in ('open', 'in_review', 'on_hold')
  for update;
  if not found then raise exception '契約形態確認依頼が更新済みです'; end if;

  update public.lease_contract contract
  set lease_term_type = p_lease_term_type,
      renewal_due_date = case when p_lease_term_type = 'ordinary' then p_renewal_due_date else null end,
      contract_end_date = case when p_lease_term_type = 'fixed_term' then p_contract_end_date else contract.contract_end_date end
  where contract.lease_contract_id = request_record.lease_contract_id
    and contract.row_version = p_expected_contract_row_version
  returning * into contract_record;
  if not found then raise exception '契約が更新済みか、主契約ではありません'; end if;

  perform private.complete_contract_deadline_request(
    p_change_request_id, p_expected_request_row_version,
    jsonb_build_object(
      'action', 'confirm_term_type', 'lease_term_type', p_lease_term_type,
      'renewal_due_date', p_renewal_due_date, 'contract_end_date', contract_record.contract_end_date
    )
  );
  perform private.sync_contract_deadline_change_requests_internal(
    current_date, contract_record.lease_contract_id
  );
  return jsonb_build_object(
    'lease_contract_id', contract_record.lease_contract_id,
    'lease_term_type', contract_record.lease_term_type,
    'contract_row_version', contract_record.row_version
  );
end;
$$;

create or replace function public.admin_upsert_lease_contract(p_payload jsonb)
returns table (lease_contract_id uuid, lease_contract_unit_id uuid)
language plpgsql
security invoker
set search_path = public
as $function$
declare
  v_contract_id uuid := nullif(p_payload->>'lease_contract_id', '')::uuid;
  v_contract_unit_id uuid;
  v_property_id uuid := nullif(p_payload->>'property_id', '')::uuid;
  v_unit_id uuid := nullif(p_payload->>'unit_id', '')::uuid;
  v_tenant_id uuid := nullif(p_payload->>'tenant_id', '')::uuid;
  v_tenant_name text := nullif(trim(p_payload->>'tenant_name'), '');
  v_normalized_name text;
  v_unit_code text := nullif(trim(p_payload->>'unit_code'), '');
  v_unit_name text := nullif(trim(p_payload->>'unit_name'), '');
  v_unit_type text := coalesce(nullif(p_payload->>'unit_type', ''), 'other');
  v_source_system text := coalesce(nullif(p_payload->>'source_system', ''), 'manual');
  v_source_record_key text := nullif(trim(p_payload->>'source_record_key'), '');
begin
  if not public.current_account_is_active() or public.current_account_role() not in ('admin', 'manager') then
    raise exception '契約台帳を変更する権限がありません';
  end if;
  if v_property_id is null or v_unit_code is null or v_tenant_name is null then
    raise exception '物件・対象区画・契約先は必須です';
  end if;
  if v_unit_type not in ('office', 'retail', 'residential', 'storage', 'warehouse', 'parking', 'bicycle_parking', 'equipment', 'signage', 'antenna', 'other') then
    raise exception '対象区画種別が不正です';
  end if;
  v_normalized_name := lower(regexp_replace(trim(v_tenant_name), '[[:space:]]+', '', 'g'));

  if v_tenant_id is null then
    select tenant_master.tenant_id into v_tenant_id
      from public.tenant_master
     where normalized_tenant_name = v_normalized_name
     limit 1;
  end if;
  if v_tenant_id is null then
    insert into public.tenant_master(tenant_name, normalized_tenant_name)
    values (v_tenant_name, v_normalized_name)
    returning tenant_master.tenant_id into v_tenant_id;
  else
    update public.tenant_master
       set tenant_name = v_tenant_name,
           normalized_tenant_name = v_normalized_name,
           updated_at = now()
     where tenant_id = v_tenant_id;
  end if;

  if v_unit_id is null then
    select unit_master.unit_id into v_unit_id
      from public.unit_master
     where property_id = v_property_id
       and unit_code = v_unit_code
       and building_wing_id is null
       and is_active
     limit 1;
  end if;
  if v_unit_id is null then
    insert into public.unit_master(property_id, unit_code, unit_name, unit_type, rentable_area_sqm)
    values (v_property_id, v_unit_code, v_unit_name, v_unit_type, nullif(p_payload->>'leased_area_sqm', '')::numeric)
    returning unit_master.unit_id into v_unit_id;
  else
    update public.unit_master
       set unit_name = coalesce(v_unit_name, unit_name),
           unit_type = v_unit_type,
           rentable_area_sqm = coalesce(nullif(p_payload->>'leased_area_sqm', '')::numeric, rentable_area_sqm),
           updated_at = now()
     where unit_id = v_unit_id;
  end if;

  if v_contract_id is null then
    insert into public.lease_contract(tenant_id, contract_status, contract_type, lease_term_type, contract_start_date, contract_end_date, renewal_terms, payment_terms, notes, source_system, source_record_key)
    values (v_tenant_id, coalesce(nullif(p_payload->>'contract_status', ''), 'active'), nullif(p_payload->>'contract_type', ''), nullif(p_payload->>'lease_term_type', ''), nullif(p_payload->>'contract_start_date', '')::date, nullif(p_payload->>'contract_end_date', '')::date, nullif(p_payload->>'renewal_terms', ''), nullif(p_payload->>'payment_terms', ''), nullif(p_payload->>'notes', ''), v_source_system, v_source_record_key)
    returning lease_contract.lease_contract_id into v_contract_id;
  else
    update public.lease_contract
       set tenant_id = v_tenant_id,
           contract_status = coalesce(nullif(p_payload->>'contract_status', ''), contract_status),
           contract_type = nullif(p_payload->>'contract_type', ''),
           lease_term_type = nullif(p_payload->>'lease_term_type', ''),
           contract_start_date = nullif(p_payload->>'contract_start_date', '')::date,
           contract_end_date = nullif(p_payload->>'contract_end_date', '')::date,
           renewal_terms = nullif(p_payload->>'renewal_terms', ''),
           payment_terms = nullif(p_payload->>'payment_terms', ''),
           notes = nullif(p_payload->>'notes', ''),
           source_system = v_source_system,
           source_record_key = v_source_record_key,
           updated_at = now()
     where lease_contract.lease_contract_id = v_contract_id;
    if not found then raise exception '指定された契約が見つかりません'; end if;
  end if;

  select lease_contract_unit.lease_contract_unit_id into v_contract_unit_id
    from public.lease_contract_unit
   where lease_contract_unit.lease_contract_id = v_contract_id
     and lease_contract_unit.unit_id = v_unit_id;
  if v_contract_unit_id is null then
    insert into public.lease_contract_unit(lease_contract_id, unit_id, leased_area_sqm, monthly_rent_amount, monthly_common_charge_amount, deposit_amount, security_deposit_amount, key_money_amount, renewal_fee_amount)
    values (v_contract_id, v_unit_id, nullif(p_payload->>'leased_area_sqm', '')::numeric, nullif(p_payload->>'monthly_rent_amount', '')::numeric, nullif(p_payload->>'monthly_common_charge_amount', '')::numeric, nullif(p_payload->>'deposit_amount', '')::numeric, nullif(p_payload->>'security_deposit_amount', '')::numeric, nullif(p_payload->>'key_money_amount', '')::numeric, nullif(p_payload->>'renewal_fee_amount', '')::numeric)
    returning lease_contract_unit.lease_contract_unit_id into v_contract_unit_id;
  else
    update public.lease_contract_unit
       set leased_area_sqm = nullif(p_payload->>'leased_area_sqm', '')::numeric,
           monthly_rent_amount = nullif(p_payload->>'monthly_rent_amount', '')::numeric,
           monthly_common_charge_amount = nullif(p_payload->>'monthly_common_charge_amount', '')::numeric,
           deposit_amount = nullif(p_payload->>'deposit_amount', '')::numeric,
           security_deposit_amount = nullif(p_payload->>'security_deposit_amount', '')::numeric,
           key_money_amount = nullif(p_payload->>'key_money_amount', '')::numeric,
           renewal_fee_amount = nullif(p_payload->>'renewal_fee_amount', '')::numeric,
           updated_at = now()
     where lease_contract_unit.lease_contract_unit_id = v_contract_unit_id;
  end if;
  return query select v_contract_id, v_contract_unit_id;
end;
$function$;

create or replace function public.complete_appsuite_termination_workflow(p_appsuite_record_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_workflow public.appsuite_termination_workflow;
  v_selection jsonb;
  v_contract public.lease_contract;
  v_contract_id uuid;
  v_unit_ids uuid[];
  v_updated_count integer;
begin
  if not public.current_account_is_active()
     or public.current_account_role() not in ('admin', 'user', 'user') then
    raise exception 'Active operator account required';
  end if;

  select * into v_workflow
    from public.appsuite_termination_workflow
   where appsuite_record_id = p_appsuite_record_id and status = 'in_progress'
   for update;
  if not found then raise exception '契約業務フローで処理中の解約案件が見つかりません'; end if;

  for v_selection in
    select selection.value
      from jsonb_array_elements(coalesce(nullif(v_workflow.contract_selections, '[]'::jsonb),
        jsonb_build_array(jsonb_build_object('lease_contract_id', v_workflow.lease_contract_id,
          'lease_contract_unit_ids', to_jsonb(v_workflow.lease_contract_unit_ids))))) selection(value)
  loop
    v_contract_id := nullif(v_selection ->> 'lease_contract_id', '')::uuid;
    select coalesce(array_agg(unit_value::uuid order by ordinal), '{}'::uuid[])
      into v_unit_ids
      from jsonb_array_elements_text(coalesce(v_selection -> 'lease_contract_unit_ids', '[]'::jsonb))
        with ordinality selected_unit(unit_value, ordinal);

    select * into v_contract
      from public.lease_contract
     where lease_contract_id = v_contract_id
     for update;
    if not found then raise exception '対象契約が見つかりません'; end if;

    if v_workflow.target_scope = 'contract' then
      if v_contract.contract_start_date is not null
         and v_contract.contract_start_date > v_workflow.termination_date then
        raise exception '解約日は契約開始日以降にしてください';
      end if;

      if v_contract.lease_term_type is null then
        update public.lease_contract
           set contract_end_date = v_workflow.termination_date, updated_at = now()
         where lease_contract_id = v_contract_id;
      elsif v_contract.lease_term_type = 'ordinary' then
        update public.lease_contract
           set actual_end_date = v_workflow.termination_date, updated_at = now()
         where lease_contract_id = v_contract_id;
      elsif v_contract.lease_term_type = 'fixed_term' then
        update public.lease_contract
           set actual_end_date = case
                 when v_workflow.termination_date < contract_end_date then v_workflow.termination_date
                 else null
               end,
               updated_at = now()
         where lease_contract_id = v_contract_id;
      end if;
    else
      if cardinality(v_unit_ids) = 0 then raise exception '解約対象区画が見つかりません'; end if;
      if exists (
        select 1
          from unnest(v_unit_ids) selected(unit_id)
          left join public.lease_contract_unit contract_unit
            on contract_unit.lease_contract_unit_id = selected.unit_id
           and contract_unit.lease_contract_id = v_contract_id
          left join public.lease_contract contract on contract.lease_contract_id = v_contract_id
          left join public.unit_master unit on unit.unit_id = contract_unit.unit_id
         where contract_unit.lease_contract_unit_id is null
            or v_workflow.termination_date < coalesce(contract_unit.lease_start_date, contract.contract_start_date, v_workflow.termination_date)
            or (v_workflow.target_scope = 'parking' and unit.unit_type is distinct from 'parking')
      ) then raise exception '選択した区画、種別または解約日を確認してください'; end if;
      update public.lease_contract_unit
         set lease_end_date = v_workflow.termination_date, updated_at = now()
       where lease_contract_id = v_contract_id
         and lease_contract_unit_id = any(v_unit_ids);
      get diagnostics v_updated_count = row_count;
      if v_updated_count <> cardinality(v_unit_ids) then raise exception '解約対象区画が見つかりません'; end if;
    end if;
  end loop;

  update public.appsuite_termination_workflow
     set status = 'completed', completed_at = now(), completed_by = auth.uid(), updated_at = now()
   where appsuite_record_id = p_appsuite_record_id;

  update public.change_request
     set proposed_payload = jsonb_set(coalesce(proposed_payload, '{}'::jsonb), '{termination,workflow_status}', '"completed"'::jsonb, true),
         updated_at = now(), updated_by = auth.uid()
   where change_request_id = v_workflow.change_request_id;

  update public.appsuite_record
     set workflow_processed_reason = 'termination_completed'
   where appsuite_record_id = p_appsuite_record_id;

  insert into public.change_request_action_log
    (change_request_id, action_type, previous_status, next_status, details, performed_by)
  values (
    v_workflow.change_request_id, 'applied', 'in_progress', 'completed',
    jsonb_build_object('contract_selections', v_workflow.contract_selections,
      'termination_date', v_workflow.termination_date, 'target_scope', v_workflow.target_scope), auth.uid()
  );
end;
$$;

CREATE OR REPLACE FUNCTION public.apply_rent_roll_contract_edit_with_terms(p_lease_contract_unit_id uuid, p_expected_contract_row_version integer, p_expected_contract_unit_row_version integer, p_contract_changes jsonb, p_contract_unit_changes jsonb, p_term_changes jsonb, p_reason text, p_as_of_date date DEFAULT CURRENT_DATE)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  base_changed boolean;
  term_changed boolean;
  safe_contract_changes jsonb;
  contract_record public.lease_contract%rowtype;
  request_id uuid;
  field_name text;
  before_value jsonb;
  after_value jsonb;
  next_term_type text;
  next_renewal_due date;
  next_actual_end date;
  next_contract_end date;
begin
  if auth.uid() is null or not (select public.current_account_is_active())
     or (select public.current_account_role()) not in ('admin', 'user') then
    raise exception '契約編集は管理者またはマネージャーだけが実行できます';
  end if;
  if nullif(btrim(p_reason), '') is null then raise exception '変更理由を入力してください'; end if;
  if jsonb_typeof(coalesce(p_term_changes, '{}'::jsonb)) <> 'object' then
    raise exception '契約期限変更はJSONオブジェクトで指定してください';
  end if;
  for field_name in select jsonb_object_keys(coalesce(p_term_changes, '{}'::jsonb))
  loop
    if field_name not in ('lease_term_type', 'renewal_due_date', 'actual_end_date') then
      raise exception '変更できない契約期限項目です: %', field_name;
    end if;
  end loop;

  safe_contract_changes := coalesce(p_contract_changes, '{}'::jsonb) - 'contract_end_date';
  base_changed := safe_contract_changes <> '{}'::jsonb
    or coalesce(p_contract_unit_changes, '{}'::jsonb) <> '{}'::jsonb;
  term_changed := coalesce(p_term_changes, '{}'::jsonb) <> '{}'::jsonb
    or coalesce(p_contract_changes, '{}'::jsonb) ? 'contract_end_date';
  if not base_changed and not term_changed then raise exception '変更された項目がありません'; end if;

  if base_changed then
    perform public.apply_rent_roll_contract_edit(
      p_lease_contract_unit_id, p_expected_contract_row_version,
      p_expected_contract_unit_row_version, safe_contract_changes,
      coalesce(p_contract_unit_changes, '{}'::jsonb), btrim(p_reason), p_as_of_date
    );
    select contract.* into contract_record
    from public.lease_contract_unit contract_unit
    join public.lease_contract contract on contract.lease_contract_id = contract_unit.lease_contract_id
    where contract_unit.lease_contract_unit_id = p_lease_contract_unit_id
    for update of contract;
  else
    select contract.* into contract_record
    from public.lease_contract_unit contract_unit
    join public.lease_contract contract on contract.lease_contract_id = contract_unit.lease_contract_id
    where contract_unit.lease_contract_unit_id = p_lease_contract_unit_id
      and contract.row_version = p_expected_contract_row_version
    for update of contract;
  end if;
  if not found then raise exception '契約が更新済みか、主契約ではありません'; end if;

  if term_changed then
    next_term_type := case when p_term_changes ? 'lease_term_type'
      then nullif(p_term_changes ->> 'lease_term_type', '') else contract_record.lease_term_type end;
    next_renewal_due := case when p_term_changes ? 'renewal_due_date'
      then nullif(p_term_changes ->> 'renewal_due_date', '')::date else contract_record.renewal_due_date end;
    next_actual_end := case when p_term_changes ? 'actual_end_date'
      then nullif(p_term_changes ->> 'actual_end_date', '')::date else contract_record.actual_end_date end;
    next_contract_end := case when coalesce(p_contract_changes, '{}'::jsonb) ? 'contract_end_date'
      then nullif(p_contract_changes ->> 'contract_end_date', '')::date else contract_record.contract_end_date end;

    if next_term_type not in ('ordinary', 'fixed_term') then
      raise exception '契約形態を選択してください';
    end if;
    if next_term_type = 'ordinary'
       and next_contract_end is not null
       and next_contract_end is distinct from contract_record.contract_end_date then
      raise exception '普通賃貸借の契約終了日は既存値から変更できません';
    end if;
    if next_term_type = 'fixed_term' and next_contract_end is null then
      raise exception '定期賃貸借の契約終了日は必須です';
    end if;
    if next_term_type = 'fixed_term' and next_renewal_due is not null then
      raise exception '定期賃貸借に次回更新予定日は設定できません';
    end if;

    insert into public.change_request(
      source_type, source_record_key, request_type, status, title, summary,
      source_payload, proposed_payload, resolution_payload, lease_contract_id,
      resolved_at, resolved_by, applied_at, applied_by
    ) values (
      'manual', concat('rent-roll-term-edit:', p_lease_contract_unit_id, ':', gen_random_uuid()),
      'contract_update', 'applied', 'レントロール契約期限修正', btrim(p_reason),
      jsonb_build_object('origin', 'rent_roll_contract_modal', 'as_of_date', p_as_of_date),
      jsonb_build_object('term_changes', p_term_changes),
      jsonb_build_object('reason', btrim(p_reason)), contract_record.lease_contract_id,
      now(), auth.uid(), now(), auth.uid()
    ) returning change_request_id into request_id;

    for field_name in select jsonb_object_keys(p_term_changes)
    loop
      before_value := to_jsonb(contract_record) -> field_name;
      after_value := p_term_changes -> field_name;
      insert into public.change_request_item(
        change_request_id, entity_type, entity_id, field_name,
        current_value, proposed_value, validation_status, validation_message
      ) values (
        request_id, 'lease_contract', contract_record.lease_contract_id, field_name,
        before_value, after_value, 'valid', 'レントロール画面で変更前後を確認済み'
      );
    end loop;
    if coalesce(p_contract_changes, '{}'::jsonb) ? 'contract_end_date' then
      insert into public.change_request_item(
        change_request_id, entity_type, entity_id, field_name,
        current_value, proposed_value, validation_status, validation_message
      ) values (
        request_id, 'lease_contract', contract_record.lease_contract_id, 'contract_end_date',
        to_jsonb(contract_record.contract_end_date), p_contract_changes -> 'contract_end_date',
        'valid', 'レントロール画面で変更前後を確認済み'
      );
    end if;

    update public.lease_contract
    set lease_term_type = next_term_type,
        renewal_due_date = case when next_term_type = 'ordinary' then next_renewal_due else null end,
        contract_end_date = next_contract_end,
        actual_end_date = next_actual_end
    where lease_contract_id = contract_record.lease_contract_id
    returning * into contract_record;
  end if;

  return jsonb_build_object(
    'change_request_id', request_id,
    'status', 'applied',
    'detail', public.contract_term_detail_for_audit(p_lease_contract_unit_id, p_as_of_date)
  );
end;
$function$;

create or replace function public.apply_change_request_with_terms(
  p_change_request_id uuid,
  p_expected_row_version integer
) returns public.change_request
language plpgsql
security definer
set search_path = public
as $$
declare
  v_before public.change_request;
  v_result public.change_request;
  v_operation jsonb;
  v_unit_id uuid;
  v_effective_date date;
  v_amount_field text;
  v_new_amount numeric;
  v_old_term public.lease_contract_unit_term;
  v_unit public.lease_contract_unit;
  v_term_type text;
begin
  select * into v_before
  from public.change_request
  where change_request_id = p_change_request_id
    and row_version = p_expected_row_version
    and status = 'resolved'
  for update;
  if not found then
    raise exception 'Only a resolved change request with the expected version can be applied';
  end if;

  if v_before.request_type in ('contract_update', 'contract_cancellation_review') then
    for v_operation in select value from jsonb_array_elements(v_before.proposed_payload -> 'operations') loop
      if v_operation ->> 'action' = 'set_field'
         and v_operation ->> 'entity_type' = 'lease_contract_unit'
         and v_operation ->> 'field_name' in ('monthly_rent_amount', 'monthly_common_charge_amount') then
        if nullif(v_operation ->> 'effective_date', '') is null then
          raise exception '賃料・共益費の変更には適用開始日が必要です';
        end if;
        v_effective_date := (v_operation ->> 'effective_date')::date;
        v_unit_id := (v_operation ->> 'entity_id')::uuid;
        select * into v_unit from public.lease_contract_unit where lease_contract_unit_id = v_unit_id for update;
        if not found then raise exception '変更対象の契約区画が見つかりません'; end if;
        if v_effective_date < coalesce(v_unit.lease_start_date, v_effective_date) then
          raise exception '適用開始日は契約区画の開始日以降にしてください';
        end if;
      end if;
    end loop;
  end if;

  select * into v_result from public.apply_change_request(p_change_request_id, p_expected_row_version);

  if v_before.request_type = 'contract_create' and nullif(v_before.proposed_payload #>> '{contract,lease_term_type}', '') is not null then
    v_term_type := v_before.proposed_payload #>> '{contract,lease_term_type}';
    if v_term_type not in ('ordinary', 'fixed_term') then raise exception 'Invalid lease term type'; end if;
    if v_term_type = 'fixed_term' and not exists (select 1 from public.lease_contract where lease_contract_id = v_result.lease_contract_id and contract_end_date is not null) then raise exception 'Fixed term contracts require an end date'; end if;
    update public.lease_contract set lease_term_type = v_term_type where lease_contract_id = v_result.lease_contract_id;
  end if;

  if v_before.request_type in ('contract_update', 'contract_cancellation_review') then
    for v_operation in select value from jsonb_array_elements(v_before.proposed_payload -> 'operations') loop
      v_amount_field := v_operation ->> 'field_name';
      if v_operation ->> 'action' = 'set_field'
         and v_operation ->> 'entity_type' = 'lease_contract_unit'
         and v_amount_field in ('monthly_rent_amount', 'monthly_common_charge_amount') then
        v_effective_date := (v_operation ->> 'effective_date')::date;
        v_unit_id := (v_operation ->> 'entity_id')::uuid;
        v_new_amount := nullif(v_operation ->> 'value', '')::numeric;
        select * into v_old_term
        from public.lease_contract_unit_term
        where lease_contract_unit_id = v_unit_id
          and effective_from <= v_effective_date
          and (effective_to is null or effective_to >= v_effective_date)
        order by effective_from desc
        limit 1
        for update;
        if not found then raise exception '変更前の契約条件履歴が見つかりません'; end if;

        if v_old_term.effective_from = v_effective_date then
          update public.lease_contract_unit_term
             set monthly_rent_amount = case when v_amount_field = 'monthly_rent_amount' then v_new_amount else monthly_rent_amount end,
                 monthly_common_charge_amount = case when v_amount_field = 'monthly_common_charge_amount' then v_new_amount else monthly_common_charge_amount end,
                 effective_to = null, updated_at = now()
           where lease_contract_unit_term_id = v_old_term.lease_contract_unit_term_id;
        else
          update public.lease_contract_unit_term
             set effective_to = v_effective_date - 1, updated_at = now()
           where lease_contract_unit_term_id = v_old_term.lease_contract_unit_term_id;
          select * into v_unit from public.lease_contract_unit where lease_contract_unit_id = v_unit_id;
          insert into public.lease_contract_unit_term(
            lease_contract_unit_id, lease_contract_amendment_id, effective_from, effective_to,
            monthly_rent_amount, monthly_common_charge_amount, deposit_amount,
            security_deposit_amount, key_money_amount, renewal_fee_amount
          ) values (
            v_unit_id, null, v_effective_date, null,
            case when v_amount_field = 'monthly_rent_amount' then v_new_amount else v_old_term.monthly_rent_amount end,
            case when v_amount_field = 'monthly_common_charge_amount' then v_new_amount else v_old_term.monthly_common_charge_amount end,
            v_old_term.deposit_amount, v_old_term.security_deposit_amount,
            v_old_term.key_money_amount, v_old_term.renewal_fee_amount
          );
        end if;
      end if;
    end loop;
  end if;
  return v_result;
end;
$$;

create or replace function public.resolve_fixed_term_contract_end(
  p_change_request_id uuid,
  p_expected_request_row_version integer,
  p_expected_contract_row_version integer,
  p_action text,
  p_new_contract_start_date date default null,
  p_new_contract_end_date date default null,
  p_actual_end_date date default null,
  p_units jsonb default '[]'::jsonb,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  request_record public.change_request%rowtype;
  old_contract public.lease_contract%rowtype;
  new_contract public.lease_contract%rowtype;
  unit_payload jsonb;
  source_unit public.lease_contract_unit%rowtype;
  new_unit_id uuid;
begin
  if auth.uid() is null or not (select public.current_account_is_active())
     or (select public.current_account_role()) not in ('admin', 'user') then
    raise exception '定期賃貸借の終了処理は管理者またはマネージャーだけが実行できます';
  end if;
  if p_action not in ('recontract', 'move_out') then
    raise exception '再契約または退去を選択してください';
  end if;
  if nullif(btrim(p_reason), '') is null then raise exception '確認理由は必須です'; end if;

  select * into request_record from public.change_request request
  where request.change_request_id = p_change_request_id
    and request.request_type = 'fixed_term_contract_end'
    and request.row_version = p_expected_request_row_version
    and request.status in ('open', 'in_review', 'on_hold')
  for update;
  if not found then raise exception '定期賃貸借契約終了確認依頼が更新済みです'; end if;

  select * into old_contract from public.lease_contract contract
  where contract.lease_contract_id = request_record.lease_contract_id
    and contract.row_version = p_expected_contract_row_version
    and contract.lease_term_type = 'fixed_term'
  for update;
  if not found then raise exception '契約が更新済みか、定期賃貸借ではありません'; end if;

  if p_action = 'move_out' then
    if coalesce(p_actual_end_date, old_contract.contract_end_date) < old_contract.contract_start_date
       or coalesce(p_actual_end_date, old_contract.contract_end_date) > old_contract.contract_end_date then
      raise exception '実終了日は契約期間内で指定してください';
    end if;
    update public.lease_contract
    set actual_end_date = coalesce(p_actual_end_date, old_contract.contract_end_date),
        contract_status = case
          when coalesce(p_actual_end_date, old_contract.contract_end_date) <= current_date then 'terminated'
          else contract_status end
    where lease_contract_id = old_contract.lease_contract_id
    returning * into old_contract;
    perform private.complete_contract_deadline_request(
      p_change_request_id, p_expected_request_row_version,
      jsonb_build_object('action', 'move_out', 'actual_end_date', old_contract.actual_end_date, 'reason', btrim(p_reason))
    );
    perform private.sync_contract_deadline_change_requests_internal(current_date, old_contract.lease_contract_id);
    return jsonb_build_object('action', 'move_out', 'lease_contract_id', old_contract.lease_contract_id);
  end if;

  if p_new_contract_start_date is null or p_new_contract_end_date is null then
    raise exception '再契約の開始日と終了日は必須です';
  end if;
  if p_new_contract_start_date <= old_contract.contract_end_date then
    raise exception '再契約開始日は旧契約終了日の翌日以降にしてください';
  end if;
  if p_new_contract_end_date < p_new_contract_start_date then
    raise exception '再契約終了日は開始日以降にしてください';
  end if;
  if jsonb_typeof(coalesce(p_units, '[]'::jsonb)) <> 'array'
     or jsonb_array_length(coalesce(p_units, '[]'::jsonb)) = 0 then
    raise exception '再契約する区画と契約条件を1件以上確認してください';
  end if;
  if exists (
    select 1 from public.lease_contract successor
    where successor.renewed_from_contract_id = old_contract.lease_contract_id
      and successor.contract_status <> 'draft'
  ) then raise exception 'この契約には既に再契約が登録されています'; end if;

  insert into public.lease_contract(
    tenant_id, contract_status, contract_type, lease_term_type,
    contract_start_date, contract_end_date, renewed_from_contract_id,
    renewal_terms, payment_terms, notes, source_system
  ) values (
    old_contract.tenant_id,
    case when p_new_contract_start_date > current_date then 'scheduled' else 'active' end,
    old_contract.contract_type, 'fixed_term', p_new_contract_start_date,
    p_new_contract_end_date, old_contract.lease_contract_id,
    old_contract.renewal_terms, old_contract.payment_terms,
    concat_ws(E'\n', old_contract.notes, concat('再契約確認: ', btrim(p_reason))), 'manual'
  ) returning * into new_contract;
  insert into public.parking_contract_detail(lease_contract_id, property_id, parking_scope, main_lease_contract_id)
  select new_contract.lease_contract_id, detail.property_id, detail.parking_scope, detail.main_lease_contract_id from public.parking_contract_detail detail where detail.lease_contract_id = old_contract.lease_contract_id
  on conflict (lease_contract_id) do nothing;

  for unit_payload in select value from jsonb_array_elements(p_units)
  loop
    select * into source_unit from public.lease_contract_unit contract_unit
    where contract_unit.lease_contract_unit_id = nullif(unit_payload ->> 'source_lease_contract_unit_id', '')::uuid
      and contract_unit.lease_contract_id = old_contract.lease_contract_id;
    if not found then raise exception '旧契約に属さない区画が指定されています'; end if;

    insert into public.lease_contract_unit(
      lease_contract_id, unit_id, lease_start_date, lease_end_date,
      leased_area_sqm, monthly_rent_amount, monthly_common_charge_amount,
      deposit_amount, security_deposit_amount, key_money_amount, renewal_fee_amount
    ) values (
      new_contract.lease_contract_id, source_unit.unit_id,
      coalesce(nullif(unit_payload ->> 'lease_start_date', '')::date, p_new_contract_start_date),
      coalesce(nullif(unit_payload ->> 'lease_end_date', '')::date, p_new_contract_end_date),
      coalesce(nullif(unit_payload ->> 'leased_area_sqm', '')::numeric, source_unit.leased_area_sqm),
      coalesce(nullif(unit_payload ->> 'monthly_rent_amount', '')::numeric, source_unit.monthly_rent_amount),
      coalesce(nullif(unit_payload ->> 'monthly_common_charge_amount', '')::numeric, source_unit.monthly_common_charge_amount),
      coalesce(nullif(unit_payload ->> 'deposit_amount', '')::numeric, source_unit.deposit_amount),
      coalesce(nullif(unit_payload ->> 'security_deposit_amount', '')::numeric, source_unit.security_deposit_amount),
      coalesce(nullif(unit_payload ->> 'key_money_amount', '')::numeric, source_unit.key_money_amount),
      coalesce(nullif(unit_payload ->> 'renewal_fee_amount', '')::numeric, source_unit.renewal_fee_amount)
    ) returning lease_contract_unit_id into new_unit_id;

    insert into public.lease_contract_unit_term(
      lease_contract_unit_id, effective_from, effective_to,
      monthly_rent_amount, monthly_common_charge_amount, deposit_amount,
      security_deposit_amount, key_money_amount, renewal_fee_amount
    ) select
      new_unit_id, p_new_contract_start_date, p_new_contract_end_date,
      contract_unit.monthly_rent_amount, contract_unit.monthly_common_charge_amount,
      contract_unit.deposit_amount, contract_unit.security_deposit_amount,
      contract_unit.key_money_amount, contract_unit.renewal_fee_amount
    from public.lease_contract_unit contract_unit
    where contract_unit.lease_contract_unit_id = new_unit_id;
    insert into public.parking_space_assignment(lease_contract_unit_id, access_code, tenant_location_label, notes, source_file_name, source_sheet_name, source_row_number)
    select new_unit_id, assignment.access_code, assignment.tenant_location_label, assignment.notes, assignment.source_file_name, assignment.source_sheet_name, assignment.source_row_number from public.parking_space_assignment assignment where assignment.lease_contract_unit_id = source_unit.lease_contract_unit_id;
    insert into public.parking_vehicle_history(lease_contract_unit_id, vehicle_model, registration_number, chassis_number, effective_from, effective_to, source_notes)
    select new_unit_id, vehicle.vehicle_model, vehicle.registration_number, vehicle.chassis_number, p_new_contract_start_date, p_new_contract_end_date, vehicle.source_notes from public.parking_vehicle_history vehicle where vehicle.lease_contract_unit_id = source_unit.lease_contract_unit_id and vehicle.effective_from <= old_contract.contract_end_date and (vehicle.effective_to is null or vehicle.effective_to >= old_contract.contract_end_date) order by vehicle.effective_from desc limit 1;
    insert into public.parking_fee_history(parking_lease_contract_unit_id, parking_scope, main_lease_contract_unit_id, monthly_parking_fee, effective_from, effective_to, source_file_name, source_sheet_name, source_row_number)
    select new_unit_id, fee.parking_scope, fee.main_lease_contract_unit_id, fee.monthly_parking_fee, p_new_contract_start_date, p_new_contract_end_date, fee.source_file_name, fee.source_sheet_name, fee.source_row_number from public.parking_fee_history fee where fee.parking_lease_contract_unit_id = source_unit.lease_contract_unit_id and fee.effective_from <= old_contract.contract_end_date and (fee.effective_to is null or fee.effective_to >= old_contract.contract_end_date) order by fee.effective_from desc limit 1;
  end loop;

  perform private.complete_contract_deadline_request(
    p_change_request_id, p_expected_request_row_version,
    jsonb_build_object(
      'action', 'recontract', 'new_lease_contract_id', new_contract.lease_contract_id,
      'contract_start_date', p_new_contract_start_date,
      'contract_end_date', p_new_contract_end_date, 'reason', btrim(p_reason)
    )
  );
  perform private.sync_contract_deadline_change_requests_internal(current_date, old_contract.lease_contract_id);
  return jsonb_build_object(
    'action', 'recontract', 'old_lease_contract_id', old_contract.lease_contract_id,
    'new_lease_contract_id', new_contract.lease_contract_id
  );
end;
$$;
