-- Keep historical main leases available when their term overlaps the parking lease.
create or replace view public.parking_main_contract_candidate_for_period
with (security_invoker = true)
as
select
  unit.property_id,
  contract.lease_contract_id,
  contract.tenant_id,
  tenant.tenant_name,
  contract.contract_start_date,
  contract.contract_end_date,
  contract.contract_status,
  string_agg(
    distinct coalesce(unit.floor_label || ' ', '') || unit.unit_code,
    ', ' order by coalesce(unit.floor_label || ' ', '') || unit.unit_code
  ) as unit_labels
from public.lease_contract contract
join public.tenant_master tenant on tenant.tenant_id = contract.tenant_id
join public.lease_contract_unit contract_unit on contract_unit.lease_contract_id = contract.lease_contract_id
join public.unit_master unit on unit.unit_id = contract_unit.unit_id and unit.unit_type <> 'parking'
where contract.contract_status in ('active', 'terminated', 'expired')
group by unit.property_id, contract.lease_contract_id, contract.tenant_id, tenant.tenant_name,
  contract.contract_start_date, contract.contract_end_date, contract.contract_status;

grant select on public.parking_main_contract_candidate_for_period to authenticated;

do $migration$
declare
  v_function_definition text;
  v_candidate_relation constant text := 'from public.parking_main_contract_candidate candidate';
  v_replacement_relation constant text := 'from public.parking_main_contract_candidate_for_period candidate';
  v_contract_match constant text := 'and candidate.lease_contract_id = p_main_lease_contract_id';
  v_replacement_match constant text := $predicate$and candidate.lease_contract_id = p_main_lease_contract_id
        and (candidate.contract_start_date is null or p_contract_end_date is null or candidate.contract_start_date <= p_contract_end_date)
        and (candidate.contract_end_date is null or p_contract_start_date is null or candidate.contract_end_date >= p_contract_start_date)$predicate$;
begin
  select pg_get_functiondef(
    'public.update_parking_registration_without_fee(uuid,uuid,uuid,text,integer,integer,integer,integer,uuid,text,uuid,date,date,text,text,text,text,text,date,date)'::regprocedure
  ) into v_function_definition;

  if v_function_definition is null
     or position(v_candidate_relation in v_function_definition) = 0
     or position(v_contract_match in v_function_definition) = 0 then
    raise exception 'Expected parking main-contract validation was not found';
  end if;

  v_function_definition := replace(v_function_definition, v_candidate_relation, v_replacement_relation);
  v_function_definition := replace(v_function_definition, v_contract_match, v_replacement_match);
  execute v_function_definition;
end;
$migration$;

notify pgrst, 'reload schema';
