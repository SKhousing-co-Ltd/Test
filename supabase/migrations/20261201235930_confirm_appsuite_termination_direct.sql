create or replace function public.confirm_appsuite_termination_request_direct(
  p_change_request_id uuid,
  p_expected_row_version integer,
  p_contract_selections jsonb,
  p_termination_date date,
  p_target_scope varchar
)
returns public.change_request
language plpgsql
security definer
set search_path = public
as $$
declare
  v_request public.change_request;
  v_appsuite_record_id uuid;
begin
  -- Reuse the existing request validation and workflow preparation, then finish
  -- the workflow in the same transaction so the contract update is atomic.
  v_request := public.complete_appsuite_termination_request_multi(
    p_change_request_id,
    p_expected_row_version,
    p_contract_selections,
    p_termination_date,
    p_target_scope
  );

  v_appsuite_record_id := v_request.source_appsuite_record_id;
  if v_appsuite_record_id is null then
    raise exception '解約依頼にAppSuite申請が紐付いていません';
  end if;

  perform public.complete_appsuite_termination_workflow(v_appsuite_record_id);

  select * into v_request
    from public.change_request
   where change_request_id = p_change_request_id;
  return v_request;
end;
$$;

revoke all on function public.confirm_appsuite_termination_request_direct(uuid, integer, jsonb, date, varchar) from public, anon;
grant execute on function public.confirm_appsuite_termination_request_direct(uuid, integer, jsonb, date, varchar) to authenticated;
