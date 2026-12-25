BEGIN;
ALTER TABLE public.lease_contract DROP CONSTRAINT IF EXISTS lease_contract_annual_start_offset_check;
ALTER TABLE public.lease_contract ADD CONSTRAINT lease_contract_annual_start_offset_check CHECK (annual_start_offset BETWEEN -23 AND 23);
COMMIT;
