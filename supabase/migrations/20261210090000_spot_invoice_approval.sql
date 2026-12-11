CREATE OR REPLACE FUNCTION public.submit_spot_invoice_approval(
  p_asset_id uuid, p_billing_month date, p_issue_date date, p_sources jsonb
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE
  v_settings public.asset_tenant_billing_settings%rowtype;
  v_final uuid := public.tenant_invoice_final_reviewer_id();
  v_source jsonb;
  v_sheet jsonb;
  v_snapshots jsonb := '[]'::jsonb;
  v_spot_id text;
  v_asset_name text;
  v_request_id uuid;
BEGIN
  IF auth.uid() IS NULL OR NOT public.current_account_is_active() THEN RAISE EXCEPTION '有効な利用者でログインしてください'; END IF;
  IF p_billing_month <> date_trunc('month', p_billing_month)::date THEN RAISE EXCEPTION '確定月が不正です'; END IF;
  IF p_issue_date IS NULL OR jsonb_typeof(p_sources) <> 'array' OR jsonb_array_length(p_sources) = 0 THEN
    RAISE EXCEPTION '発行予定日と対象請求書を指定してください';
  END IF;
  SELECT * INTO v_settings FROM public.asset_tenant_billing_settings WHERE asset_id = p_asset_id;
  IF v_settings.first_reviewer_user_id IS NULL THEN RAISE EXCEPTION 'ビル担当承認者が未設定です'; END IF;
  IF v_settings.first_reviewer_user_id = v_final THEN RAISE EXCEPTION 'ビル担当承認者と総務経理部上長は別の利用者を指定してください'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.user_profiles WHERE user_id = v_final AND account_status = 'active') THEN
    RAISE EXCEPTION '井上泰吾さんの有効なアカウントが見つかりません';
  END IF;
  IF EXISTS (SELECT 1 FROM public.change_request WHERE request_type = 'invoice_approval'
    AND source_payload->>'mode' = 'spot' AND source_payload->>'asset_id' = p_asset_id::text
    AND status IN ('open', 'in_review')) THEN RAISE EXCEPTION 'この物件のスポット請求書は承認中です'; END IF;
  FOR v_source IN SELECT value FROM jsonb_array_elements(p_sources) LOOP
    IF (v_source->>'source_month')::date > p_billing_month THEN
      RAISE EXCEPTION '登録前の月にはスポット請求書を確定できません';
    END IF;
    IF jsonb_typeof(v_source->'spot_ids') <> 'array' OR jsonb_array_length(v_source->'spot_ids') = 0 THEN
      RAISE EXCEPTION '対象のスポット請求書がありません';
    END IF;
    SELECT sheet INTO v_sheet FROM public.tenant_invoice_sheet
      WHERE asset_id = p_asset_id AND billing_month = (v_source->>'source_month')::date FOR UPDATE;
    IF v_sheet IS NULL THEN RAISE EXCEPTION 'スポット請求書の保存元がありません'; END IF;
    FOR v_spot_id IN SELECT jsonb_array_elements_text(v_source->'spot_ids') LOOP
      IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(v_sheet->'spotInvoices','[]'::jsonb)) spot
        WHERE spot->>'id' = v_spot_id AND spot->>'state' IN ('draft','reissuing')) THEN
        RAISE EXCEPTION '対象のスポット請求書が保存内容にありません: %', v_spot_id;
      END IF;
    END LOOP;
    v_snapshots := v_snapshots || jsonb_build_array(jsonb_set(v_source, '{sheet_snapshot}', v_sheet, true));
  END LOOP;
  SELECT coalesce(short_name, asset_name) INTO v_asset_name FROM public.asset_master WHERE asset_id = p_asset_id;
  INSERT INTO public.change_request (source_type, source_record_key, request_type, status, title, summary,
    source_payload, proposed_payload, assigned_to, created_by, updated_by)
  VALUES ('manual', p_asset_id::text || ':' || p_billing_month::text || ':spot', 'invoice_approval', 'open',
    coalesce(v_asset_name, '物件') || ' ' || to_char(p_billing_month, 'YYYY年MM月') || ' スポット請求書承認',
    'ビル担当承認者の確認待ち',
    jsonb_build_object('mode','spot','asset_id',p_asset_id,'billing_month',p_billing_month,'issue_date',p_issue_date,
      'sources',v_snapshots,'first_reviewer_user_id',v_settings.first_reviewer_user_id,'final_reviewer_user_id',v_final,
      '物件名',coalesce(v_asset_name,''),'申請内容','スポット請求書の承認'),
    '{}'::jsonb, v_settings.first_reviewer_user_id, auth.uid(), auth.uid())
  RETURNING change_request_id INTO v_request_id;
  RETURN v_request_id;
END;
$$;

REVOKE ALL ON FUNCTION public.submit_spot_invoice_approval(uuid,date,date,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.submit_spot_invoice_approval(uuid,date,date,jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.decide_tenant_invoice_approval(p_change_request_id uuid, p_approve boolean, p_note text DEFAULT NULL)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE
  v_request public.change_request%rowtype;
  v_payload jsonb;
  v_source jsonb;
  v_sheet jsonb;
  v_spots jsonb;
  v_statuses jsonb;
  v_key text;
  v_now text := now()::text;
BEGIN
  IF auth.uid() IS NULL OR NOT public.current_account_is_active() THEN RAISE EXCEPTION '有効な利用者でログインしてください'; END IF;
  IF p_approve IS NULL THEN RAISE EXCEPTION '承認または差戻しを指定してください'; END IF;
  SELECT * INTO v_request FROM public.change_request WHERE change_request_id = p_change_request_id FOR UPDATE;
  IF NOT FOUND OR v_request.request_type <> 'invoice_approval' OR v_request.status NOT IN ('open','in_review') THEN RAISE EXCEPTION '承認可能な依頼がありません'; END IF;
  IF v_request.assigned_to IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION '現在の承認担当者ではありません'; END IF;
  PERFORM set_config('app.tenant_invoice_approval_decision', 'on', true);
  v_payload := v_request.source_payload;
  IF NOT p_approve THEN
    UPDATE public.change_request SET status = 'excluded', summary = '差戻し: ' || coalesce(nullif(trim(p_note), ''), '理由未入力'), updated_by = auth.uid()
      WHERE change_request_id = p_change_request_id;
    INSERT INTO public.change_request_action_log (change_request_id, action_type, previous_status, next_status, details, performed_by)
      VALUES (p_change_request_id, 'excluded', v_request.status, 'excluded', jsonb_build_object('note', coalesce(p_note, '')), auth.uid());
    RETURN 'rejected';
  END IF;
  IF v_request.status = 'open' THEN
    UPDATE public.change_request SET status = 'in_review', assigned_to = (v_payload->>'final_reviewer_user_id')::uuid,
      summary = '総務経理部上長の承認待ち', updated_by = auth.uid() WHERE change_request_id = p_change_request_id;
    INSERT INTO public.change_request_action_log (change_request_id, action_type, previous_status, next_status, details, performed_by)
      VALUES (p_change_request_id, 'status_changed', 'open', 'in_review', jsonb_build_object('note', coalesce(p_note, '')), auth.uid());
    RETURN 'pending_final';
  END IF;
  IF v_payload->>'mode' = 'spot' THEN
    FOR v_source IN SELECT value FROM jsonb_array_elements(v_payload->'sources') LOOP
      SELECT sheet INTO v_sheet FROM public.tenant_invoice_sheet
        WHERE asset_id = (v_payload->>'asset_id')::uuid AND billing_month = (v_source->>'source_month')::date FOR UPDATE;
      IF v_sheet IS DISTINCT FROM v_source->'sheet_snapshot' THEN RAISE EXCEPTION '申請後に請求書が変更されました。差戻して再申請してください'; END IF;
      SELECT coalesce(jsonb_agg(CASE WHEN spot->>'id' IN (SELECT jsonb_array_elements_text(v_source->'spot_ids'))
        THEN spot || jsonb_build_object('state','issued','postingMonth',v_payload->>'billing_month','issuedAt',v_now)
        ELSE spot END ORDER BY ord), '[]'::jsonb)
      INTO v_spots FROM jsonb_array_elements(coalesce(v_sheet->'spotInvoices','[]'::jsonb)) WITH ORDINALITY items(spot,ord);
      v_sheet := jsonb_set(v_sheet, '{spotInvoices}', v_spots, true);
      UPDATE public.tenant_invoice_sheet SET sheet = v_sheet, saved_at = now(), saved_by = auth.uid()
        WHERE asset_id = (v_payload->>'asset_id')::uuid AND billing_month = (v_source->>'source_month')::date;
      UPDATE public.garage_certificate_records g SET invoice_issued_on = (v_payload->>'issue_date')::date
      WHERE g.id IN (
        SELECT (row->>'garageCertificateRecordId')::uuid
        FROM jsonb_array_elements(v_spots) spot CROSS JOIN LATERAL jsonb_array_elements(spot->'rows') row
        WHERE spot->>'id' IN (SELECT jsonb_array_elements_text(v_source->'spot_ids'))
          AND nullif(row->>'garageCertificateRecordId','') IS NOT NULL
      );
    END LOOP;
  ELSE
    SELECT sheet INTO v_sheet FROM public.tenant_invoice_sheet
      WHERE asset_id = (v_payload->>'asset_id')::uuid AND billing_month = (v_payload->>'billing_month')::date FOR UPDATE;
    IF v_sheet IS DISTINCT FROM v_payload->'sheet_snapshot' THEN RAISE EXCEPTION '申請後に請求書が変更されました。差戻して再申請してください'; END IF;
    v_statuses := coalesce(v_sheet->'invoiceStatuses', '{}'::jsonb);
    FOR v_key IN SELECT jsonb_array_elements_text(v_payload->'invoice_keys') LOOP
      v_statuses := jsonb_set(v_statuses, ARRAY[v_key], jsonb_build_object('state','issued','issuedAt',v_now), true);
    END LOOP;
    v_sheet := jsonb_set(jsonb_set(v_sheet, '{invoiceStatuses}', v_statuses, true), '{invoiceIssueDate}', to_jsonb(v_payload->>'issue_date'), true);
    UPDATE public.tenant_invoice_sheet SET sheet = v_sheet, saved_at = now(), saved_by = auth.uid()
      WHERE asset_id = (v_payload->>'asset_id')::uuid AND billing_month = (v_payload->>'billing_month')::date;
  END IF;
  UPDATE public.change_request SET status = 'applied', summary = '請求書の承認完了',
    resolved_at = now(), resolved_by = auth.uid(), applied_at = now(), applied_by = auth.uid(), updated_by = auth.uid()
    WHERE change_request_id = p_change_request_id;
  INSERT INTO public.change_request_action_log (change_request_id, action_type, previous_status, next_status, details, performed_by)
    VALUES (p_change_request_id, 'applied', 'in_review', 'applied', jsonb_build_object('note', coalesce(p_note, '')), auth.uid());
  RETURN 'approved';
END;
$$;
