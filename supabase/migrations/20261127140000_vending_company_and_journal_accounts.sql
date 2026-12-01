-- One master row represents one building/company agreement, including its machine count and fee rate.
alter table public.vending_machine add column company_name text;
alter table public.vending_machine add column machine_count integer;
alter table public.vending_machine add column fee_rate numeric(7,4);
update public.vending_machine set company_name = coalesce(nullif(operator_name, ''), machine_name), machine_count = 1, fee_rate = 0;
alter table public.vending_machine alter column company_name set not null;
alter table public.vending_machine alter column machine_count set not null;
alter table public.vending_machine alter column fee_rate set not null;
alter table public.vending_machine alter column machine_name drop not null;
alter table public.vending_machine add constraint vending_company_name_nonempty check (length(btrim(company_name)) > 0);
alter table public.vending_machine add constraint vending_machine_count_positive check (machine_count > 0);
alter table public.vending_machine add constraint vending_fee_rate_percent check (fee_rate between 0 and 100);
create unique index vending_machine_asset_company_idx on public.vending_machine(asset_id, company_name);
comment on table public.vending_machine is 'ビル・会社ごとの自販機台数とフィー料率のマスタ。';
comment on table public.vending_monthly_fee is 'ビル・会社ごとの月次販売フィー予定額。KANAMEISAI連携で登録する。';

-- Preserve the complete credit account so 4100-1 can be distinguished from other 1120 receipts.
alter table public.tenant_payment_journal_entry add column credit_account_code text;
alter table public.tenant_payment_journal_entry add column credit_subaccount_code text;

create table public.vending_payment_journal_entry (
  journal_month date not null references public.tenant_payment_monthly_import(journal_month) on delete cascade,
  source_row integer not null check (source_row > 1),
  asset_id uuid not null references public.asset_master(asset_id),
  payment_date date not null,
  amount numeric(14,0) not null check (amount > 0),
  description text not null default '',
  credit_account_code text not null check (credit_account_code = '4100'),
  credit_subaccount_code text not null check (credit_subaccount_code = '1'),
  primary key (journal_month, source_row)
);
create index vending_payment_journal_asset_month_idx on public.vending_payment_journal_entry(asset_id, journal_month);
alter table public.vending_payment_journal_entry enable row level security;
grant select on public.vending_payment_journal_entry to authenticated;
create policy vending_payment_journal_read on public.vending_payment_journal_entry for select to authenticated
  using (public.current_account_is_active());

create or replace function public.replace_all_tenant_payment_imports(p_journal_month date, p_file_name text, p_rows jsonb)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  asset record;
  item jsonb;
  target_asset uuid;
  imported_count integer := 0;
  asset_count integer := 0;
  request_id uuid;
  vending_rows jsonb := '[]'::jsonb;
begin
  if not public.current_account_is_active() then raise exception '利用権限がありません'; end if;
  if p_journal_month is null or p_journal_month <> date_trunc('month', p_journal_month)::date
     or nullif(trim(p_file_name),'') is null or jsonb_typeof(p_rows) <> 'array'
     or jsonb_array_length(p_rows) = 0 or jsonb_array_length(p_rows) > 10000 then raise exception '取込データが不正です'; end if;
  perform pg_advisory_xact_lock(hashtext('tenant-payment-import:' || p_journal_month::text));
  delete from public.tenant_payment_monthly_import where journal_month=p_journal_month;
  for asset in select asset_id,asset_code from public.asset_master where is_tenant_billing_enabled = true loop
    delete from public.tenant_payment_import where asset_id=asset.asset_id and journal_month=p_journal_month;
    insert into public.tenant_payment_import(asset_id,journal_month,file_name) values (asset.asset_id,p_journal_month,p_file_name);
    asset_count := asset_count + 1;
  end loop;
  for item in select value from jsonb_array_elements(p_rows) loop
    if (item->>'paymentDate')::date < p_journal_month or (item->>'paymentDate')::date >= (p_journal_month + interval '1 month')::date
       or (item->>'amount')::numeric <= 0 or (item->>'sourceRow')::integer <= 1 then raise exception '仕訳行の内容が不正です'; end if;
    select asset_id into target_asset from public.asset_master
     where is_tenant_billing_enabled = true and asset_code::text = item->>'assetCode';
    if target_asset is null then
      select asset_id into target_asset from public.asset_master
       where asset_code::text = item->>'assetCode'
         and exists (select 1 from public.vending_machine vm where vm.asset_id = asset_master.asset_id and vm.is_active);
      if target_asset is not null and item->>'creditAccountCode' = '4100' and item->>'creditSubaccountCode' = '1' then
        vending_rows := vending_rows || jsonb_build_array(jsonb_build_object('asset_id', target_asset, 'item', item));
      end if;
      continue;
    end if;
    if item->>'creditAccountCode' = '4100' and item->>'creditSubaccountCode' = '1'
       and exists (select 1 from public.vending_machine vm where vm.asset_id = target_asset and vm.is_active) then
      vending_rows := vending_rows || jsonb_build_array(jsonb_build_object('asset_id', target_asset, 'item', item));
    end if;
    insert into public.tenant_payment_journal_entry(asset_id,journal_month,source_row,voucher_number,payment_date,tenant_code,amount,description,credit_account_code,credit_subaccount_code)
    values (target_asset,p_journal_month,(item->>'sourceRow')::integer,coalesce(item->>'voucherNumber',''),
            (item->>'paymentDate')::date,coalesce(item->>'tenantCode',''),(item->>'amount')::numeric,coalesce(item->>'description',''),item->>'creditAccountCode',item->>'creditSubaccountCode');
    imported_count := imported_count + 1;
  end loop;
  if imported_count = 0 then raise exception 'テナント請求対象ビルの入金仕訳がありません'; end if;
  insert into public.tenant_payment_monthly_import(journal_month,file_name,row_count) values (p_journal_month,p_file_name,imported_count);
  for item in select value from jsonb_array_elements(vending_rows) loop
    insert into public.vending_payment_journal_entry(journal_month,source_row,asset_id,payment_date,amount,description,credit_account_code,credit_subaccount_code)
    values (p_journal_month,((item->'item')->>'sourceRow')::integer,(item->>'asset_id')::uuid,
            ((item->'item')->>'paymentDate')::date,((item->'item')->>'amount')::numeric,
            coalesce((item->'item')->>'description',''),'4100','1');
  end loop;
  update public.change_request set status='applied', resolved_at=now(), resolved_by=auth.uid(),
      applied_at=now(), applied_by=auth.uid(),
      resolution_payload=jsonb_build_object('file_name',p_file_name,'row_count',imported_count,'asset_count',asset_count)
   where source_type='manual' and request_type='tenant_payment_import'
     and source_record_key='tenant-payment-import:' || p_journal_month::text and status not in ('applied','excluded')
   returning change_request_id into request_id;
  if request_id is not null then
    insert into public.change_request_action_log(change_request_id,action_type,previous_status,next_status,details)
    values (request_id,'applied','open','applied',jsonb_build_object('row_count',imported_count,'file_name',p_file_name));
  end if;
  return jsonb_build_object('rowCount',imported_count,'assetCount',asset_count,'completedRequestId',request_id);
end;
$$;
