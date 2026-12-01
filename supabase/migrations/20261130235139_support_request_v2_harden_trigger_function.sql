-- Trigger functions are invoked by the database trigger and must not be exposed as RPCs.
revoke all on function public.guard_support_request_v2_write() from public, anon, authenticated;
