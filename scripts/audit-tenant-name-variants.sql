-- Read-only audit for current tenant identities used by lease contracts.
-- Run with an account that can read tenant_master and lease_contract.
-- Identical canonical names with different tenant_id values require review,
-- not an automatic merge.

with tenant_usage as (
  select t.tenant_id, t.tenant_name, t.external_tenant_code,
         count(distinct c.lease_contract_id) as contract_count,
         string_agg(distinct coalesce(a.short_name, a.asset_name), ' / ') as buildings
  from public.tenant_master t
  left join public.lease_contract c on c.tenant_id = t.tenant_id
  left join public.lease_contract_unit cu on cu.lease_contract_id = c.lease_contract_id
  left join public.unit_master u on u.unit_id = cu.unit_id
  left join public.asset_master a on a.asset_id = u.property_id
  group by t.tenant_id, t.tenant_name, t.external_tenant_code
), candidates as (
  select *, replace(replace(replace(replace(replace(replace(
    tenant_name, '株式会社', '㈱'), '（株）', '㈱'), '(株)', '㈱'),
    '有限会社', '㈲'), '（有）', '㈲'), '(有)', '㈲') as proposed_name
  from tenant_usage
), keyed as (
  select *, lower(regexp_replace(proposed_name, '[[:space:]　]+', '', 'g')) as proposed_key
  from candidates
)
select proposed_key, count(*) as tenant_id_count,
       sum(contract_count) as contract_count,
       string_agg(tenant_name || ' [' || tenant_id || '] ' || coalesce(buildings, ''), E'\n' order by tenant_name) as variants
from keyed
where contract_count > 0
group by proposed_key
having count(*) > 1
order by tenant_id_count desc, proposed_key;

with tenant_usage as (
  select t.tenant_id, t.tenant_name, t.external_tenant_code,
         count(distinct c.lease_contract_id) as contract_count
  from public.tenant_master t
  left join public.lease_contract c on c.tenant_id = t.tenant_id
  group by t.tenant_id, t.tenant_name, t.external_tenant_code
), candidates as (
  select *, replace(replace(replace(replace(replace(replace(
    tenant_name, '株式会社', '㈱'), '（株）', '㈱'), '(株)', '㈱'),
    '有限会社', '㈲'), '（有）', '㈲'), '(有)', '㈲') as proposed_name
  from tenant_usage
)
select tenant_id, external_tenant_code, contract_count, tenant_name, proposed_name
from candidates
where tenant_name <> proposed_name
order by contract_count desc, tenant_name;
