-- Keep excluded AppSuite requests available for deliberate manual contract linking.
-- Patch the current candidate RPC definition so newer candidate branches are preserved.
do $migration$
declare
  v_function_definition text;
  v_original_predicate constant text := 'and record.workflow_processed_at is null';
  v_replacement_predicate constant text := $predicate$and (
         record.workflow_processed_at is null
         or exists (
           select 1
             from public.change_request excluded_request
            where excluded_request.source_appsuite_record_id = record.appsuite_record_id
              and excluded_request.status = 'excluded'
              and excluded_request.lease_contract_id is null
         )
       )$predicate$;
begin
  select pg_get_functiondef('public.list_contract_approval_link_candidates_v3(uuid)'::regprocedure)
    into v_function_definition;

  if v_function_definition is null
     or position(v_original_predicate in v_function_definition) = 0 then
    raise exception 'Expected processed-record filter was not found in list_contract_approval_link_candidates_v3';
  end if;

  execute replace(v_function_definition, v_original_predicate, v_replacement_predicate);
end;
$migration$;

notify pgrst, 'reload schema';
