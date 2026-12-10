-- Allow processed approval records linked to another contract in the same property to be selected as additional references.
create or replace function public.list_contract_approval_link_candidates(p_lease_contract_id uuid)
returns table (
  appsuite_record_id uuid, app_id varchar, data_id varchar, ringi_number varchar,
  workflow_type varchar, approval_kind text, approval_status varchar,
  property_name text, tenant_name text, approval_floor_label text,
  approval_unit_label text, approval_space_type text,
  source_updated_at timestamptz, floor_match boolean, is_linked boolean, link_locked boolean
)
language plpgsql security definer set search_path = public as $$
declare
  v_tenant_id uuid;
  v_tenant_name_key text;
  v_tenant_building_count integer;
  v_application_ids varchar[];
  v_building_keys text[];
  v_floor_keys text[];
begin
  if not public.current_account_is_active() then raise exception 'Active account required'; end if;

  select contract.tenant_id, public.normalize_contract_workflow_key(tenant.tenant_name)
    into v_tenant_id, v_tenant_name_key
    from public.lease_contract contract
    join public.tenant_master tenant on tenant.tenant_id = contract.tenant_id
   where contract.lease_contract_id = p_lease_contract_id;
  if not found then raise exception 'Lease contract not found'; end if;

  select array_agg(application.app_id::varchar)
    into v_application_ids
    from public.appsuite_application application
   where application.business_domain = 'lease_contract'
     and application.processing_type in ('contract_create', 'contract_update', 'contract_terminate');

  select array_agg(distinct public.normalize_contract_property_match_key(name))
           filter (where nullif(public.normalize_contract_property_match_key(name), '') is not null)
    into v_building_keys
    from (
      select asset.asset_name::text as name
        from public.lease_contract_unit contract_unit
        join public.unit_master unit on unit.unit_id = contract_unit.unit_id
        join public.asset_master asset on asset.asset_id = unit.property_id
       where contract_unit.lease_contract_id = p_lease_contract_id
      union all
      select asset.short_name::text
        from public.lease_contract_unit contract_unit
        join public.unit_master unit on unit.unit_id = contract_unit.unit_id
        join public.asset_master asset on asset.asset_id = unit.property_id
       where contract_unit.lease_contract_id = p_lease_contract_id
    ) names;

  select array_agg(distinct public.normalize_contract_approval_floor(unit.floor_label))
           filter (where public.normalize_contract_approval_floor(unit.floor_label) is not null)
    into v_floor_keys
    from public.lease_contract_unit contract_unit
    join public.unit_master unit on unit.unit_id = contract_unit.unit_id
   where contract_unit.lease_contract_id = p_lease_contract_id;

  select count(distinct unit.property_id)::integer into v_tenant_building_count
    from public.lease_contract contract
    join public.lease_contract_unit contract_unit on contract_unit.lease_contract_id = contract.lease_contract_id
    join public.unit_master unit on unit.unit_id = contract_unit.unit_id
   where contract.tenant_id = v_tenant_id;

  return query
  with candidate_ids as materialized (
    select record.appsuite_record_id
      from public.appsuite_record record
     where record.app_id = any(coalesce(v_application_ids, array[]::varchar[]))
       and record.is_present
       and record.workflow_processed_at is null
       and record.approval_status in ('社長決裁済', '完了')
       and nullif(record.property_name, '') is not null
       and public.normalize_contract_property_match_key(record.property_name)
           = any(coalesce(v_building_keys, array[]::text[]))
    union
    select record.appsuite_record_id
      from public.appsuite_record record
     where record.app_id = any(coalesce(v_application_ids, array[]::varchar[]))
       and record.is_present
       and record.workflow_processed_at is null
       and record.approval_status in ('社長決裁済', '完了')
       and nullif(record.property_name, '') is null
       and (
         public.normalize_contract_property_match_key(public.appsuite_contract_property(record.raw_payload))
           = any(coalesce(v_building_keys, array[]::text[]))
         or (
           v_tenant_building_count = 1
           and public.normalize_contract_workflow_key(record.tenant_name) = v_tenant_name_key
         )
       )
    union
    select link.appsuite_record_id
      from public.workflow_contract_link link
      join public.lease_contract_unit linked_unit on linked_unit.lease_contract_id = link.lease_contract_id
      join public.unit_master linked_space on linked_space.unit_id = linked_unit.unit_id
      join public.lease_contract_unit target_unit on target_unit.lease_contract_id = p_lease_contract_id
      join public.unit_master target_space on target_space.unit_id = target_unit.unit_id
     where link.lease_contract_id <> p_lease_contract_id
       and linked_space.property_id = target_space.property_id
  ), candidate_source as materialized (
    select record.*, application.processing_type,
           coalesce(nullif(record.property_name, ''), public.appsuite_contract_property(record.raw_payload)) as effective_property,
           public.appsuite_contract_floor(record.raw_payload) as approval_floor,
           public.appsuite_contract_unit_label(record.raw_payload) as approval_unit,
           public.appsuite_contract_space_type(record.raw_payload) as approval_space,
           coalesce(link_state.linked, false) as linked,
           coalesce(link_state.locked, false) as locked
      from candidate_ids candidate_id
      join public.appsuite_record record on record.appsuite_record_id = candidate_id.appsuite_record_id
      join public.appsuite_application application on application.app_id = record.app_id
       and application.business_domain = 'lease_contract'
       and application.processing_type in ('contract_create', 'contract_update', 'contract_terminate')
      left join lateral (
        select true as linked,
               bool_or(not (link.link_role = 'related' and link.link_source = 'manual'
                 and link.target_scope = 'contract' and link.lease_contract_unit_id is null)) as locked
          from public.workflow_contract_link link
         where link.appsuite_record_id = record.appsuite_record_id
           and link.lease_contract_id = p_lease_contract_id
        having count(*) > 0
      ) link_state on true
  )
  select candidate.appsuite_record_id, candidate.app_id::varchar, candidate.data_id::varchar,
         candidate.ringi_number::varchar, candidate.workflow_type::varchar,
         (case candidate.processing_type when 'contract_create' then '新規契約稟議'
              when 'contract_update' then '契約内容変更稟議'
              when 'contract_terminate' then '契約解約稟議' else candidate.workflow_type end)::text,
         candidate.approval_status::varchar, candidate.effective_property::text,
         candidate.tenant_name::text, candidate.approval_floor::text,
         candidate.approval_unit::text, candidate.approval_space::text,
         candidate.source_updated_at::timestamptz,
         case when public.normalize_contract_approval_floor(candidate.approval_floor) is null then null
              else public.normalize_contract_approval_floor(candidate.approval_floor)
                = any(coalesce(v_floor_keys, array[]::text[])) end,
         candidate.linked, candidate.locked
    from candidate_source candidate
   order by candidate.linked desc,
            (public.normalize_contract_approval_floor(candidate.approval_floor)
              = any(coalesce(v_floor_keys, array[]::text[]))) desc nulls last,
            candidate.source_updated_at desc nulls last, candidate.created_at desc;
end;
$$;

revoke all on function public.list_contract_approval_link_candidates(uuid) from public, anon;
grant execute on function public.list_contract_approval_link_candidates(uuid) to authenticated;
comment on function public.list_contract_approval_link_candidates(uuid) is
  '同一物件の未処理稟議と他契約に紐づく処理済み稟議を候補として返す。';

create or replace function public.set_contract_approval_links(p_lease_contract_id uuid, p_appsuite_record_ids uuid[])
returns void language plpgsql security definer set search_path = public as $$
declare
  candidate_id uuid;
  selected_ids uuid[] := coalesce(p_appsuite_record_ids, array[]::uuid[]);
begin
  if not public.current_account_is_active() or public.current_account_role() not in ('admin', 'manager', 'staff') then raise exception 'Active operator account required'; end if;
  if exists (select 1 from unnest(selected_ids) selected_id where not exists (
    select 1 from public.list_contract_approval_link_candidates(p_lease_contract_id) candidate where candidate.appsuite_record_id = selected_id
  )) then raise exception 'Approval candidate does not belong to the contract building'; end if;

  delete from public.workflow_contract_link link
   where link.lease_contract_id = p_lease_contract_id
     and link.link_role = 'related' and link.link_source = 'manual'
     and link.target_scope = 'contract' and link.lease_contract_unit_id is null
     and not (link.appsuite_record_id = any(selected_ids))
     and exists (select 1 from public.list_contract_approval_link_candidates(p_lease_contract_id) candidate where candidate.appsuite_record_id = link.appsuite_record_id);

  for candidate_id in select distinct unnest(selected_ids) loop
    if exists (select 1 from public.appsuite_record record where record.appsuite_record_id = candidate_id and record.workflow_processed_at is null) then
      perform public.link_and_complete_contract_workflow(candidate_id, p_lease_contract_id, array[]::uuid[], null);
    else
      insert into public.workflow_contract_link (
        appsuite_record_id, lease_contract_id, lease_contract_unit_id, target_scope,
        link_role, effective_date, confirmed_at, confirmed_by, link_source
      ) values (
        candidate_id, p_lease_contract_id, null, 'contract',
        'related', null, now(), auth.uid(), 'manual'
      )
      on conflict (appsuite_record_id, lease_contract_id) do nothing;
    end if;
  end loop;
end;
$$;

revoke all on function public.set_contract_approval_links(uuid, uuid[]) from public, anon;
grant execute on function public.set_contract_approval_links(uuid, uuid[]) to authenticated;
