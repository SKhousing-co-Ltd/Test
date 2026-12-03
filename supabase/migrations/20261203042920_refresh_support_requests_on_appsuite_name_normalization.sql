drop trigger if exists enqueue_support_request_v2_from_appsuite on public.appsuite_record;
create trigger enqueue_support_request_v2_from_appsuite
  after insert or update of president_approval_status, ringi_number, raw_payload, is_present, is_cancelled,
    president_approval_fetched_at, property_name, tenant_name
  on public.appsuite_record for each row execute function public.enqueue_support_request_v2_from_appsuite();
