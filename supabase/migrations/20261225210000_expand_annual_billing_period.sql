BEGIN;
-- Allow a twelve-month annual billing period to start in the previous, current, or next calendar year.
ALTER TABLE public.lease_contract
  DROP CONSTRAINT IF EXISTS lease_contract_annual_start_offset_check;
ALTER TABLE public.lease_contract
  ADD CONSTRAINT lease_contract_annual_start_offset_check
  CHECK (annual_start_offset BETWEEN -23 AND 12);
COMMENT ON COLUMN public.lease_contract.annual_start_offset IS
  '年払い開始月の請求月からの月差。終了月は開始月から11か月後。';
COMMIT;
