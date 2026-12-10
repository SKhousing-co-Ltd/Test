-- 契約形態確認依頼に紐づく契約変更と依頼完了を同一トランザクションで行う。
create or replace function public.apply_change_request_contract_edit(
  p_change_request_id uuid,
  p_expected_request_row_version integer,
  p_lease_contract_unit_id uuid,
  p_expected_contract_row_version integer,
  p_expected_contract_unit_row_version integer,
  p_contract_changes jsonb,
  p_contract_unit_changes jsonb,
  p_term_changes jsonb,
  p_tenant_id uuid,
  p_unit_type text,
  p_expected_unit_row_version integer,
  p_reason text,
  p_as_of_date date default current_date
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  request_record public.change_request%rowtype;
  edit_result jsonb;
begin
  if auth.uid() is null
     or not (select public.current_account_is_active())
     or (select public.current_account_role()) not in ('admin', 'manager') then
    raise exception '契約編集は管理者またはマネージャーだけが実行できます';
  end if;

  select request.* into request_record
  from public.change_request request
  where request.change_request_id = p_change_request_id
    and request.request_type = 'contract_term_type_confirmation'
    and request.row_version = p_expected_request_row_version
    and request.status in ('open', 'in_review', 'on_hold')
  for update;
  if not found then
    raise exception '契約変更依頼が更新済みか、処理対象ではありません';
  end if;
  if request_record.lease_contract_id is null or not exists (
    select 1
    from public.lease_contract_unit contract_unit
    join public.unit_master unit on unit.unit_id = contract_unit.unit_id
    where contract_unit.lease_contract_unit_id = p_lease_contract_unit_id
      and contract_unit.lease_contract_id = request_record.lease_contract_id
      and unit.unit_type <> 'parking'
  ) then
    raise exception '選択した区画は対応依頼の契約に紐づいていません';
  end if;

  edit_result := public.apply_rent_roll_contract_edit_with_terms_and_identity(
    p_lease_contract_unit_id,
    p_expected_contract_row_version,
    p_expected_contract_unit_row_version,
    p_contract_changes,
    p_contract_unit_changes,
    p_term_changes,
    p_tenant_id,
    p_unit_type,
    p_expected_unit_row_version,
    p_reason,
    p_as_of_date
  );

  perform private.complete_contract_deadline_request(
    p_change_request_id,
    p_expected_request_row_version,
    jsonb_build_object(
      'action', 'contract_record_edit',
      'reason', btrim(p_reason),
      'edit_result', edit_result
    )
  );

  return edit_result;
end;
$$;

revoke all on function public.apply_change_request_contract_edit(
  uuid, integer, uuid, integer, integer, jsonb, jsonb, jsonb, uuid, text, integer, text, date
) from public, anon, authenticated;
grant execute on function public.apply_change_request_contract_edit(
  uuid, integer, uuid, integer, integer, jsonb, jsonb, jsonb, uuid, text, integer, text, date
) to authenticated;
