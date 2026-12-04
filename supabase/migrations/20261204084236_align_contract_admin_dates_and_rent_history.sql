-- 契約台帳から登録する契約期間を区画期間へ反映し、賃料履歴を初期化する。

-- 通常の契約では契約期間を区画期間の初期値として使う。
-- 区画単位で異なる日付が明示されている場合は、その値を維持する。
create or replace function public.set_contract_unit_default_dates()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_start_date date;
  v_end_date date;
begin
  select contract_start_date, contract_end_date
    into v_start_date, v_end_date
    from public.lease_contract
   where lease_contract_id = new.lease_contract_id;

  new.lease_start_date := coalesce(new.lease_start_date, v_start_date);
  new.lease_end_date := coalesce(new.lease_end_date, v_end_date);
  return new;
end;
$$;

drop trigger if exists set_contract_unit_default_dates_on_insert on public.lease_contract_unit;
create trigger set_contract_unit_default_dates_on_insert
before insert on public.lease_contract_unit
for each row execute function public.set_contract_unit_default_dates();

create or replace function public.sync_contract_dates_to_default_units()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.contract_start_date is distinct from old.contract_start_date
     or new.contract_end_date is distinct from old.contract_end_date then
    update public.lease_contract_unit unit
       set lease_start_date = case
             when unit.lease_start_date is null or unit.lease_start_date = old.contract_start_date
               then new.contract_start_date else unit.lease_start_date end,
           lease_end_date = case
             when unit.lease_end_date is null or unit.lease_end_date = old.contract_end_date
               then new.contract_end_date else unit.lease_end_date end,
           updated_at = now()
     where unit.lease_contract_id = new.lease_contract_id;
  end if;
  return new;
end;
$$;

drop trigger if exists sync_contract_dates_to_default_units on public.lease_contract;
create trigger sync_contract_dates_to_default_units
after update of contract_start_date, contract_end_date
on public.lease_contract
for each row execute function public.sync_contract_dates_to_default_units();

-- 新規の契約区画に初回賃料履歴を作る。開始日がない契約や賃料なしは対象外。
create or replace function public.create_contract_unit_initial_rent_term()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_contract_start_date date;
  v_contract_end_date date;
  v_effective_from date;
begin
  if new.monthly_rent_amount is null then return new; end if;

  select contract_start_date, contract_end_date
    into v_contract_start_date, v_contract_end_date
    from public.lease_contract
   where lease_contract_id = new.lease_contract_id;
  v_effective_from := coalesce(new.lease_start_date, v_contract_start_date);
  if v_effective_from is null then return new; end if;

  insert into public.lease_contract_unit_term (
    lease_contract_unit_id, effective_from, effective_to, monthly_rent_amount,
    monthly_common_charge_amount, deposit_amount, security_deposit_amount,
    key_money_amount, renewal_fee_amount
  ) values (
    new.lease_contract_unit_id, v_effective_from,
    coalesce(new.lease_end_date, v_contract_end_date), new.monthly_rent_amount,
    new.monthly_common_charge_amount, new.deposit_amount, new.security_deposit_amount,
    new.key_money_amount, new.renewal_fee_amount
  ) on conflict (lease_contract_unit_id, effective_from) do nothing;
  return new;
end;
$$;

drop trigger if exists create_contract_unit_initial_rent_term on public.lease_contract_unit;
create trigger create_contract_unit_initial_rent_term
after insert on public.lease_contract_unit
for each row execute function public.create_contract_unit_initial_rent_term();

-- 過去の契約区画で未設定の日付だけを契約期間から補う。
update public.lease_contract_unit unit
   set lease_start_date = coalesce(unit.lease_start_date, contract.contract_start_date),
       lease_end_date = coalesce(unit.lease_end_date, contract.contract_end_date),
       updated_at = now()
  from public.lease_contract contract
 where contract.lease_contract_id = unit.lease_contract_id
   and ((unit.lease_start_date is null and contract.contract_start_date is not null)
     or (unit.lease_end_date is null and contract.contract_end_date is not null));

-- 履歴のない契約区画は現行賃料を契約開始日からの履歴として補完し、由来を監査記録に残す。
-- change_request_id がないログ行は、個別の申請ではなく初期データ補完を示す。
alter table public.lease_contract_unit_rent_change_log
  alter column change_request_id drop not null;

do $$
declare
  v_unit record;
  v_reason constant text := '現状賃料を契約開始日から補完、契約当初の金額とは異なる場合があります';
begin
  for v_unit in
    select unit.*, contract.contract_start_date, contract.contract_end_date
      from public.lease_contract_unit unit
      join public.lease_contract contract on contract.lease_contract_id = unit.lease_contract_id
     where unit.monthly_rent_amount is not null
       and contract.contract_start_date is not null
       and coalesce(unit.lease_start_date, contract.contract_start_date)
           <= coalesce(unit.lease_end_date, contract.contract_end_date, 'infinity'::date)
       and not exists (
         select 1 from public.lease_contract_unit_term term
          where term.lease_contract_unit_id = unit.lease_contract_unit_id
       )
  loop
    insert into public.lease_contract_unit_term (
      lease_contract_unit_id, effective_from, effective_to, monthly_rent_amount,
      monthly_common_charge_amount, deposit_amount, security_deposit_amount,
      key_money_amount, renewal_fee_amount
    ) values (
      v_unit.lease_contract_unit_id, v_unit.contract_start_date,
      coalesce(v_unit.lease_end_date, v_unit.contract_end_date), v_unit.monthly_rent_amount,
      v_unit.monthly_common_charge_amount, v_unit.deposit_amount, v_unit.security_deposit_amount,
      v_unit.key_money_amount, v_unit.renewal_fee_amount
    );

    insert into public.lease_contract_unit_rent_change_log (
      lease_contract_unit_id, change_request_id, effective_from, change_action,
      before_values, after_values, reason
    ) values (
      v_unit.lease_contract_unit_id, null, v_unit.contract_start_date, 'scheduled', null,
      jsonb_build_object('monthly_rent_amount', v_unit.monthly_rent_amount,
                         'monthly_common_charge_amount', v_unit.monthly_common_charge_amount), v_reason
    );
  end loop;
end;
$$;

comment on column public.lease_contract_unit_rent_change_log.change_request_id is
  '履歴変更申請。契約開始日時点の現状額を補完した初期履歴ではNULL。';
