create or replace function public.normalize_contract_property_match_key(value text)
returns text language sql immutable parallel safe set search_path = public as $$
  with normalized as (
    select public.normalize_contract_workflow_key(normalize(value, NFKC)) as key
  ), aliased as (
    select case key
      when 'rst中之島' then 'リバーサイドタワー中之島'
      else key
    end as key
    from normalized
  )
  select replace(
    replace(key, '三共ビル郡山南館', '三共郡山ビル南館'),
    '三共ビル郡山北館', '三共郡山ビル北館'
  )
  from aliased;
$$;
