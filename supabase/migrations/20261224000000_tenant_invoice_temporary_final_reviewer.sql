-- Temporary test reviewer. Restore role-based resolution and distinct-stage validation after testing.
create or replace function public.tenant_invoice_final_reviewer_id()
returns uuid language sql stable security definer set search_path = '' as $$
  select 'c42cf83b-d4a3-4f7b-bef2-7bf61710ed28'::uuid;
$$;

do $$
declare
  function_sql text;
begin
  function_sql := pg_get_functiondef('public.submit_tenant_invoice_approval(uuid,date,date,text[])'::regprocedure);
  if function_sql not like '%if v_settings.first_reviewer_user_id = v_final then raise exception%' then
    raise exception 'Expected distinct reviewer validation was not found';
  end if;
  function_sql := regexp_replace(
    function_sql,
    'if v_settings\.first_reviewer_user_id = v_final then raise exception ''[^'']+''; end if;',
    '-- Temporary test: the same user may review both stages.'
  );
  execute function_sql;
end;
$$;
