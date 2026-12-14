-- Keep historic orders while replacing the old two-way category with three explicit choices.
do $$
declare constraint_name text;
begin
  for constraint_name in
    select conname from pg_constraint
    where conrelid = 'public.security_card_orders'::regclass
      and contype = 'c' and pg_get_constraintdef(oid) like '%order_type%'
  loop
    execute format('alter table public.security_card_orders drop constraint %I', constraint_name);
  end loop;
end $$;

update public.security_card_orders set order_type = case order_type
  when '発行' then '発行（追加）'
  when '抹消' then '発行（抹消）'
  else order_type end;

alter table public.security_card_orders
  add constraint security_card_orders_order_type_check check (order_type in ('発行（新規）', '発行（追加）', '発行（抹消）')),
  add constraint security_card_orders_amount_check check (
    tenant_billing_amount is null or
    (order_type = '発行（新規）' and tenant_billing_amount = 0) or
    (order_type <> '発行（新規）' and tenant_billing_amount = quantity * unit_price_at_order)
  );

grant update on public.security_card_orders to authenticated;
create policy card_order_admin_update on public.security_card_orders for update to authenticated
  using (public.current_account_is_admin()) with check (public.current_account_is_admin());
