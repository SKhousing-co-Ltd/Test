-- ビルの明細項目に属さない請求の割当先コード。
alter table public.billing_code_allocation_group
  add column other_billing_code_id uuid references public.billing_code(billing_code_id) on delete set null;
