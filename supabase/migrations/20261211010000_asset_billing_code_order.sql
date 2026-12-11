-- 同じテナントの複数請求コードも、請求明細と請求書作成で共通の順にする。
create table if not exists public.asset_billing_code_order (
  asset_id uuid not null references public.asset_master(asset_id) on delete cascade,
  billing_code_id uuid not null references public.billing_code(billing_code_id) on delete cascade,
  sort_order integer not null,
  primary key (asset_id, billing_code_id)
);

alter table public.asset_billing_code_order enable row level security;
grant select, insert, update, delete on public.asset_billing_code_order to authenticated;
create policy "active users manage billing code order"
  on public.asset_billing_code_order for all to authenticated
  using (public.current_account_is_active())
  with check (public.current_account_is_active());
