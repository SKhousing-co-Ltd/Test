-- One journal is imported each month for all assets enabled for tenant billing.
create table public.tenant_payment_monthly_import (
  journal_month date primary key check (journal_month = date_trunc('month', journal_month)::date),
  file_name text not null,
  row_count integer not null check (row_count > 0),
  imported_at timestamptz not null default now(),
  imported_by uuid not null default auth.uid() references auth.users(id)
);
alter table public.tenant_payment_monthly_import enable row level security;
grant select on public.tenant_payment_monthly_import to authenticated;
create policy tenant_payment_monthly_import_read on public.tenant_payment_monthly_import
  for select to authenticated using (public.current_account_is_active());

alter table public.change_request drop constraint ck_change_request_request_type;
alter table public.change_request add constraint ck_change_request_request_type check (request_type in (
  'contract_create','contract_update','contract_terminate','approval_cancel','contract_cancellation_review',
  'rent_roll_correction','master_data_correction','parking_fee_setup','contract_term_type_confirmation',
  'contract_renewal_due','fixed_term_contract_end','tenant_payment_import','other'
));

-- This mirrors the application's Japanese holiday rules for scheduled billing dates.
create function public.tenant_payment_is_business_day(p_day date)
returns boolean language plpgsql immutable set search_path = pg_catalog as $$
declare
  y integer := extract(year from p_day)::integer;
  first_day date;
  named date[];
  holiday date;
  substitute date;
  nth_monday integer;
begin
  if extract(isodow from p_day) in (6,7) then return false; end if;
  first_day := make_date(y,1,1);
  nth_monday := 1 + mod(8 - extract(dow from first_day)::integer,7) + 7;
  named := array[
    first_day, make_date(y,1,nth_monday), make_date(y,2,11), make_date(y,2,23),
    make_date(y,3,floor(20.8431 + 0.242194*(y-1980) - floor((y-1980)/4.0))::integer),
    make_date(y,4,29), make_date(y,5,3), make_date(y,5,4), make_date(y,5,5),
    make_date(y,7,1 + mod(8 - extract(dow from make_date(y,7,1))::integer,7) + 14),
    make_date(y,8,11),
    make_date(y,9,1 + mod(8 - extract(dow from make_date(y,9,1))::integer,7) + 14),
    make_date(y,9,floor(23.2488 + 0.242194*(y-1980) - floor((y-1980)/4.0))::integer),
    make_date(y,10,1 + mod(8 - extract(dow from make_date(y,10,1))::integer,7) + 7),
    make_date(y,11,3), make_date(y,11,23)
  ];
  if p_day = any(named) then return false; end if;
  foreach holiday in array named loop
    if extract(dow from holiday) = 0 then
      substitute := holiday + 1;
      while substitute = any(named) loop substitute := substitute + 1; end loop;
      if p_day = substitute then return false; end if;
    end if;
    if holiday + 2 = any(named) and p_day = holiday + 1 then return false; end if;
  end loop;
  return true;
end;
$$;

create function public.enqueue_tenant_payment_import_request(p_today date default (now() at time zone 'Asia/Tokyo')::date)
returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare
  first_day date := date_trunc('month', p_today)::date;
  v_journal_month date := (date_trunc('month', p_today) - interval '1 month')::date;
  request_id uuid;
begin
  if not public.tenant_payment_is_business_day(p_today) then return null; end if;
  if exists (select 1 from generate_series(first_day, p_today - 1, interval '1 day') as days(day)
             where public.tenant_payment_is_business_day(days.day::date)) then return null; end if;
  if exists (select 1 from public.tenant_payment_monthly_import where journal_month = v_journal_month) then return null; end if;
  select change_request_id into request_id from public.change_request
   where source_type='manual' and request_type='tenant_payment_import'
     and source_record_key='tenant-payment-import:' || v_journal_month::text limit 1;
  if request_id is not null then return request_id; end if;
  insert into public.change_request(source_type,source_record_key,request_type,status,title,summary,source_payload,proposed_payload,resolution_payload)
  values ('manual','tenant-payment-import:' || v_journal_month::text,'tenant_payment_import','open',
          to_char(v_journal_month,'YYYY年MM月') || '分 仕訳日記帳の入金取込',
          '全ビル分の仕訳日記帳を取り込みます。担当部署の指定は組織図の整備後に追加します。',
          jsonb_build_object('journal_month',v_journal_month), '{}'::jsonb, '{}'::jsonb)
  returning change_request_id into request_id;
  return request_id;
end;
$$;
revoke all on function public.enqueue_tenant_payment_import_request(date) from public, anon, authenticated;

create function public.replace_all_tenant_payment_imports(p_journal_month date, p_file_name text, p_rows jsonb)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  asset record;
  item jsonb;
  target_asset uuid;
  imported_count integer := 0;
  asset_count integer := 0;
  request_id uuid;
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
    if target_asset is null then continue; end if;
    insert into public.tenant_payment_journal_entry(asset_id,journal_month,source_row,voucher_number,payment_date,tenant_code,amount,description)
    values (target_asset,p_journal_month,(item->>'sourceRow')::integer,coalesce(item->>'voucherNumber',''),
            (item->>'paymentDate')::date,coalesce(item->>'tenantCode',''),(item->>'amount')::numeric,coalesce(item->>'description',''));
    imported_count := imported_count + 1;
  end loop;
  if imported_count = 0 then raise exception 'テナント請求対象ビルの入金仕訳がありません'; end if;
  insert into public.tenant_payment_monthly_import(journal_month,file_name,row_count) values (p_journal_month,p_file_name,imported_count);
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
revoke all on function public.replace_all_tenant_payment_imports(date,text,jsonb) from public;
grant execute on function public.replace_all_tenant_payment_imports(date,text,jsonb) to authenticated;
revoke execute on function public.replace_tenant_payment_import(uuid,date,text,jsonb) from authenticated;

do $$
declare job_id bigint;
begin
  select jobid into job_id from cron.job where jobname='tenant-payment-import-monthly-request';
  if job_id is null then
    perform cron.schedule('tenant-payment-import-monthly-request','15 0 * * *',
      'select public.enqueue_tenant_payment_import_request((now() at time zone ''Asia/Tokyo'')::date);');
  else
    perform cron.alter_job(job_id := job_id, schedule := '15 0 * * *',
      command := 'select public.enqueue_tenant_payment_import_request((now() at time zone ''Asia/Tokyo'')::date);', active := true);
  end if;
end;
$$;
