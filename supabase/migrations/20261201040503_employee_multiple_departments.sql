-- Record current remote migration version 20261201040503 for the already-applied migration.
create table public.employee_department (
  employee_id uuid not null references public.employee_master (employee_id) on delete cascade,
  department_id uuid not null references public.department_master (department_id) on delete restrict,
  created_at timestamptz not null default now(),
  primary key (employee_id, department_id)
);

comment on table public.employee_department is '従業員と所属部署の多対多紐づけ。既存のemployee_master.department_idは互換性のため保持する。';

insert into public.employee_department (employee_id, department_id)
select employee_id, department_id
  from public.employee_master
 where department_id is not null
on conflict do nothing;

alter table public.employee_department enable row level security;
grant select, insert, delete on public.employee_department to authenticated;

create policy "employee departments: admin manages assignments"
  on public.employee_department
  for all
  to authenticated
  using (public.current_account_is_admin())
  with check (public.current_account_is_admin());

create or replace function public.current_account_has_department(p_department_name text)
returns boolean
language sql
stable
security definer
set search_path = public
as $function$
  select coalesce(
    public.current_account_is_active()
    and exists (
      select 1
        from public.user_profiles profile
        join public.employee_master employee on employee.employee_id = profile.employee_id
        left join public.employee_department assignment on assignment.employee_id = employee.employee_id
        left join public.department_master assigned_department on assigned_department.department_id = assignment.department_id
        left join public.department_master legacy_department on legacy_department.department_id = employee.department_id
       where profile.user_id = auth.uid()
         and case
           when exists (select 1 from public.employee_department current_assignment where current_assignment.employee_id = employee.employee_id)
             then assigned_department.department_name = p_department_name
           else legacy_department.department_name = p_department_name
         end
    ),
    false
  );
$function$;

create or replace function public.current_account_is_accounting_department()
returns boolean
language sql
stable
security definer
set search_path = public
as $function$
  select public.current_account_has_department('総務経理部');
$function$;

-- Existing department-gated features now honor all selected affiliations.
create or replace function public.guard_tenant_deposit_management_update()
returns trigger language plpgsql set search_path = public as $function$
begin
  if new.change_request_id is distinct from old.change_request_id
     or new.lease_contract_unit_id is distinct from old.lease_contract_unit_id
     or new.amount is distinct from old.amount then
    raise exception 'Deposit source and amount cannot be changed here';
  end if;
  if (new.payment_due_date is distinct from old.payment_due_date
      or new.due_date_answered_at is distinct from old.due_date_answered_at
      or new.due_date_answered_by is distinct from old.due_date_answered_by)
     and not (public.current_account_is_admin() or public.current_account_has_department('営業部')) then
    raise exception 'Only sales may answer the deposit due date';
  end if;
  if old.invoice_record_id is not null and new.payment_due_date is distinct from old.payment_due_date then
    raise exception 'Due date cannot change after the deposit is added to an invoice';
  end if;
  if (new.invoice_method is distinct from old.invoice_method
      or new.invoice_month is distinct from old.invoice_month
      or new.invoice_record_id is distinct from old.invoice_record_id
      or new.invoiced_at is distinct from old.invoiced_at)
     and not (public.current_account_is_admin() or public.current_account_is_accounting_department()) then
    raise exception 'Only accounting may update deposit invoicing';
  end if;
  return new;
end;
$function$;

drop policy if exists "sales and accounting update deposit tasks" on public.tenant_deposit_management;
create policy "sales and accounting update deposit tasks" on public.tenant_deposit_management
  for update to authenticated
  using (public.current_account_is_admin() or public.current_account_has_department('営業部') or public.current_account_has_department('総務経理部'))
  with check (public.current_account_is_admin() or public.current_account_has_department('営業部') or public.current_account_has_department('総務経理部'));

revoke all on function public.current_account_has_department(text) from public, anon;
grant execute on function public.current_account_has_department(text) to authenticated;
revoke all on function public.current_account_is_accounting_department() from public, anon;
grant execute on function public.current_account_is_accounting_department() to authenticated;

create or replace function public.save_user_account_settings(
  p_user_id uuid,
  p_employee_id uuid,
  p_role text,
  p_account_status text,
  p_department_ids uuid[]
)
returns void
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_department_ids uuid[] := coalesce(p_department_ids, '{}'::uuid[]);
begin
  if not public.current_account_is_admin() then
    raise exception 'システム管理者権限が必要です';
  end if;
  if p_role not in ('admin', 'user') then
    raise exception '権限の値が正しくありません';
  end if;
  if p_account_status not in ('pending', 'active', 'suspended') then
    raise exception 'アカウント状態の値が正しくありません';
  end if;
  if p_account_status = 'active' and p_employee_id is null then
    raise exception '有効化するには担当者を設定してください';
  end if;
  if p_employee_id is null and cardinality(v_department_ids) > 0 then
    raise exception '担当者が未設定のため、所属部署を設定できません';
  end if;
  if p_employee_id is not null and not exists (
    select 1 from public.employee_master where employee_id = p_employee_id
  ) then
    raise exception '担当者が見つかりません';
  end if;
  if cardinality(v_department_ids) <> (
    select count(distinct department_id)::integer from unnest(v_department_ids) as ids(department_id)
  ) then
    raise exception '所属部署が重複しています';
  end if;
  if exists (
    select 1
      from unnest(v_department_ids) as ids(department_id)
      left join public.department_master d on d.department_id = ids.department_id
     where d.department_id is null
        or d.department_name not in ('管理部', '営業部', '総務経理部', '不動産部')
  ) then
    raise exception '所属部署の選択内容が正しくありません';
  end if;

  update public.user_profiles
     set employee_id = p_employee_id,
         role = p_role,
         account_status = p_account_status,
         approved_at = case when p_account_status = 'active' then now() else null end,
         approved_by = case when p_account_status = 'active' then auth.uid() else null end
   where user_id = p_user_id;
  if not found then
    raise exception 'アカウントが見つかりません';
  end if;

  if p_employee_id is not null then
    delete from public.employee_department where employee_id = p_employee_id;
    insert into public.employee_department (employee_id, department_id)
    select p_employee_id, ids.department_id
      from unnest(v_department_ids) as ids(department_id);
    update public.employee_master
       set department_id = (
         select assignment.department_id
           from public.employee_department assignment
           join public.department_master department on department.department_id = assignment.department_id
          where assignment.employee_id = p_employee_id
          order by case department.department_name
            when '管理部' then 1 when '営業部' then 2 when '総務経理部' then 3 when '不動産部' then 4 else 5 end
          limit 1
       )
     where employee_id = p_employee_id;
  end if;
end;
$function$;

revoke all on function public.save_user_account_settings(uuid, uuid, text, text, uuid[]) from public, anon;
grant execute on function public.save_user_account_settings(uuid, uuid, text, text, uuid[]) to authenticated;

comment on function public.save_user_account_settings(uuid, uuid, text, text, uuid[]) is '管理者向けアカウント設定保存。アカウントと複数所属部署を一括更新する。';
