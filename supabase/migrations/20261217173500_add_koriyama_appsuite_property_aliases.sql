update public.asset_master as asset
set appsuite_aliases = coalesce(asset.appsuite_aliases, '{}'::text[]) || array[
  case asset.asset_name
    when '三共ビル郡山南館' then '三共郡山ビル南館'
    when '三共ビル郡山北館' then '三共郡山ビル北館'
  end
]
where asset.asset_name in ('三共ビル郡山南館', '三共ビル郡山北館')
  and not exists (
    select 1
    from unnest(coalesce(asset.appsuite_aliases, '{}'::text[])) as aliases(alias_name)
    where normalize(aliases.alias_name, NFKC) = normalize(
      case asset.asset_name
        when '三共ビル郡山南館' then '三共郡山ビル南館'
        when '三共ビル郡山北館' then '三共郡山ビル北館'
      end,
      NFKC
    )
  );
