alter table public.asset_master
  add column if not exists is_utility_balance_visible boolean not null default false;

comment on column public.asset_master.is_utility_balance_visible is '管理者コンソールの公共料金収支に表示する物件。';

grant update (is_utility_balance_visible) on public.asset_master to authenticated;
