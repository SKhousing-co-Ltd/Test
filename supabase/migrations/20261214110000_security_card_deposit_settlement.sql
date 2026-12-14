alter table public.security_card_orders
  add column settlement_method text not null default 'invoice'
    check (settlement_method in ('invoice', 'deposit'));

comment on column public.security_card_orders.settlement_method is 'invoice: 請求書発行、deposit: 敷金精算';

create or replace function public.sync_security_card_invoice_date()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_spot jsonb;
begin
  for v_spot in select value from jsonb_array_elements(coalesce(new.sheet->'spotInvoices', '[]'::jsonb)) loop
    if v_spot->>'state' = 'issued' and nullif(v_spot->>'issuedAt', '') is not null
      and (old.sheet->'spotInvoices') is distinct from (new.sheet->'spotInvoices') then
      update public.security_card_orders
        set tenant_billed_on = (v_spot->>'issuedAt')::timestamptz::date
        where id = case when v_spot->>'id' ~ '^[0-9a-fA-F-]{36}$' then (v_spot->>'id')::uuid else null end
          and settlement_method = 'invoice' and tenant_billed_on is null;
    end if;
  end loop;
  return new;
end;
$$;

create trigger sync_security_card_invoice_date_after_sheet_update
after update of sheet on public.tenant_invoice_sheet
for each row execute function public.sync_security_card_invoice_date();
