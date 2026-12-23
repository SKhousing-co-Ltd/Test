-- Complete a new-contract request when no contract should be created.
-- Keep the approval inventory, request status, and contract workflow queue in sync.
create or replace function public.complete_contract_create_without_link(
  p_change_request_id uuid,
  p_expected_row_version integer,
  p_note text
)
returns public.change_request
language plpgsql
security definer
set search_path = public
as $$
declare
  v_request public.change_request;
  v_source public.appsuite_record;
  v_previous_status varchar(20);
begin
  if not public.current_account_is_active()
     or public.current_account_role() not in ('admin', 'manager', 'staff') then
    raise exception 'Active operator account required';
  end if;
  if nullif(btrim(p_note), '') is null then
    raise exception 'A reason is required';
  end if;

  select * into v_request
    from public.change_request
   where change_request_id = p_change_request_id
   for update;
  if not found
     or v_request.request_type <> 'contract_create'
     or v_request.source_type <> 'desknets'
     or v_request.row_version <> p_expected_row_version
     or v_request.status not in ('draft', 'open', 'in_review', 'on_hold', 'resolved') then
    raise exception 'An editable new-contract request with the expected version is required';
  end if;
  v_previous_status := v_request.status;
  if v_request.source_appsuite_record_id is null then
    raise exception 'The request has no source approval';
  end if;

  select * into v_source
    from public.appsuite_record
   where appsuite_record_id = v_request.source_appsuite_record_id
   for update;
  if not found or v_source.is_cancelled then
    raise exception 'The source approval is unavailable or cancelled';
  end if;
  if v_request.lease_contract_id is not null
     or exists (
       select 1 from public.workflow_contract_link link
        where link.appsuite_record_id = v_source.appsuite_record_id
     )
     or exists (
       select 1 from public.workflow_historical_contract_link link
        where link.appsuite_record_id = v_source.appsuite_record_id
     ) then
    raise exception 'A linked approval cannot be completed without a contract';
  end if;

  update public.change_request
     set status = 'excluded',
         resolved_at = null,
         resolved_by = null
   where change_request_id = p_change_request_id
  returning * into v_request;

  insert into public.approval_inventory_review (
    appsuite_record_id, status, reviewed_by, reviewed_at
  ) values (
    v_source.appsuite_record_id, 'not_needed', auth.uid(), now()
  )
  on conflict (appsuite_record_id) do update
    set status = excluded.status,
        reviewed_by = excluded.reviewed_by,
        reviewed_at = excluded.reviewed_at;

  update public.appsuite_record
     set workflow_completed_at = coalesce(workflow_completed_at, now()),
         workflow_completed_by = coalesce(workflow_completed_by, auth.uid()),
         workflow_processed_at = coalesce(workflow_processed_at, now()),
         workflow_processed_reason = 'no_contract_required'
   where appsuite_record_id = v_source.appsuite_record_id;

  insert into public.change_request_action_log (
    change_request_id, action_type, previous_status, next_status, details, performed_by
  ) values (
    v_request.change_request_id, 'excluded', v_previous_status, 'excluded',
    jsonb_build_object('disposition', 'no_contract_required', 'note', btrim(p_note)), auth.uid()
  );

  return v_request;
end;
$$;

revoke all on function public.complete_contract_create_without_link(uuid, integer, text) from public, anon;
grant execute on function public.complete_contract_create_without_link(uuid, integer, text) to authenticated;
