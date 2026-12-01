-- 入金取込は請求対象の全ビルが対象月の請求明細を確定した後に限る。
create function public.tenant_payment_unconfirmed_assets(p_journal_month date)
returns table(asset_id uuid, asset_name text)
language sql stable security definer set search_path = public, pg_temp as $$
  select a.asset_id, coalesce(a.short_name, a.asset_name)::text
  from public.asset_master a
  where a.is_tenant_billing_enabled = true
    and not exists (
      select 1 from public.revenue_posting_source s
      where s.asset_id = a.asset_id and s.billing_month = p_journal_month
        and s.source_kind = 'monthly' and s.released_at is null
    )
  order by a.asset_code;
$$;
revoke all on function public.tenant_payment_unconfirmed_assets(date) from public, anon;
grant execute on function public.tenant_payment_unconfirmed_assets(date) to authenticated;

create function public.require_confirmed_statements_for_payment_import()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare missing_names text;
begin
  select string_agg(asset_name, '、') into missing_names
  from public.tenant_payment_unconfirmed_assets(new.journal_month);
  if missing_names is not null then
    raise exception '請求明細が未確定のビルがあります: %', missing_names;
  end if;
  return new;
end;
$$;
revoke all on function public.require_confirmed_statements_for_payment_import() from public, anon, authenticated;
create trigger require_confirmed_statements_for_payment_import
  before insert or update on public.tenant_payment_monthly_import
  for each row execute function public.require_confirmed_statements_for_payment_import();
