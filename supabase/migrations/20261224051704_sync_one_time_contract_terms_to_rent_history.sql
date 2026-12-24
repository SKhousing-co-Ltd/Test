-- Keep the first rent-history period aligned when a contract or unit start
-- date is moved later through the rent-roll contract editor.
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
  updated_contract_record public.lease_contract%rowtype;
  updated_contract_unit_record public.lease_contract_unit%rowtype;
  term_record public.lease_contract_unit_term%rowtype;
  term_after_record public.lease_contract_unit_term%rowtype;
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
  old_effective_start date;
  new_effective_start date;
  rent_schedule_before jsonb;
  rent_schedule_after jsonb;
  rent_history_adjusted boolean := false;
  term_before_values jsonb;
  term_end_before_split date;
  one_time_terms_changed boolean := false;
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

  old_effective_start := coalesce(contract_unit_record.lease_start_date, contract_record.contract_start_date);
  select coalesce(jsonb_agg(to_jsonb(term) order by term.effective_from), '[]'::jsonb)
    into rent_schedule_before
    from public.lease_contract_unit_term term
   where term.lease_contract_unit_id = p_lease_contract_unit_id;

  select tenant.tenant_name, asset.asset_name,
         concat_ws(' ', unit.floor_label, coalesce(unit.unit_name, unit.unit_code))
  into tenant_name_value, property_name_value, unit_label_value
  from public.tenant_master tenant
  join public.unit_master unit on unit.unit_id = contract_unit_record.unit_id
  join public.asset_master asset on asset.asset_id = unit.property_id
  where tenant.tenant_id = contract_record.tenant_id;

  -- Apply explicit unit changes before contract changes. Contract date updates
  -- can trigger synchronization to units whose dates still match old dates.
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
        'entity_id', contract_record.lease_contract_id,
        'field_name', field_name_value, 'value', proposed_value
      ));
    end if;
  end loop;
  if jsonb_array_length(operations) = 0 then raise exception '変更された項目がありません'; end if;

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
    ), '{}'::jsonb, contract_record.lease_contract_id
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

  -- A later lease start makes any earlier rent period invalid. Rebase the
  -- period that contains the new start and remove fully obsolete periods.
  select unit_row.* into updated_contract_unit_record
    from public.lease_contract_unit unit_row
   where unit_row.lease_contract_unit_id = p_lease_contract_unit_id;
  select contract_row.* into updated_contract_record
    from public.lease_contract contract_row
   where contract_row.lease_contract_id = updated_contract_unit_record.lease_contract_id;
  new_effective_start := coalesce(
    updated_contract_unit_record.lease_start_date,
    updated_contract_record.contract_start_date
  );

  one_time_terms_changed :=
    (contract_unit_record.deposit_amount is distinct from updated_contract_unit_record.deposit_amount)
    or (contract_unit_record.security_deposit_amount is distinct from updated_contract_unit_record.security_deposit_amount)
    or (contract_unit_record.key_money_amount is distinct from updated_contract_unit_record.key_money_amount)
    or (contract_unit_record.renewal_fee_amount is distinct from updated_contract_unit_record.renewal_fee_amount);

  if one_time_terms_changed then
    select term.* into term_record
      from public.lease_contract_unit_term term
     where term.lease_contract_unit_id = p_lease_contract_unit_id
       and term.effective_from <= p_as_of_date
       and (term.effective_to is null or term.effective_to >= p_as_of_date)
     order by term.effective_from desc
     limit 1
     for update;
    if found then
      if term_record.lease_contract_amendment_id is not null then
        raise exception '適用中の覚書に紐づく契約条件は、覚書側の手続きで変更してください';
      end if;
      term_before_values := jsonb_build_object(
        'effective_from', term_record.effective_from,
        'effective_to', term_record.effective_to,
        'monthly_rent_amount', term_record.monthly_rent_amount,
        'monthly_common_charge_amount', term_record.monthly_common_charge_amount,
        'deposit_amount', term_record.deposit_amount,
        'security_deposit_amount', term_record.security_deposit_amount,
        'key_money_amount', term_record.key_money_amount,
        'renewal_fee_amount', term_record.renewal_fee_amount
      );
      term_end_before_split := term_record.effective_to;

      if term_record.effective_from < p_as_of_date then
        update public.lease_contract_unit_term
           set effective_to = p_as_of_date - 1, updated_at = now()
         where lease_contract_unit_term_id = term_record.lease_contract_unit_term_id;
        insert into public.lease_contract_unit_term (
          lease_contract_unit_id, lease_contract_amendment_id,
          effective_from, effective_to, monthly_rent_amount,
          monthly_common_charge_amount, deposit_amount,
          security_deposit_amount, key_money_amount, renewal_fee_amount
        ) values (
          p_lease_contract_unit_id, null, p_as_of_date, term_end_before_split,
          term_record.monthly_rent_amount, term_record.monthly_common_charge_amount,
          updated_contract_unit_record.deposit_amount,
          updated_contract_unit_record.security_deposit_amount,
          updated_contract_unit_record.key_money_amount,
          updated_contract_unit_record.renewal_fee_amount
        ) returning * into term_after_record;
      else
        update public.lease_contract_unit_term
           set deposit_amount = updated_contract_unit_record.deposit_amount,
               security_deposit_amount = updated_contract_unit_record.security_deposit_amount,
               key_money_amount = updated_contract_unit_record.key_money_amount,
               renewal_fee_amount = updated_contract_unit_record.renewal_fee_amount,
               updated_at = now()
         where lease_contract_unit_term_id = term_record.lease_contract_unit_term_id
         returning * into term_after_record;
      end if;

      insert into public.lease_contract_unit_rent_change_log (
        lease_contract_unit_id, change_request_id, effective_from, change_action,
        before_values, after_values, reason, changed_by
      ) values (
        p_lease_contract_unit_id, request_record.change_request_id, p_as_of_date,
        'revised', term_before_values,
        jsonb_build_object(
          'effective_from', term_after_record.effective_from,
          'effective_to', term_after_record.effective_to,
          'monthly_rent_amount', term_after_record.monthly_rent_amount,
          'monthly_common_charge_amount', term_after_record.monthly_common_charge_amount,
          'deposit_amount', term_after_record.deposit_amount,
          'security_deposit_amount', term_after_record.security_deposit_amount,
          'key_money_amount', term_after_record.key_money_amount,
          'renewal_fee_amount', term_after_record.renewal_fee_amount
        ), concat(btrim(p_reason), '｜契約条件変更に伴う賃料履歴補正'), auth.uid()
      );
    end if;

    -- Carry the revised non-monthly contract terms into later rent schedule
    -- rows that are not controlled by an amendment.
    for term_record in
      select term.* from public.lease_contract_unit_term term
       where term.lease_contract_unit_id = p_lease_contract_unit_id
         and term.effective_from > p_as_of_date
         and term.lease_contract_amendment_id is null
         and (
           term.deposit_amount is distinct from updated_contract_unit_record.deposit_amount
           or term.security_deposit_amount is distinct from updated_contract_unit_record.security_deposit_amount
           or term.key_money_amount is distinct from updated_contract_unit_record.key_money_amount
           or term.renewal_fee_amount is distinct from updated_contract_unit_record.renewal_fee_amount
         )
       order by term.effective_from
       for update
    loop
      term_before_values := jsonb_build_object(
        'effective_from', term_record.effective_from,
        'effective_to', term_record.effective_to,
        'monthly_rent_amount', term_record.monthly_rent_amount,
        'monthly_common_charge_amount', term_record.monthly_common_charge_amount,
        'deposit_amount', term_record.deposit_amount,
        'security_deposit_amount', term_record.security_deposit_amount,
        'key_money_amount', term_record.key_money_amount,
        'renewal_fee_amount', term_record.renewal_fee_amount
      );
      update public.lease_contract_unit_term
         set deposit_amount = updated_contract_unit_record.deposit_amount,
             security_deposit_amount = updated_contract_unit_record.security_deposit_amount,
             key_money_amount = updated_contract_unit_record.key_money_amount,
             renewal_fee_amount = updated_contract_unit_record.renewal_fee_amount,
             updated_at = now()
       where lease_contract_unit_term_id = term_record.lease_contract_unit_term_id;
      insert into public.lease_contract_unit_rent_change_log (
        lease_contract_unit_id, change_request_id, effective_from, change_action,
        before_values, after_values, reason, changed_by
      ) values (
        p_lease_contract_unit_id, request_record.change_request_id,
        term_record.effective_from, 'revised', term_before_values,
        jsonb_build_object(
          'effective_from', term_record.effective_from,
          'effective_to', term_record.effective_to,
          'monthly_rent_amount', term_record.monthly_rent_amount,
          'monthly_common_charge_amount', term_record.monthly_common_charge_amount,
          'deposit_amount', updated_contract_unit_record.deposit_amount,
          'security_deposit_amount', updated_contract_unit_record.security_deposit_amount,
          'key_money_amount', updated_contract_unit_record.key_money_amount,
          'renewal_fee_amount', updated_contract_unit_record.renewal_fee_amount
        ), concat(btrim(p_reason), '｜契約条件変更に伴う賃料履歴補正'), auth.uid()
      );
    end loop;
    rent_history_adjusted := true;
  end if;

  if new_effective_start is not null
     and old_effective_start is not null
     and new_effective_start > old_effective_start
     and exists (
       select 1 from public.lease_contract_unit_term term
        where term.lease_contract_unit_id = p_lease_contract_unit_id
     ) then
    if not exists (
      select 1 from public.lease_contract_unit_term term
       where term.lease_contract_unit_id = p_lease_contract_unit_id
         and term.effective_from <= new_effective_start
         and (term.effective_to is null or term.effective_to >= new_effective_start)
    ) then
      raise exception '新しい区画利用開始日に適用される賃料履歴がありません。賃料履歴を確認してください';
    end if;

    if exists (
      select 1 from public.lease_contract_unit_term term
       where term.lease_contract_unit_id = p_lease_contract_unit_id
         and term.effective_from < new_effective_start
         and (term.effective_to is null or term.effective_to >= new_effective_start)
         and term.lease_contract_amendment_id is not null
    ) or exists (
      select 1 from public.lease_contract_unit_term term
       where term.lease_contract_unit_id = p_lease_contract_unit_id
         and term.effective_to < new_effective_start
         and term.lease_contract_amendment_id is not null
    ) then
      raise exception '覚書に紐づく賃料履歴が新しい区画利用開始日より前にあります。覚書側の手続きで確認してください';
    end if;

    for term_record in
      select term.* from public.lease_contract_unit_term term
       where term.lease_contract_unit_id = p_lease_contract_unit_id
         and term.effective_to < new_effective_start
       order by term.effective_from desc
       for update
    loop
      term_before_values := jsonb_build_object(
        'effective_from', term_record.effective_from,
        'effective_to', term_record.effective_to,
        'monthly_rent_amount', term_record.monthly_rent_amount,
        'monthly_common_charge_amount', term_record.monthly_common_charge_amount
      );
      delete from public.lease_contract_unit_term
       where lease_contract_unit_term_id = term_record.lease_contract_unit_term_id;
      insert into public.lease_contract_unit_rent_change_log (
        lease_contract_unit_id, change_request_id, effective_from, change_action,
        before_values, after_values, reason, changed_by
      ) values (
        p_lease_contract_unit_id, request_record.change_request_id,
        term_record.effective_from, 'cancelled', term_before_values, null,
        concat(btrim(p_reason), '｜区画利用開始日変更に伴う期間補正'), auth.uid()
      );
      rent_history_adjusted := true;
    end loop;

    select term.* into term_record
      from public.lease_contract_unit_term term
     where term.lease_contract_unit_id = p_lease_contract_unit_id
       and term.effective_from < new_effective_start
       and (term.effective_to is null or term.effective_to >= new_effective_start)
     for update;
    if found then
      term_before_values := jsonb_build_object(
        'effective_from', term_record.effective_from,
        'effective_to', term_record.effective_to,
        'monthly_rent_amount', term_record.monthly_rent_amount,
        'monthly_common_charge_amount', term_record.monthly_common_charge_amount
      );
      update public.lease_contract_unit_term
         set effective_from = new_effective_start, updated_at = now()
       where lease_contract_unit_term_id = term_record.lease_contract_unit_term_id;
      insert into public.lease_contract_unit_rent_change_log (
        lease_contract_unit_id, change_request_id, effective_from, change_action,
        before_values, after_values, reason, changed_by
      ) values (
        p_lease_contract_unit_id, request_record.change_request_id,
        new_effective_start, 'revised', term_before_values,
        jsonb_build_object(
          'effective_from', new_effective_start,
          'effective_to', term_record.effective_to,
          'monthly_rent_amount', term_record.monthly_rent_amount,
          'monthly_common_charge_amount', term_record.monthly_common_charge_amount
        ), concat(btrim(p_reason), '｜区画利用開始日変更に伴う期間補正'), auth.uid()
      );
      rent_history_adjusted := true;
    end if;
  end if;

  if rent_history_adjusted then
    select coalesce(jsonb_agg(to_jsonb(term) order by term.effective_from), '[]'::jsonb)
      into rent_schedule_after
      from public.lease_contract_unit_term term
     where term.lease_contract_unit_id = p_lease_contract_unit_id;
    update public.change_request
       set proposed_payload = coalesce(proposed_payload, '{}'::jsonb) || jsonb_build_object(
         'rent_history_alignment', jsonb_build_object(
           'previous_lease_start_date', old_effective_start,
           'new_lease_start_date', new_effective_start,
           'before_schedule', rent_schedule_before,
           'after_schedule', rent_schedule_after
         )
       ), updated_by = auth.uid(), updated_at = now()
     where change_request_id = request_record.change_request_id;
    insert into public.change_request_item (
      change_request_id, entity_type, entity_id, field_name,
      current_value, proposed_value, validation_status, validation_message
    ) values (
      request_record.change_request_id, 'lease_contract_unit', p_lease_contract_unit_id,
      'rent_history_alignment', rent_schedule_before, rent_schedule_after,
      'valid', '区画利用開始日の変更に合わせて賃料履歴を補正しました'
    );
  end if;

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
