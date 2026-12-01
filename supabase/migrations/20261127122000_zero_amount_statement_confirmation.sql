-- 請求額0円のビルも、明示的に請求明細を確定してから入金取込へ進む。
create table public.tenant_zero_amount_statement_confirmation (
  asset_id uuid not null references public.asset_master(asset_id),
  billing_month date not null check (billing_month = date_trunc('month', billing_month)::date),
  confirmed_at timestamptz not null default now(),
  confirmed_by uuid references auth.users(id),
  primary key(asset_id,billing_month)
);
alter table public.tenant_zero_amount_statement_confirmation enable row level security;
grant select on public.tenant_zero_amount_statement_confirmation to authenticated;
create policy tenant_zero_amount_statement_confirmation_read on public.tenant_zero_amount_statement_confirmation
  for select to authenticated using (public.current_account_is_active());

create function public.set_zero_amount_statement_confirmation(p_asset_id uuid,p_billing_month date,p_confirm boolean)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare total_amount numeric;
begin
  if not public.current_account_is_active() then raise exception '利用権限がありません'; end if;
  if p_billing_month is null or p_billing_month <> date_trunc('month',p_billing_month)::date then raise exception '請求月が不正です'; end if;
  if not exists (select 1 from public.asset_master where asset_id=p_asset_id and is_tenant_billing_enabled=true) then raise exception '請求対象のビルがありません'; end if;
  if not p_confirm then
    delete from public.tenant_zero_amount_statement_confirmation where asset_id=p_asset_id and billing_month=p_billing_month;
    return;
  end if;
  if exists (select 1 from public.revenue_posting_source where asset_id=p_asset_id and billing_month=p_billing_month and released_at is null) then raise exception '請求明細が確定済みです'; end if;
  if not exists (select 1 from public.tenant_invoice_sheet where asset_id=p_asset_id and billing_month=p_billing_month) then raise exception '請求書作成を保存してから0円を確定してください'; end if;
  select coalesce(sum(nullif(regexp_replace(r.value->'values'->>15,'[^0-9-]','','g'),'')::numeric),0) into total_amount
  from public.tenant_invoice_sheet s, jsonb_array_elements(s.sheet->'rows') r(value)
  where s.asset_id=p_asset_id and s.billing_month=p_billing_month;
  if total_amount <> 0 then raise exception '請求額があるため、通常の請求明細確定を行ってください'; end if;
  insert into public.tenant_zero_amount_statement_confirmation(asset_id,billing_month,confirmed_by)
  values (p_asset_id,p_billing_month,auth.uid()) on conflict(asset_id,billing_month) do nothing;
end;
$$;
revoke all on function public.set_zero_amount_statement_confirmation(uuid,date,boolean) from public,anon;
grant execute on function public.set_zero_amount_statement_confirmation(uuid,date,boolean) to authenticated;

create or replace function public.tenant_payment_unconfirmed_assets(p_journal_month date)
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
    and not exists (
      select 1 from public.tenant_zero_amount_statement_confirmation z
      where z.asset_id = a.asset_id and z.billing_month = p_journal_month
    )
  order by a.asset_code;
$$;
