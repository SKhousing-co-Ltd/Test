alter table public.garage_certificate_records
  add column if not exists batch_id uuid,
  add column if not exists quantity integer not null default 1 check (quantity > 0),
  add column if not exists unit_fee_amount numeric(12, 2) check (unit_fee_amount >= 0);

create index if not exists garage_certificate_records_batch_id_idx
  on public.garage_certificate_records(batch_id) where batch_id is not null;

comment on column public.garage_certificate_records.batch_id is '同じ追加操作で発行した複数契約の共通ID';
comment on column public.garage_certificate_records.quantity is '当該駐車場契約の発行部数';
comment on column public.garage_certificate_records.unit_fee_amount is '発行時点の契約別手数料（税抜）';
