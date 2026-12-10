-- Preserve an existing contract end date when changing the lease term to ordinary.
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
      and contract.contract_type is distinct from 'parking'
    for update of contract;
  else
    select contract.* into contract_record
    from public.lease_contract_unit contract_unit
    join public.lease_contract contract on contract.lease_contract_id = contract_unit.lease_contract_id
    where contract_unit.lease_contract_unit_id = p_lease_contract_unit_id
      and contract.row_version = p_expected_contract_row_version
      and contract.contract_type is distinct from 'parking'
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
$function$
