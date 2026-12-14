begin;

do $$
begin
  if not public.contract_property_names_match('ＲＳＴ中之島', 'リバーサイドタワー中之島') then
    raise exception 'RST中之島 should match Riverside Tower Nakanoshima';
  end if;

  if not public.contract_property_names_match('大阪ＲＨ（ビル）', '大阪RH（ビル）') then
    raise exception 'Fullwidth Latin property aliases should match';
  end if;

  if not public.contract_property_names_match('三共小石川ＴＨビル', '三共小石川THビル') then
    raise exception 'Fullwidth Latin property aliases should match';
  end if;

  if public.contract_property_names_match('ＲＳＴ中之島', '中之島社宅') then
    raise exception 'RST alias must not match the separate Nakanoshima company housing asset';
  end if;
end $$;

select '1..1';
select 'ok 1 - contract property alias normalization assertions completed';

rollback;
