create or replace function public.link_completed_ten_kyo_request_to_contract()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status is distinct from 'applied'
     or new.source_type is distinct from 'desknets'
     or new.appsuite_code is null
     or new.appsuite_code not in ('TEN', 'KYO')
     or new.request_type is distinct from 'contract_update'
     or new.lease_contract_id is null
     or new.source_appsuite_record_id is null then
    return new;
  end if;

  insert into public.workflow_contract_link (
    appsuite_record_id,
    lease_contract_id,
    lease_contract_unit_id,
    target_scope,
    link_role,
    effective_date,
    confirmed_at,
    confirmed_by,
    link_source
  )
  select
    new.source_appsuite_record_id,
    new.lease_contract_id,
    null,
    'contract',
    'related',
    null,
    coalesce(new.applied_at, now()),
    new.applied_by,
    'manual'
  where exists (
    select 1
    from public.appsuite_record record
    where record.appsuite_record_id = new.source_appsuite_record_id
      and not record.is_cancelled
  )
  on conflict (
    appsuite_record_id,
    lease_contract_id,
    (coalesce(lease_contract_unit_id, '00000000-0000-0000-0000-000000000000'::uuid))
  ) do nothing;

  return new;
end;
$$;

revoke all on function public.link_completed_ten_kyo_request_to_contract() from public, anon, authenticated;

drop trigger if exists link_completed_ten_kyo_request_to_contract on public.change_request;
create trigger link_completed_ten_kyo_request_to_contract
after update of status on public.change_request
for each row
when (new.status = 'applied' and old.status is distinct from new.status)
execute function public.link_completed_ten_kyo_request_to_contract();

with requests_to_link as (
  select distinct on (request.source_appsuite_record_id, request.lease_contract_id)
    request.source_appsuite_record_id,
    request.lease_contract_id,
    request.applied_at,
    request.applied_by
  from public.change_request request
  join public.appsuite_record record
    on record.appsuite_record_id = request.source_appsuite_record_id
  where request.source_type = 'desknets'
    and request.appsuite_code in ('TEN', 'KYO')
    and request.request_type = 'contract_update'
    and request.status = 'applied'
    and request.lease_contract_id is not null
    and not record.is_cancelled
    and not exists (
      select 1
      from public.workflow_contract_link link
      where link.appsuite_record_id = request.source_appsuite_record_id
        and link.lease_contract_id = request.lease_contract_id
        and link.lease_contract_unit_id is null
    )
  order by request.source_appsuite_record_id, request.lease_contract_id, request.applied_at desc nulls last
)
insert into public.workflow_contract_link (
  appsuite_record_id,
  lease_contract_id,
  lease_contract_unit_id,
  target_scope,
  link_role,
  effective_date,
  confirmed_at,
  confirmed_by,
  link_source
)
select
  source_appsuite_record_id,
  lease_contract_id,
  null,
  'contract',
  'related',
  null,
  coalesce(applied_at, now()),
  applied_by,
  'manual'
from requests_to_link
on conflict (
  appsuite_record_id,
  lease_contract_id,
  (coalesce(lease_contract_unit_id, '00000000-0000-0000-0000-000000000000'::uuid))
) do nothing;
