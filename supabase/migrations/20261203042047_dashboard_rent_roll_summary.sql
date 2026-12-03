create or replace function public.rent_roll_dashboard_summary(p_as_of_date date default current_date)
returns table (
  property_id uuid,
  property_name text,
  short_name text,
  office_unit_count integer,
  occupied_office_unit_count integer,
  monthly_total_amount numeric
)
language sql
stable
security invoker
set search_path = public
as $$
  select
    asset.asset_id as property_id,
    asset.asset_name::text as property_name,
    asset.short_name::text as short_name,
    (count(unit_row.value) filter (where unit_row.value ->> 'unit_type' = 'office'))::integer as office_unit_count,
    (count(unit_row.value) filter (
      where unit_row.value ->> 'unit_type' = 'office'
        and nullif(unit_row.value ->> 'lease_contract_id', '') is not null
    ))::integer as occupied_office_unit_count,
    coalesce(
      sum(coalesce(nullif(unit_row.value ->> 'monthly_total_amount', '')::numeric, 0)),
      0
    ) as monthly_total_amount
  from public.asset_master as asset
  left join lateral jsonb_array_elements(
    public.rent_roll_list_with_terms_at_date(asset.asset_id, p_as_of_date)
  ) as unit_row(value) on true
  where asset.is_rent_roll_visible = true
  group by asset.asset_id, asset.asset_name, asset.short_name, asset.asset_code
  order by asset.asset_code nulls last, asset.asset_name;
$$;

revoke all on function public.rent_roll_dashboard_summary(date) from public, anon;
grant execute on function public.rent_roll_dashboard_summary(date) to authenticated;

comment on function public.rent_roll_dashboard_summary(date) is
  'ダッシュボード用レントロール集計。月額総計は全区画、稼働率用区画数は事務所区画のみを返す。';
