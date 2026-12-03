create table public.dashboard_external_app_link (
  app_key text primary key,
  target_url text,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id) on delete set null,
  constraint ck_dashboard_external_app_link_key
    check (app_key in ('desknet', 'jinjer', 'line', 'bill_one')),
  constraint ck_dashboard_external_app_link_url
    check (target_url is null or (
      length(target_url) <= 2048
      and target_url = btrim(target_url)
      and target_url ~* '^https://[^[:space:]]+$'
    ))
);

comment on table public.dashboard_external_app_link is
  'ダッシュボードの業務アプリリンク。接続先URLはシステム管理者が設定する。';

insert into public.dashboard_external_app_link (app_key)
values ('desknet'), ('jinjer'), ('line'), ('bill_one');

alter table public.dashboard_external_app_link enable row level security;
revoke all on public.dashboard_external_app_link from public, anon;
grant select, insert, update, delete on public.dashboard_external_app_link to authenticated;

create policy "active users read dashboard app links"
  on public.dashboard_external_app_link
  for select
  to authenticated
  using (public.current_account_is_active());

create policy "admins manage dashboard app links"
  on public.dashboard_external_app_link
  for all
  to authenticated
  using (public.current_account_is_admin())
  with check (public.current_account_is_admin());
