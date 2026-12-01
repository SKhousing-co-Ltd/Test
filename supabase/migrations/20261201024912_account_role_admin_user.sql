-- Collapse system roles to admin/user. Departments and business roles remain separate concerns.
do $migration$
declare
  v_constraint record;
begin
  for v_constraint in
    select conname
      from pg_constraint
     where conrelid = 'public.user_profiles'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) ilike '%role%'
  loop
    execute format('alter table public.user_profiles drop constraint %I', v_constraint.conname);
  end loop;
end;
$migration$;

update public.user_profiles
   set role = case when role = 'admin' then 'admin' else 'user' end;

alter table public.user_profiles
  alter column role set default 'user',
  add constraint ck_user_profiles_role check (role in ('admin', 'user'));

comment on column public.user_profiles.role is 'システム権限。admin はシステム管理者、user は一般利用者。業務上の役割・所属部署は別管理。';

-- Rewrite deployed database permission checks and policies to the two system roles.
-- Manager/staff/viewer checks become general user checks. AppSuite routing administration
-- remains admin-only, and assigned users retain the per-request ownership restriction.
do $migration$
declare
  v_function record;
  v_definition text;
  v_policy record;
  v_using text;
  v_check text;
  v_sql text;
begin
  for v_function in
    select candidate.oid, candidate.proname, candidate.prokind, candidate.definition
      from (
        select p.oid, p.proname, p.prokind,
               case when p.prokind in ('f', 'p', 'w') then pg_get_functiondef(p.oid) end as definition
          from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public'
      ) candidate
     where candidate.prokind in ('f', 'p', 'w')
       and (candidate.definition ilike '%current_account_role%'
         or candidate.definition ilike '%user_profiles%')
       and candidate.definition ~* '''(manager|staff|viewer)'''
  loop
    v_definition := replace(v_function.definition, '''manager''', '''user''');
    v_definition := replace(v_definition, '''staff''', '''user''');
    v_definition := replace(v_definition, '''viewer''', '''user''');

    if v_function.proname = 'guard_support_request_v2_write' then
      -- Keep non-admin users limited to assigned requests while removing the old staff role.
      v_definition := replace(v_definition,
        'current_account_role() in (''admin'', ''user'')',
        'current_account_role() = ''admin''');
    elsif v_function.definition ilike '%assigned_to%'
       or v_function.proname in (
      'assign_support_request',
      'save_appsuite_request_assignment',
      'save_appsuite_request_code_classification'
    ) then
      v_definition := replace(v_definition,
        'current_account_role() not in (''admin'', ''user'')',
        'current_account_role() <> ''admin''');
    end if;

    execute v_definition;
  end loop;

  for v_policy in
    select schemaname, tablename, policyname, qual, with_check
      from pg_policies
     where schemaname = 'public'
       and (coalesce(qual, '') ~* '''(manager|staff|viewer)'''
         or coalesce(with_check, '') ~* '''(manager|staff|viewer)''')
  loop
    v_using := replace(v_policy.qual, '''manager''', '''user''');
    v_using := replace(v_using, '''staff''', '''user''');
    v_using := replace(v_using, '''viewer''', '''user''');
    v_check := replace(v_policy.with_check, '''manager''', '''user''');
    v_check := replace(v_check, '''staff''', '''user''');
    v_check := replace(v_check, '''viewer''', '''user''');
    if coalesce(v_policy.qual, '') ilike '%assigned_to%' then
      v_using := replace(v_using, 'current_account_role() not in (''admin'', ''user'')', 'current_account_role() <> ''admin''');
    end if;
    if coalesce(v_policy.with_check, '') ilike '%assigned_to%' then
      v_check := replace(v_check, 'current_account_role() not in (''admin'', ''user'')', 'current_account_role() <> ''admin''');
    end if;
    v_sql := format('alter policy %I on %I.%I', v_policy.policyname, v_policy.schemaname, v_policy.tablename);
    if v_using is not null then v_sql := v_sql || format(' using (%s)', v_using); end if;
    if v_check is not null then v_sql := v_sql || format(' with check (%s)', v_check); end if;
    execute v_sql;
  end loop;
end;
$migration$;

create or replace function public.handle_new_auth_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $function$
declare
  matched_employee_id uuid;
  normalized_email citext;
begin
  normalized_email := lower(new.email)::citext;
  if normalized_email is null then raise exception 'メールアドレスがないアカウントは作成できません'; end if;
  select employee_id into matched_employee_id
    from public.employee_master
   where email = normalized_email and employment_status = 'active';
  insert into public.user_profiles (
    user_id, employee_id, email, role, account_status, approved_at, must_change_password
  ) values (
    new.id, matched_employee_id, normalized_email, 'user',
    case when matched_employee_id is null then 'pending' else 'active' end,
    case when matched_employee_id is null then null else now() end, true
  );
  return new;
end;
$function$;

-- Routing rules and code classification are system administration tasks after manager is removed.
create or replace function public.save_appsuite_request_assignment(
  p_appsuite_code text, p_property_id uuid, p_assigned_to uuid
)
returns void
language plpgsql
security definer
set search_path = public
as $function$
begin
  if public.current_account_role() <> 'admin' then raise exception 'システム管理者権限が必要です'; end if;
  if not exists (select 1 from public.appsuite_request_code_classification where appsuite_code = upper(trim(p_appsuite_code)) and action_type <> 'excluded') then raise exception '有効な申請コードを選択してください'; end if;
  if not exists (select 1 from public.asset_master where asset_id = p_property_id) then raise exception '物件が見つかりません'; end if;
  if not exists (
    select 1 from public.user_profiles up join public.employee_master em on em.employee_id = up.employee_id
     where up.user_id = p_assigned_to and up.role = 'user' and up.account_status = 'active' and em.employment_status = 'active'
  ) then raise exception '有効なユーザーアカウントを選択してください'; end if;
  insert into public.appsuite_request_assignment_rule(appsuite_code, property_id, assigned_to, updated_by, updated_at)
  values (upper(trim(p_appsuite_code)), p_property_id, p_assigned_to, auth.uid(), now())
  on conflict (appsuite_code, property_id) do update set assigned_to = excluded.assigned_to, updated_by = auth.uid(), updated_at = now();
end;
$function$;

create or replace function public.save_appsuite_request_code_classification(
  p_appsuite_code text, p_display_name text, p_action_type text, p_is_enabled boolean default true
)
returns void
language plpgsql
security definer
set search_path = public
as $function$
declare v_code text := upper(trim(p_appsuite_code));
begin
  if public.current_account_role() <> 'admin' then raise exception 'システム管理者権限が必要です'; end if;
  if v_code !~ '^[A-Z0-9]{2,3}$' then raise exception '申請コードは2〜3文字の英数字で指定してください'; end if;
  if coalesce(trim(p_display_name), '') = '' then raise exception '分類名を入力してください'; end if;
  if p_action_type not in ('contract_create', 'contract_update', 'contract_terminate', 'other', 'excluded') then raise exception '処理分類が正しくありません'; end if;
  insert into public.appsuite_request_code_classification(appsuite_code, display_name, action_type, is_enabled, updated_by, updated_at)
  values (v_code, trim(p_display_name), p_action_type, coalesce(p_is_enabled, true), auth.uid(), now())
  on conflict (appsuite_code) do update set display_name = excluded.display_name, action_type = excluded.action_type,
    is_enabled = excluded.is_enabled, updated_by = auth.uid(), updated_at = now();
  if not coalesce(p_is_enabled, true) or p_action_type = 'excluded' then
    update public.change_request set status = 'excluded'
     where source_type = 'desknets' and appsuite_code = v_code and status in ('open', 'in_review', 'on_hold');
  end if;
  update public.appsuite_record set president_approval_status = president_approval_status
   where upper(substring(upper(ringi_number) from '^SKH?-([A-Z0-9]{2,3})-')) = v_code;
end;
$function$;

create or replace function public.assign_support_request(p_change_request_id uuid, p_assigned_to uuid)
returns void
language plpgsql
security definer
set search_path = public
as $function$
declare v_request public.change_request;
begin
  if public.current_account_role() <> 'admin' then raise exception 'システム管理者権限が必要です'; end if;
  select * into v_request from public.change_request where change_request_id = p_change_request_id for update;
  if not found or v_request.source_type <> 'desknets' or v_request.appsuite_code is null then raise exception 'AppSuite対応依頼が見つかりません'; end if;
  if v_request.status not in ('open', 'in_review', 'on_hold') then raise exception '未完了の依頼だけ担当者を変更できます'; end if;
  if p_assigned_to is not null and not exists (
    select 1 from public.user_profiles up join public.employee_master em on em.employee_id = up.employee_id
     where up.user_id = p_assigned_to and up.role = 'user' and up.account_status = 'active' and em.employment_status = 'active'
  ) then raise exception '有効なユーザーアカウントを選択してください'; end if;
  update public.change_request set assigned_to = p_assigned_to where change_request_id = p_change_request_id;
  update public.change_request_item set
    validation_status = case when v_request.classification_category = 'unclassified' or p_assigned_to is null then 'warning' else 'pending' end,
    validation_message = case when v_request.classification_category = 'unclassified' then '申請コードをシステム管理者が分類してください。'
      when p_assigned_to is null then '物件と申請コードの担当者を割り当ててください.'
      else '申請内容を確認してください.' end
   where change_request_id = p_change_request_id and entity_type = 'other' and entity_id is null
     and field_name is null and validation_status = 'warning';
end;
$function$;
