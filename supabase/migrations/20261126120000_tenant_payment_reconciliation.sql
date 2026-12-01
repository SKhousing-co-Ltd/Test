-- Keep the original journal rows and explicit decisions to use prior overpayments.
create table public.tenant_payment_import (
  asset_id uuid not null references public.asset_master(asset_id) on delete cascade,
  journal_month date not null check (journal_month = date_trunc('month', journal_month)::date),
  file_name text not null,
  imported_at timestamptz not null default now(),
  imported_by uuid not null default auth.uid() references auth.users(id),
  primary key (asset_id, journal_month)
);

create table public.tenant_payment_journal_entry (
  id uuid primary key default gen_random_uuid(),
  asset_id uuid not null,
  journal_month date not null,
  source_row integer not null check (source_row > 1),
  voucher_number text not null default '',
  payment_date date not null,
  tenant_code text not null default '',
  amount numeric(14,0) not null check (amount > 0),
  description text not null default '',
  foreign key (asset_id, journal_month) references public.tenant_payment_import(asset_id, journal_month) on delete cascade,
  unique (asset_id, journal_month, source_row),
  check (date_trunc('month', payment_date)::date = journal_month)
);
create index tenant_payment_journal_entry_tenant_date_idx on public.tenant_payment_journal_entry(asset_id, tenant_code, payment_date);

create table public.tenant_payment_carry_application (
  asset_id uuid not null references public.asset_master(asset_id) on delete cascade,
  tenant_code text not null,
  billing_month date not null check (billing_month = date_trunc('month', billing_month)::date),
  amount numeric(14,0) not null check (amount > 0),
  applied_at timestamptz not null default now(),
  applied_by uuid not null default auth.uid() references auth.users(id),
  primary key (asset_id, tenant_code, billing_month)
);

alter table public.tenant_payment_import enable row level security;
alter table public.tenant_payment_journal_entry enable row level security;
alter table public.tenant_payment_carry_application enable row level security;
grant select on public.tenant_payment_import, public.tenant_payment_journal_entry, public.tenant_payment_carry_application to authenticated;
grant insert, update, delete on public.tenant_payment_carry_application to authenticated;
create policy tenant_payment_import_read on public.tenant_payment_import for select to authenticated using (public.current_account_is_active());
create policy tenant_payment_entry_read on public.tenant_payment_journal_entry for select to authenticated using (public.current_account_is_active());
create policy tenant_payment_carry_manage on public.tenant_payment_carry_application for all to authenticated using (public.current_account_is_active()) with check (public.current_account_is_active());

create function public.replace_tenant_payment_import(p_asset_id uuid, p_journal_month date, p_file_name text, p_rows jsonb)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare
  item jsonb;
  row_count integer := 0;
begin
  if not public.current_account_is_active() then raise exception '利用権限がありません'; end if;
  if p_journal_month <> date_trunc('month', p_journal_month)::date or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 10000 then raise exception '取込データが不正です'; end if;
  perform pg_advisory_xact_lock(hashtext(p_asset_id::text || p_journal_month::text));
  delete from public.tenant_payment_import where asset_id = p_asset_id and journal_month = p_journal_month;
  insert into public.tenant_payment_import(asset_id,journal_month,file_name) values (p_asset_id,p_journal_month,p_file_name);
  for item in select value from jsonb_array_elements(p_rows) loop
    insert into public.tenant_payment_journal_entry(asset_id,journal_month,source_row,voucher_number,payment_date,tenant_code,amount,description)
    values (p_asset_id,p_journal_month,(item->>'sourceRow')::integer,coalesce(item->>'voucherNumber',''),(item->>'paymentDate')::date,coalesce(item->>'tenantCode',''),(item->>'amount')::numeric,coalesce(item->>'description',''));
    row_count := row_count + 1;
  end loop;
  return row_count;
end;
$$;
revoke all on function public.replace_tenant_payment_import(uuid,date,text,jsonb) from public;
grant execute on function public.replace_tenant_payment_import(uuid,date,text,jsonb) to authenticated;
