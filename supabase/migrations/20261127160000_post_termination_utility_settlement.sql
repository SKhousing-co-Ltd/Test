-- The termination request chooses how each contract unit is billed after its final rent invoice.
create table public.lease_contract_unit_termination_billing (
  lease_contract_unit_id uuid primary key references public.lease_contract_unit(lease_contract_unit_id) on delete cascade,
  change_request_id uuid not null references public.change_request(change_request_id),
  billing_method text not null check (billing_method in ('direct', 'deposit_settlement')),
  settlement_start_month date check (settlement_start_month = date_trunc('month', settlement_start_month)::date),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (billing_method = 'direct' or settlement_start_month is not null)
);
create index lease_contract_unit_termination_billing_month_idx on public.lease_contract_unit_termination_billing(settlement_start_month);
alter table public.lease_contract_unit_termination_billing enable row level security;
grant select on public.lease_contract_unit_termination_billing to authenticated;
create policy lease_contract_unit_termination_billing_read on public.lease_contract_unit_termination_billing
  for select to authenticated using (public.current_account_is_active());

create function public.record_termination_billing_from_workflow()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
  selection jsonb;
  target_unit uuid;
  method text;
  start_month date;
begin
  for selection in select value from jsonb_array_elements(new.contract_selections) loop
    if not selection ? 'post_termination_method' then continue; end if;
    method := selection->>'post_termination_method';
    if method not in ('direct', 'deposit_settlement') then raise exception '退去後費用の処理方法が不正です'; end if;
    start_month := nullif(selection->>'settlement_start_month', '')::date;
    if method = 'deposit_settlement' and (start_month is null or start_month <> date_trunc('month', start_month)::date) then
      raise exception '敷金精算の開始月を確認してください';
    end if;
    for target_unit in
      select contract_unit.lease_contract_unit_id
      from public.lease_contract_unit contract_unit
      join public.unit_master unit on unit.unit_id = contract_unit.unit_id
      where contract_unit.lease_contract_id = (selection->>'lease_contract_id')::uuid
        and unit.unit_type <> 'parking'
        and (new.target_scope = 'contract' or contract_unit.lease_contract_unit_id in (
          select value::uuid from jsonb_array_elements_text(coalesce(selection->'lease_contract_unit_ids', '[]'::jsonb))
        ))
    loop
      insert into public.lease_contract_unit_termination_billing
        (lease_contract_unit_id, change_request_id, billing_method, settlement_start_month)
      values (target_unit, new.change_request_id, method, case when method = 'deposit_settlement' then start_month else null end)
      on conflict (lease_contract_unit_id) do update set
        change_request_id = excluded.change_request_id,
        billing_method = excluded.billing_method,
        settlement_start_month = excluded.settlement_start_month,
        updated_at = now();
    end loop;
  end loop;
  return new;
end;
$$;
create trigger record_termination_billing_from_workflow
  after insert on public.appsuite_termination_workflow
  for each row execute function public.record_termination_billing_from_workflow();

alter table public.meter_reading_confirmed_amount
  add column settlement_lease_contract_unit_id uuid references public.lease_contract_unit(lease_contract_unit_id);

create or replace function public.confirm_kanameter_month_with_amounts(p_asset_id uuid, p_billing_month date, p_amounts jsonb)
returns timestamptz language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_month date := date_trunc('month', p_billing_month)::date;
  v_confirmed_at timestamptz := now();
begin
  if auth.uid() is null or not public.current_account_is_active() then raise exception 'KANAMETERを利用する権限がありません'; end if;
  if jsonb_typeof(coalesce(p_amounts, '[]'::jsonb)) <> 'array' then raise exception '確定明細の形式が正しくありません'; end if;
  if not exists (select 1 from public.meter_reading_entry where asset_id=p_asset_id and billing_month=v_month) then
    raise exception '確定できる検針データがありません';
  end if;
  delete from public.meter_reading_confirmed_amount where asset_id=p_asset_id and billing_month=v_month;
  insert into public.meter_reading_confirmed_amount (
    asset_id,billing_month,meter_reading_contract_id,settlement_lease_contract_unit_id,tenant_id,tenant_name,
    row_no,invoice_number,category,source_kind,source_id,source_name,
    asset_billing_line_item_id,line_item_name,usage_amount,usage_unit,unit_price,
    show_unit_price_on_invoice,show_usage_on_invoice,amount,amount_rounding_mode,
    usage_rounding_digits,usage_rounding_mode,tax_mode,tax_rate,service_month,source_meter_id,line_sequence
  )
  select p_asset_id,v_month,amount.meter_reading_contract_id,amount.settlement_lease_contract_unit_id,
    amount.tenant_id,amount.tenant_name,amount.row_no,amount.invoice_number,amount.category,
    amount.source_kind,amount.source_id,amount.source_name,amount.asset_billing_line_item_id,
    amount.line_item_name,amount.usage_amount,amount.usage_unit,amount.unit_price,
    coalesce(amount.show_unit_price_on_invoice,true),coalesce(amount.show_usage_on_invoice,true),
    amount.amount,amount.amount_rounding_mode,amount.usage_rounding_digits,
    amount.usage_rounding_mode,amount.tax_mode,amount.tax_rate,amount.service_month,
    amount.source_meter_id,coalesce(amount.line_sequence,1)
  from jsonb_to_recordset(coalesce(p_amounts,'[]'::jsonb)) as amount(
    meter_reading_contract_id uuid,settlement_lease_contract_unit_id uuid,tenant_id uuid,tenant_name varchar(200),
    row_no smallint,invoice_number smallint,category varchar(10),source_kind varchar(10),
    source_id uuid,source_name varchar(100),asset_billing_line_item_id uuid,line_item_name varchar(200),
    usage_amount numeric(14,3),usage_unit varchar(10),unit_price numeric(12,4),
    show_unit_price_on_invoice boolean,show_usage_on_invoice boolean,amount numeric(12,0),
    amount_rounding_mode varchar(10),usage_rounding_digits smallint,usage_rounding_mode varchar(10),
    tax_mode varchar(10),tax_rate numeric(5,4),service_month date,source_meter_id uuid,line_sequence smallint
  );
  update public.meter_reading_month set status='confirmed',confirmed_at=v_confirmed_at,updated_at=v_confirmed_at
   where asset_id=p_asset_id and billing_month=v_month;
  return v_confirmed_at;
end;
$$;
