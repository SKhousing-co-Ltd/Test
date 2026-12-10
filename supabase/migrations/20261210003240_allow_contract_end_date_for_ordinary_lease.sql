alter table public.lease_contract
  drop constraint ck_lease_contract_term_dates;

alter table public.lease_contract
  add constraint ck_lease_contract_term_dates check (
    ((lease_term_type)::text is distinct from 'fixed_term'::text or contract_end_date is not null)
    and ((lease_term_type)::text is distinct from 'fixed_term'::text or renewal_due_date is null)
    and (renewal_due_date is null or (lease_term_type)::text = 'ordinary'::text)
    and (renewal_due_date is null or contract_start_date is null or renewal_due_date >= contract_start_date)
    and (actual_end_date is null or contract_start_date is null or actual_end_date >= contract_start_date)
    and ((lease_term_type)::text is distinct from 'fixed_term'::text or actual_end_date is null or actual_end_date <= contract_end_date)
    and ((contract_type)::text is distinct from 'parking'::text or (lease_term_type is null and renewal_due_date is null and actual_end_date is null and renewed_from_contract_id is null))
  );
