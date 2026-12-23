-- Restore viewer as a distinct system role. It retains ordinary business access;
-- application and database administration remain restricted to admin.
alter table public.user_profiles
  drop constraint if exists ck_user_profiles_role,
  add constraint ck_user_profiles_role check (role in ('admin', 'user', 'viewer'));

comment on column public.user_profiles.role is
  'System role: admin manages the application and database settings; user and viewer use business features.';

do $migration$
declare
  v_definition text;
begin
  select pg_get_functiondef(p.oid)
    into v_definition
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname = 'save_user_account_settings'
     and p.proargtypes = '2950 2950 25 25 2951'::oidvector;

  if v_definition is null then
    raise exception 'save_user_account_settings(uuid, uuid, text, text, uuid[]) was not found';
  end if;

  v_definition := replace(
    v_definition,
    'p_role not in (''admin'', ''user'')',
    'p_role not in (''admin'', ''user'', ''viewer'')'
  );
  execute v_definition;
end;
$migration$;

-- Older viewer checks treated the role as read-only. Viewer now has ordinary
-- business access, so keep these business operations available as well.
do $migration$
declare
  v_function record;
  v_definition text;
begin
  for v_function in
    select p.oid, p.proname, pg_get_functiondef(p.oid) as definition
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname in ('rent_roll_reconciliation_report', 'require_revenue_posting_editor')
  loop
    v_definition := replace(v_function.definition, '(select public.current_account_role()) = ''viewer''', 'false');
    v_definition := replace(v_definition, 'role <> ''viewer''', 'role in (''admin'', ''user'', ''viewer'')');
    execute v_definition;
  end loop;
end;
$migration$;
