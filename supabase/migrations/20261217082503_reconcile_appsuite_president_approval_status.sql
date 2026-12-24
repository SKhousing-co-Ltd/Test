-- Rebuild the dedicated cache from the last synced source value when that field
-- is present. The cached column must not outlive an explicit blank value.
update public.appsuite_record
   set president_approval_status = case
     when coalesce(approval_status, '') ~ '(取消|取下)' then null
     else public.appsuite_text_value(raw_payload, '社長決裁')
   end
 where raw_payload ? '社長決裁'
   and (
     president_approval_status is distinct from public.appsuite_text_value(raw_payload, '社長決裁')
     or coalesce(approval_status, '') ~ '(取消|取下)' and president_approval_status is not null
   );
