update public.asset_master as asset
set appsuite_aliases = coalesce(asset.appsuite_aliases, '{}'::text[]) || array['大阪RH']
where asset.asset_code = 43
  and not exists (
    select 1
    from unnest(coalesce(asset.appsuite_aliases, '{}'::text[])) as aliases(alias_name)
    where normalize(aliases.alias_name, NFKC) = normalize('大阪RH', NFKC)
  );
