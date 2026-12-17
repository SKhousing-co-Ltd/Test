alter table public.asset_master
  add column if not exists appsuite_aliases text[] not null default '{}';

update public.asset_master asset
set appsuite_aliases = array_append(coalesce(asset.appsuite_aliases, '{}'::text[]), 'RST中之島')
where asset.asset_name = 'リバーサイドタワー中之島'
  and not exists (
    select 1
    from unnest(coalesce(asset.appsuite_aliases, '{}'::text[])) as aliases(alias_name)
    where normalize(alias_name, NFKC) = normalize('RST中之島', NFKC)
  );

comment on column public.asset_master.appsuite_aliases is
  'AppSuite上の物件表記。物件マスターの正式名称に対応する別名を保持する。';
