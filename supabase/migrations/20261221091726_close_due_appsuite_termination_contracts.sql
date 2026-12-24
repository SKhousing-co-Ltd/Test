create or replace function public.sync_due_appsuite_termination_contract_statuses()
returns integer
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_updated_count integer;
  v_today_jst date := (now() at time zone 'Asia/Tokyo')::date;
begin
  with due_contracts as (
    select distinct coalesce(
      nullif(selection.value ->> 'lease_contract_id', '')::uuid,
      workflow.lease_contract_id
    ) as lease_contract_id
    from public.appsuite_termination_workflow as workflow
    join public.change_request as request
      on request.change_request_id = workflow.change_request_id
     and request.request_type = 'contract_terminate'
     and request.status = 'applied'
    cross join lateral jsonb_array_elements(
      case
        when jsonb_typeof(workflow.contract_selections) = 'array'
         and workflow.contract_selections <> '[]'::jsonb
          then workflow.contract_selections
        else jsonb_build_array(jsonb_build_object('lease_contract_id', workflow.lease_contract_id))
      end
    ) as selection(value)
    where workflow.status = 'completed'
      and workflow.target_scope = 'contract'
      and workflow.termination_date <= v_today_jst
  )
  update public.lease_contract as contract
     set contract_status = 'terminated',
         updated_at = now()
    from due_contracts
   where contract.lease_contract_id = due_contracts.lease_contract_id
     and contract.contract_status in ('active', 'scheduled');

  get diagnostics v_updated_count = row_count;
  return v_updated_count;
end;
$function$;

revoke all on function public.sync_due_appsuite_termination_contract_statuses() from public, anon, authenticated;
grant execute on function public.sync_due_appsuite_termination_contract_statuses() to postgres, service_role;

select cron.schedule(
  'sync-due-appsuite-termination-contract-statuses',
  '0 * * * *',
  'select public.sync_due_appsuite_termination_contract_statuses();'
);
