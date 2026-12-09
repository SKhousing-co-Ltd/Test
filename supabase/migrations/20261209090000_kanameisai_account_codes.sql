-- KANAMEISAI account and per-account subaccount code masters.
create table public.kanameisai_account (
  account_code text primary key check (account_code ~ '^[0-9]+$'),
  official_name text not null,
  short_name text not null check (length(btrim(short_name)) > 0),
  updated_at timestamptz not null default now()
);

create table public.kanameisai_subaccount (
  account_code text not null references public.kanameisai_account(account_code) on update cascade on delete restrict,
  subaccount_code text not null check (subaccount_code ~ '^[0-9]+$'),
  official_name text not null check (length(btrim(official_name)) > 0),
  short_name text not null check (length(btrim(short_name)) > 0),
  updated_at timestamptz not null default now(),
  primary key (account_code, subaccount_code)
);

alter table public.kanameisai_account enable row level security;
alter table public.kanameisai_subaccount enable row level security;
grant select, insert, update on public.kanameisai_account to authenticated;
grant select, insert, update on public.kanameisai_subaccount to authenticated;
create policy kanameisai_account_admin_select on public.kanameisai_account for select to authenticated using (public.current_account_is_admin());
create policy kanameisai_account_admin_insert on public.kanameisai_account for insert to authenticated with check (public.current_account_is_admin());
create policy kanameisai_account_admin_update on public.kanameisai_account for update to authenticated using (public.current_account_is_admin()) with check (public.current_account_is_admin());
create policy kanameisai_subaccount_admin_select on public.kanameisai_subaccount for select to authenticated using (public.current_account_is_admin());
create policy kanameisai_subaccount_admin_insert on public.kanameisai_subaccount for insert to authenticated with check (public.current_account_is_admin());
create policy kanameisai_subaccount_admin_update on public.kanameisai_subaccount for update to authenticated using (public.current_account_is_admin()) with check (public.current_account_is_admin());
