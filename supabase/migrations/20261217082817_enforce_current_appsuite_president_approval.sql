create or replace function public.sync_current_appsuite_president_approval()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if coalesce(new.approval_status, '') ~ '(取消|取下)' then
    new.president_approval_status := null;
  elsif new.raw_payload ? '社長決裁' then
    new.president_approval_status := public.appsuite_text_value(new.raw_payload, '社長決裁');
  end if;
  return new;
end;
$$;

create trigger sync_current_appsuite_president_approval
before insert or update of raw_payload, approval_status, president_approval_status
on public.appsuite_record
for each row
execute function public.sync_current_appsuite_president_approval();
