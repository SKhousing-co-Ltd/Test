-- The source management sheet uses ※ where machine count or fee rate is still unknown.
alter table public.vending_machine alter column machine_count drop not null;
alter table public.vending_machine alter column fee_rate drop not null;
