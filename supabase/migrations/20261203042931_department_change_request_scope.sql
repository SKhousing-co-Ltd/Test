create or replace function public.current_account_department_user_ids()
returns table (assignee_user_id uuid)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with current_profile as materialized (
    select profile.employee_id
      from public.user_profiles as profile
     where profile.user_id = auth.uid()
       and profile.account_status = 'active'
       and public.current_account_is_active()
     limit 1
  ),
  current_department_ids as materialized (
    select assignment.department_id
      from current_profile as profile
      join public.employee_department as assignment
        on assignment.employee_id = profile.employee_id
    union
    select employee.department_id
      from current_profile as profile
      join public.employee_master as employee
        on employee.employee_id = profile.employee_id
     where employee.department_id is not null
       and not exists (
         select 1
           from public.employee_department as assignment
          where assignment.employee_id = employee.employee_id
       )
  ),
  department_members as (
    select distinct teammate_profile.user_id
      from public.user_profiles as teammate_profile
      join public.employee_master as teammate
        on teammate.employee_id = teammate_profile.employee_id
     where teammate_profile.account_status = 'active'
       and teammate.employment_status = 'active'
       and (
         exists (
           select 1
             from public.employee_department as assignment
            where assignment.employee_id = teammate.employee_id
              and assignment.department_id in (select department_id from current_department_ids)
         )
         or (
           not exists (
             select 1
               from public.employee_department as assignment
              where assignment.employee_id = teammate.employee_id
           )
           and teammate.department_id in (select department_id from current_department_ids)
         )
       )
  )
  select member.user_id as assignee_user_id
    from department_members as member
  union
  select auth.uid() as assignee_user_id
   where public.current_account_is_active();
$$;

revoke all on function public.current_account_department_user_ids() from public, anon;
grant execute on function public.current_account_department_user_ids() to authenticated;

comment on function public.current_account_department_user_ids() is
  '認証中利用者の全所属部署の有効な担当者アカウントIDを返す。対応依頼の部署内表示に使用する。';
