begin;

do $$
declare
  v_definition text;
  v_approval_gate text := 'record.approval_status in (''社長決裁済'', ''完了'')';
  v_gate_count integer;
begin
  if not exists (
    select 1 from public.appsuite_request_code_classification
     where appsuite_code = 'RCC' and action_type = 'contract_update' and is_enabled
  ) then raise exception 'RCC must route to the contract update workflow'; end if;

  select pg_get_functiondef('public.list_contract_approval_link_candidates(uuid)'::regprocedure)
    into v_definition;
  v_gate_count := (length(v_definition) - length(replace(v_definition, v_approval_gate, ''))) / length(v_approval_gate);
  if v_gate_count < 3 then
    raise exception 'Every contract approval candidate path must require an approved status';
  end if;

  if exists (
    select 1 from public.change_request
     where appsuite_code = 'RCC' and status not in ('applied', 'excluded')
       and (request_type <> 'contract_update' or classification_category <> 'change')
  ) then raise exception 'Active RCC requests must use the contract change route'; end if;
end $$;

select '1..1';
select 'ok 1 - RCC contract routing and approval gates are consistent';

rollback;
