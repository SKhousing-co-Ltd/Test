-- 一部の請求書だけ確定しても全ビル完了とはしない。0円確認後に金額が変わった場合も再確認を求める。
create or replace function public.tenant_payment_unconfirmed_assets(p_journal_month date)
returns table(asset_id uuid, asset_name text)
language sql stable security definer set search_path = public, pg_temp as $$
  select a.asset_id, coalesce(a.short_name, a.asset_name)::text
  from public.asset_master a
  where a.is_tenant_billing_enabled = true
    and (
      not exists (
        select 1 from public.revenue_posting_source s
        where s.asset_id = a.asset_id and s.billing_month = p_journal_month
          and s.source_kind = 'monthly' and s.released_at is null
      )
      or exists (
        select 1 from public.tenant_invoice_sheet sh
        cross join lateral jsonb_array_elements(coalesce(sh.sheet->'rows','[]'::jsonb)) line(value)
        where sh.asset_id = a.asset_id and sh.billing_month = p_journal_month
          and not exists (
            select 1 from public.revenue_posting_source s
            where s.asset_id = a.asset_id and s.billing_month = p_journal_month
              and s.source_kind = 'monthly' and s.source_key = line.value->>'invoiceKey'
              and s.released_at is null
          )
      )
    )
    and not exists (
      select 1 from public.tenant_zero_amount_statement_confirmation z
      join public.tenant_invoice_sheet sh on sh.asset_id=z.asset_id and sh.billing_month=z.billing_month
      where z.asset_id=a.asset_id and z.billing_month=p_journal_month
        and not exists (
          select 1 from jsonb_array_elements(coalesce(sh.sheet->'rows','[]'::jsonb)) line(value)
          where coalesce(nullif(regexp_replace(line.value->'values'->>15,'[^0-9-]','','g'),'')::numeric,0) <> 0
        )
    )
  order by a.asset_code;
$$;
