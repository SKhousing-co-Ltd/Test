-- Keep existing contract links selectable while validating only new links
-- against the current approval candidate list.
create or replace function public.set_contract_approval_links(
  p_lease_contract_id uuid,
  p_appsuite_record_ids uuid[]
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  candidate_id uuid;
  selected_ids uuid[] := coalesce(p_appsuite_record_ids, array[]::uuid[]);
begin
  if not public.current_account_is_active()
     or public.current_account_role() not in ('admin', 'manager', 'staff') then
    raise exception 'Active operator account required';
  end if;

  if exists (
    select 1
    from unnest(selected_ids) as selected(selected_id)
    where not exists (
      select 1
      from public.workflow_contract_link existing_link
      where existing_link.lease_contract_id = p_lease_contract_id
        and existing_link.appsuite_record_id = selected.selected_id
    )
    and not exists (
      select 1
      from public.list_contract_approval_link_candidates_v3(p_lease_contract_id) candidate
      where candidate.appsuite_record_id = selected.selected_id
    )
  ) then
    raise exception 'Approval candidate does not belong to the contract building';
  end if;

  delete from public.workflow_contract_link link
  where link.lease_contract_id = p_lease_contract_id
    and link.link_role = 'related'
    and link.link_source = 'manual'
    and link.target_scope = 'contract'
    and link.lease_contract_unit_id is null
    and not (link.appsuite_record_id = any(selected_ids))
    and exists (
      select 1
      from public.list_contract_approval_link_candidates_v3(p_lease_contract_id) candidate
      where candidate.appsuite_record_id = link.appsuite_record_id
    );

  for candidate_id in
    select distinct selected.selected_id
    from unnest(selected_ids) as selected(selected_id)
    where not exists (
      select 1
      from public.workflow_contract_link existing_link
      where existing_link.lease_contract_id = p_lease_contract_id
        and existing_link.appsuite_record_id = selected.selected_id
    )
  loop
    if exists (
      select 1
      from public.appsuite_record record
      where record.appsuite_record_id = candidate_id
        and record.workflow_processed_at is null
    ) then
      perform public.link_and_complete_contract_workflow(
        candidate_id,
        p_lease_contract_id,
        array[]::uuid[],
        null
      );
    else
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
      ) values (
        candidate_id,
        p_lease_contract_id,
        null,
        'contract',
        'related',
        null,
        now(),
        auth.uid(),
        'manual'
      )
      on conflict (
        appsuite_record_id,
        lease_contract_id,
        (coalesce(lease_contract_unit_id, '00000000-0000-0000-0000-000000000000'::uuid))
      ) do nothing;
    end if;
  end loop;
end;
$$;
