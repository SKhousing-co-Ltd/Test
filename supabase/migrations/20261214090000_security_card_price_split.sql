alter table public.security_card_prices
  add column sk_issue_unit_price numeric(12,2),
  add column sk_cancellation_unit_price numeric(12,2);

alter table public.security_card_prices
  add constraint security_card_sk_issue_nonnegative check (sk_issue_unit_price is null or sk_issue_unit_price >= 0),
  add constraint security_card_sk_cancellation_nonnegative check (sk_cancellation_unit_price is null or sk_cancellation_unit_price >= 0);

grant insert, update on public.security_card_prices to authenticated;
create policy card_price_admin_insert on public.security_card_prices for insert to authenticated
  with check (public.current_account_is_admin());
create policy card_price_admin_update on public.security_card_prices for update to authenticated
  using (public.current_account_is_admin()) with check (public.current_account_is_admin());
