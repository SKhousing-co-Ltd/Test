-- Apply contract-unit edits before contract date edits. Updating the contract
-- dates fires sync_contract_dates_to_default_units, which can otherwise change
-- a unit date before apply_change_request reaches its explicit unit operation.
create or replace function private.apply_rent_roll_contract_edit(
  p_lease_contract_unit_id uuid,
  p_expected_contract_row_version integer,
  p_expected_contract_unit_row_version integer,
  p_contract_changes jsonb,
  p_contract_unit_changes jsonb,
  p_reason text,
  p_as_of_date date default current_date
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, private
as $$
declare
  contract_record public.lease_contract%rowtype;
  contract_unit_record public.lease_contract_unit%rowtype;
  tenant_name_value text;
  property_name_value text;
  unit_label_value text;
  field_name_value text;
  current_value jsonb;
  proposed_value jsonb;
  operations jsonb := '[]'::jsonb;
  request_record public.change_request%rowtype;
  resolved_record public.change_request%rowtype;
  item_order integer := 0;
begin
  if auth.uid() is null
     or not (select public.current_account_is_active())
     or (select public.current_account_role()) not in ('admin', 'manager') then
    raise exception '契約編集は管理者またはマネージャーだけが実行できます';
  end if;
  if p_lease_contract_unit_id is null or p_as_of_date is null then
    raise exception '契約区画IDと基準日は必須です';
  end if;
  if jsonb_typeof(coalesce(p_contract_changes, '{}'::jsonb)) <> 'object'
     or jsonb_typeof(coalesce(p_contract_unit_changes, '{}'::jsonb)) <> 'object' then
    raise exception '変更内容はJSONオブジェクトで指定してください';
  end if;
  if nullif(btrim(p_reason), '') is null then
    raise exception '変更理由を入力してください';
  end if;

  select contract.* into contract_record
  from public.lease_contract_unit contract_unit
  join public.lease_contract contract on contract.lease_contract_id = contract_unit.lease_contract_id
  join public.unit_master unit on unit.unit_id = contract_unit.unit_id
  where contract_unit.lease_contract_unit_id = p_lease_contract_unit_id
    and unit.unit_type <> 'parking'
  for update of contract;
  if not found then raise exception '対象の主契約が見つかりません'; end if;

  select contract_unit.* into contract_unit_record
  from public.lease_contract_unit contract_unit
  where contract_unit.lease_contract_unit_id = p_lease_contract_unit_id
    and contract_unit.lease_contract_id = contract_record.lease_contract_id
  for update;

  if contract_record.row_version <> p_expected_contract_row_version
     or contract_unit_record.row_version <> p_expected_contract_unit_row_version then
    raise exception '契約情報が別の操作で更新されました。再読み込みして確認してください';
  end if;

  select tenant.tenant_name, asset.asset_name,
         concat_ws(' ', unit.floor_label, coalesce(unit.unit_name, unit.unit_code))
  into tenant_name_value, property_name_value, unit_label_value
  from public.tenant_master tenant
  join public.unit_master unit on unit.unit_id = contract_unit_record.unit_id
  join public.asset_master asset on asset.asset_id = unit.property_id
  where tenant.tenant_id = contract_record.tenant_id;

  -- Put contract-unit operations first. The contract date trigger then sees
  -- the explicitly selected unit dates and preserves those values.
  for field_name_value in select jsonb_object_keys(coalesce(p_contract_unit_changes, '{}'::jsonb))
  loop
    if field_name_value not in (
      'leased_area_sqm', 'monthly_rent_amount', 'monthly_common_charge_amount',
      'deposit_amount', 'security_deposit_amount', 'key_money_amount',
      'renewal_fee_amount', 'lease_start_date', 'lease_end_date'
    ) then raise exception '変更できない契約区画項目です: %', field_name_value; end if;
    current_value := to_jsonb(contract_unit_record) -> field_name_value;
    proposed_value := p_contract_unit_changes -> field_name_value;
    if current_value is distinct from proposed_value then
      operations := operations || jsonb_build_array(jsonb_build_object(
        'action', 'set_field', 'entity_type', 'lease_contract_unit',
        'entity_id', contract_unit_record.lease_contract_unit_id,
        'field_name', field_name_value, 'value', proposed_value
      ));
    end if;
  end loop;

  for field_name_value in select jsonb_object_keys(coalesce(p_contract_changes, '{}'::jsonb))
  loop
    if field_name_value not in (
      'contract_type', 'contract_start_date', 'contract_end_date',
      'renewal_terms', 'payment_terms', 'notes'
    ) then raise exception '変更できない契約項目です: %', field_name_value; end if;
    current_value := to_jsonb(contract_record) -> field_name_value;
    proposed_value := p_contract_changes -> field_name_value;
    if current_value is distinct from proposed_value then
      operations := operations || jsonb_build_array(jsonb_build_object(
        'action', 'set_field', 'entity_type', 'lease_contract',
        'field_name', field_name_value, 'value', proposed_value
      ));
    end if;
  end loop;

  if jsonb_array_length(operations) = 0 then
    raise exception '変更された項目がありません';
  end if;

  insert into public.change_request (
    source_type, source_record_key, request_type, status, title, summary,
    source_payload, proposed_payload, lease_contract_id
  ) values (
    'manual', concat('rent-roll-edit:', p_lease_contract_unit_id, ':', gen_random_uuid()),
    'contract_update', 'open',
    concat('レントロール契約修正: ', property_name_value, ' ', unit_label_value),
    concat(tenant_name_value, '｜', btrim(p_reason)),
    jsonb_build_object(
      'origin', 'rent_roll_contract_modal', 'as_of_date', p_as_of_date,
      'lease_contract_unit_id', p_lease_contract_unit_id,
      'expected_contract_row_version', p_expected_contract_row_version,
      'expected_contract_unit_row_version', p_expected_contract_unit_row_version,
      'reason', btrim(p_reason)
    ),
    '{}'::jsonb,
    contract_record.lease_contract_id
  ) returning * into request_record;

  for proposed_value in select value from jsonb_array_elements(operations)
  loop
    item_order := item_order + 1;
    current_value := case
      when proposed_value ->> 'entity_type' = 'lease_contract'
        then to_jsonb(contract_record) -> (proposed_value ->> 'field_name')
      else to_jsonb(contract_unit_record) -> (proposed_value ->> 'field_name')
    end;
    insert into public.change_request_item (
      change_request_id, entity_type, entity_id, field_name,
      current_value, proposed_value, validation_status, validation_message, sort_order
    ) values (
      request_record.change_request_id,
      proposed_value ->> 'entity_type',
      case when proposed_value ->> 'entity_type' = 'lease_contract'
        then contract_record.lease_contract_id else contract_unit_record.lease_contract_unit_id end,
      proposed_value ->> 'field_name', current_value, proposed_value -> 'value',
      'valid', 'レントロール画面で変更前後を確認済み', item_order
    );
  end loop;

  select * into request_record from public.save_contract_update_draft(
    request_record.change_request_id, request_record.row_version,
    contract_record.lease_contract_id, operations, null
  );
  select * into resolved_record from public.resolve_change_request(
    request_record.change_request_id, request_record.row_version,
    jsonb_build_object('reason', btrim(p_reason), 'confirmed_in', 'rent_roll_contract_modal')
  );
  select * into request_record from public.apply_change_request(
    resolved_record.change_request_id, resolved_record.row_version
  );

  return jsonb_build_object(
    'change_request_id', request_record.change_request_id,
    'status', request_record.status,
    'detail', public.contract_detail_for_audit(p_lease_contract_unit_id, p_as_of_date)
  );
end;
$$;

revoke all on function private.apply_rent_roll_contract_edit(uuid, integer, integer, jsonb, jsonb, text, date)
  from public, anon;
grant execute on function private.apply_rent_roll_contract_edit(uuid, integer, integer, jsonb, jsonb, text, date)
  to authenticated;
