-- A parking contract created by a change request can have rent on its
-- lease unit before a parking_fee_history row has been entered. The rent
-- roll and invoice builder must not silently turn that amount into zero.
BEGIN;

DO $$
DECLARE
  function_sql text;
  old_expression text := 'coalesce(parking_fee.monthly_parking_fee, 0)';
  fallback_expression text := 'coalesce(parking_fee.monthly_parking_fee, case when snapshot.lease_contract_unit_id is not null and not exists (select 1 from public.parking_fee_history fee_any where fee_any.parking_lease_contract_unit_id = snapshot.lease_contract_unit_id) then coalesce(snapshot.monthly_rent_amount, 0) else 0 end)';
BEGIN
  SELECT pg_get_functiondef(oid) INTO function_sql
  FROM pg_proc
  WHERE oid = 'public.rent_roll_list_at_date(uuid,date)'::regprocedure;
  IF (length(function_sql) - length(replace(function_sql, old_expression, ''))) / length(old_expression) <> 3 THEN
    RAISE EXCEPTION 'rent_roll_list_at_date parking calculation changed; review before patching';
  END IF;
  EXECUTE replace(function_sql, old_expression, fallback_expression);
END $$;

-- Billing uses the contract rent only while no fee history exists.

COMMIT;

