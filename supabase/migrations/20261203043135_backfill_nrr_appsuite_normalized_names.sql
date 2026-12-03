with nrr as (
  select appsuite_record_id,
    nullif(btrim(raw_payload #>> '{契約者,val}'), '') as tenant_name,
    nullif(btrim(raw_payload #>> '{号室,val}'), '') as room_code
  from public.appsuite_record
  where ringi_number ~ '^SKH?-NRR-'
), unique_room_property as (
  select n.appsuite_record_id, min(u.property_id::text)::uuid as property_id
  from nrr n
  join public.unit_master u on u.unit_code = n.room_code
    and u.unit_type = 'residential' and u.is_active
  group by n.appsuite_record_id
  having count(*) = 1
)
update public.appsuite_record record
set tenant_name = coalesce(nrr.tenant_name, record.tenant_name),
    property_name = coalesce(nullif(btrim(record.property_name), ''), asset.asset_name)
from nrr
left join unique_room_property resolved using (appsuite_record_id)
left join public.asset_master asset on asset.asset_id = resolved.property_id
where record.appsuite_record_id = nrr.appsuite_record_id
  and (record.tenant_name is distinct from coalesce(nrr.tenant_name, record.tenant_name)
    or record.property_name is distinct from coalesce(nullif(btrim(record.property_name), ''), asset.asset_name));
