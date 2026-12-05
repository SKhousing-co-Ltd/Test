-- Temporary reviewer resolution for the invoice workflow. Replace this function
-- with the Finance/Accounting department and manager-role lookup when roles exist.
create or replace function public.tenant_invoice_final_reviewer_id()
returns uuid language sql stable security definer set search_path = '' as $$
  select '6bb0a49b-a53f-40cf-9540-265aa99f465c'::uuid;
$$;
revoke all on function public.tenant_invoice_final_reviewer_id() from public, anon;
grant execute on function public.tenant_invoice_final_reviewer_id() to authenticated;

alter table public.change_request drop constraint ck_change_request_request_type;
alter table public.change_request add constraint ck_change_request_request_type check (request_type in (
  'contract_create','contract_update','contract_terminate','approval_cancel','contract_cancellation_review',
  'rent_roll_correction','master_data_correction','parking_fee_setup','contract_term_type_confirmation',
  'contract_renewal_due','fixed_term_contract_end','tenant_payment_import','invoice_approval','other'
));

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
  if v_settings.first_reviewer_user_id = auth.uid() then raise exception '作成者とビル担当承認者は別の利用者を指定してください'; end if;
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

create or replace function public.decide_tenant_invoice_approval(
  p_change_request_id uuid, p_approve boolean, p_note text default null
) returns text language plpgsql security definer set search_path = '' as $$
declare
  v_request public.change_request%rowtype;
  v_payload jsonb;
  v_sheet jsonb;
  v_statuses jsonb;
  v_key text;
  v_now text := now()::text;
begin
  if auth.uid() is null or not public.current_account_is_active() then raise exception '有効な利用者でログインしてください'; end if;
  if p_approve is null then raise exception '承認または差戻しを指定してください'; end if;
  select * into v_request from public.change_request where change_request_id = p_change_request_id for update;
  if not found or v_request.request_type <> 'invoice_approval' or v_request.status not in ('open','in_review') then raise exception '承認可能な依頼がありません'; end if;
  if v_request.assigned_to is distinct from auth.uid() then raise exception '現在の承認担当者ではありません'; end if;
  perform set_config('app.tenant_invoice_approval_decision', 'on', true);
  v_payload := v_request.source_payload;
  if not p_approve then
    update public.change_request set status = 'excluded', summary = '差戻し: ' || coalesce(nullif(trim(p_note), ''), '理由未入力'), updated_by = auth.uid()
      where change_request_id = p_change_request_id;
    insert into public.change_request_action_log (change_request_id, action_type, previous_status, next_status, details, performed_by)
      values (p_change_request_id, 'excluded', v_request.status, 'excluded', jsonb_build_object('note', coalesce(p_note, '')), auth.uid());
    return 'rejected';
  end if;
  if v_request.status = 'open' then
    update public.change_request set status = 'in_review', assigned_to = (v_payload->>'final_reviewer_user_id')::uuid,
      summary = '総務経理部上長の承認待ち', updated_by = auth.uid() where change_request_id = p_change_request_id;
    insert into public.change_request_action_log (change_request_id, action_type, previous_status, next_status, details, performed_by)
      values (p_change_request_id, 'status_changed', 'open', 'in_review', jsonb_build_object('note', coalesce(p_note, '')), auth.uid());
    return 'pending_final';
  end if;
  select sheet into v_sheet from public.tenant_invoice_sheet
    where asset_id = (v_payload->>'asset_id')::uuid and billing_month = (v_payload->>'billing_month')::date for update;
  if v_sheet is distinct from v_payload->'sheet_snapshot' then raise exception '申請後に請求書が変更されました。差戻して再申請してください'; end if;
  v_statuses := coalesce(v_sheet->'invoiceStatuses', '{}'::jsonb);
  for v_key in select jsonb_array_elements_text(v_payload->'invoice_keys') loop
    v_statuses := jsonb_set(v_statuses, array[v_key], jsonb_build_object('state', 'issued', 'issuedAt', v_now), true);
  end loop;
  v_sheet := jsonb_set(jsonb_set(v_sheet, '{invoiceStatuses}', v_statuses, true), '{invoiceIssueDate}', to_jsonb(v_payload->>'issue_date'), true);
  update public.tenant_invoice_sheet set sheet = v_sheet, saved_at = now(), saved_by = auth.uid()
    where asset_id = (v_payload->>'asset_id')::uuid and billing_month = (v_payload->>'billing_month')::date;
  update public.change_request set status = 'applied', summary = '請求書の承認完了',
    resolved_at = now(), resolved_by = auth.uid(), applied_at = now(), applied_by = auth.uid(), updated_by = auth.uid()
    where change_request_id = p_change_request_id;
  insert into public.change_request_action_log (change_request_id, action_type, previous_status, next_status, details, performed_by)
    values (p_change_request_id, 'applied', 'in_review', 'applied', jsonb_build_object('note', coalesce(p_note, '')), auth.uid());
  return 'approved';
end;
$$;
revoke all on function public.decide_tenant_invoice_approval(uuid,boolean,text) from public, anon;
grant execute on function public.decide_tenant_invoice_approval(uuid,boolean,text) to authenticated;

create or replace function public.guard_tenant_invoice_approval_update()
returns trigger language plpgsql set search_path = '' as $$
begin
  if old.request_type = 'invoice_approval' and current_setting('app.tenant_invoice_approval_decision', true) is distinct from 'on' then
    raise exception '請求書承認は専用の承認操作で処理してください';
  end if;
  return new;
end;
$$;
create trigger guard_tenant_invoice_approval_update before update on public.change_request
for each row execute function public.guard_tenant_invoice_approval_update();
