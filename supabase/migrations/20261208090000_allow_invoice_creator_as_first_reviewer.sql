-- Allow the requester to receive and decide the first approval task.
-- Assignment and decision authorization remain bound to first_reviewer_user_id.
create or replace function public.submit_tenant_invoice_approval(
  p_asset_id uuid, p_billing_month date, p_issue_date date, p_invoice_keys text[]
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_settings public.asset_tenant_billing_settings%rowtype;
  v_sheet jsonb;
  v_asset_name text;
  v_request_id uuid;
  v_final uuid := public.tenant_invoice_final_reviewer_id();
  v_key text;
begin
  if auth.uid() is null or not public.current_account_is_active() then raise exception '有効な利用者でログインしてください'; end if;
  if p_billing_month <> date_trunc('month', p_billing_month)::date then raise exception '請求月が不正です'; end if;
  if p_issue_date is null or coalesce(array_length(p_invoice_keys, 1), 0) = 0 then raise exception '発行予定日と対象請求書を指定してください'; end if;
  select * into v_settings from public.asset_tenant_billing_settings where asset_id = p_asset_id;
  if v_settings.first_reviewer_user_id is null then raise exception 'ビル担当承認者が未設定です'; end if;
  if v_settings.first_reviewer_user_id = v_final then raise exception 'ビル担当承認者と総務経理部上長は別の利用者を指定してください'; end if;
  if not exists (select 1 from public.user_profiles where user_id = v_final and account_status = 'active') then raise exception '井上泰吾さんの有効なアカウントが見つかりません'; end if;
  select sheet into v_sheet from public.tenant_invoice_sheet where asset_id = p_asset_id and billing_month = p_billing_month for update;
  if v_sheet is null then raise exception '請求書作成の内容を先に保存してください'; end if;
  foreach v_key in array p_invoice_keys loop
    if not exists (select 1 from jsonb_array_elements(v_sheet->'rows') r where r->>'invoiceKey' = v_key and coalesce(r->>'billedByAssetId', '') = '') then
      raise exception '対象請求書が保存内容にありません: %', v_key;
    end if;
    if v_sheet->'invoiceStatuses'->v_key->>'state' = 'issued' then raise exception '確定済みの請求書は申請できません'; end if;
  end loop;
  if exists (select 1 from public.change_request where request_type = 'invoice_approval' and source_record_key = p_asset_id::text || ':' || p_billing_month::text and status in ('open','in_review')) then
    raise exception 'この月の請求書は承認中です';
  end if;
  select coalesce(short_name, asset_name) into v_asset_name from public.asset_master where asset_id = p_asset_id;
  insert into public.change_request (
    source_type, source_record_key, request_type, status, title, summary,
    source_payload, proposed_payload, assigned_to, created_by, updated_by
  ) values (
    'manual', p_asset_id::text || ':' || p_billing_month::text, 'invoice_approval', 'open',
    coalesce(v_asset_name, '物件') || ' ' || to_char(p_billing_month, 'YYYY年MM月') || ' 請求書承認',
    'ビル担当承認者の確認待ち',
    jsonb_build_object('asset_id', p_asset_id, 'billing_month', p_billing_month, 'issue_date', p_issue_date,
      'invoice_keys', to_jsonb(p_invoice_keys), 'sheet_snapshot', v_sheet,
      'first_reviewer_user_id', v_settings.first_reviewer_user_id, 'final_reviewer_user_id', v_final,
      '物件名', coalesce(v_asset_name, ''), '申請内容', '請求書の承認'),
    '{}'::jsonb, v_settings.first_reviewer_user_id, auth.uid(), auth.uid()
  ) returning change_request_id into v_request_id;
  return v_request_id;
end;
$$;
revoke all on function public.submit_tenant_invoice_approval(uuid,date,date,text[]) from public, anon;
grant execute on function public.submit_tenant_invoice_approval(uuid,date,date,text[]) to authenticated;
