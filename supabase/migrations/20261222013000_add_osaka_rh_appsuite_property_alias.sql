update public.asset_master as asset
set appsuite_aliases = (
  select coalesce(array_agg(alias_name), '{}'::text[])
  from (
    select distinct existing_alias as alias_name
    from unnest(coalesce(asset.appsuite_aliases, '{}'::text[])) as existing_alias
    union all
    select requested_alias
    from unnest(array['大阪RH', '大阪RH（ビル）']) as requested_alias
    where not exists (
      select 1
      from unnest(coalesce(asset.appsuite_aliases, '{}'::text[])) as aliases(alias_name)
      where normalize(aliases.alias_name, NFKC) = normalize(requested_alias, NFKC)
    )
  ) as aliases
)
where asset.asset_code = 43;
