-- スポットから月次への移動で、複数月の請求書シートを同時に更新する。
CREATE OR REPLACE FUNCTION public.save_invoice_sheets_atomically(p_asset_id uuid, p_updates jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE
  v_update jsonb;
  v_month date;
  v_current jsonb;
  v_previous jsonb;
  v_next jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT public.current_account_is_active() THEN
    RAISE EXCEPTION '有効な利用者でログインしてください';
  END IF;
  IF jsonb_typeof(p_updates) <> 'array' OR jsonb_array_length(p_updates) = 0 THEN
    RAISE EXCEPTION '更新する請求書シートを指定してください';
  END IF;
  IF EXISTS (SELECT 1 FROM public.change_request
    WHERE request_type = 'invoice_approval'
      AND status IN ('open','in_review')
      AND source_payload->>'asset_id' = p_asset_id::text) THEN
    RAISE EXCEPTION '承認中の請求書があるため移動できません';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_updates) AS item(value)
    GROUP BY item.value->>'billing_month' HAVING count(*) > 1) THEN
    RAISE EXCEPTION '同じ月の更新が重複しています';
  END IF;
  -- 月順にロックして、同時操作でもデッドロックを避ける。
  FOR v_update IN SELECT value FROM jsonb_array_elements(p_updates) ORDER BY value->>'billing_month' LOOP
    v_month := (v_update->>'billing_month')::date;
    IF v_month IS NULL OR v_month <> date_trunc('month', v_month)::date THEN RAISE EXCEPTION '請求月が不正です'; END IF;
    v_previous := nullif(v_update->'previous_sheet', 'null'::jsonb);
    v_next := v_update->'next_sheet';
    IF jsonb_typeof(v_next) <> 'object' OR jsonb_typeof(v_next->'rows') <> 'array' THEN
      RAISE EXCEPTION '請求書シートの形式が不正です';
    END IF;
    SELECT sheet INTO v_current FROM public.tenant_invoice_sheet
      WHERE asset_id = p_asset_id AND billing_month = v_month FOR UPDATE;
    IF v_current IS DISTINCT FROM v_previous THEN RAISE EXCEPTION '請求書が更新されています。再読み込みして操作してください'; END IF;
    IF v_current IS NULL THEN
      INSERT INTO public.tenant_invoice_sheet(asset_id,billing_month,sheet,saved_at,saved_by)
      VALUES(p_asset_id,v_month,v_next,now(),auth.uid());
    ELSE
      UPDATE public.tenant_invoice_sheet SET sheet = v_next, saved_at = now(), saved_by = auth.uid()
        WHERE asset_id = p_asset_id AND billing_month = v_month;
    END IF;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.save_invoice_sheets_atomically(uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_invoice_sheets_atomically(uuid,jsonb) TO authenticated;

-- 月次に移した車庫証明は月次承認完了時に請求日を反映する。
CREATE OR REPLACE FUNCTION public.mark_monthly_garage_certificates_issued()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  IF NEW.sheet->'invoiceStatuses' IS DISTINCT FROM OLD.sheet->'invoiceStatuses' THEN
    UPDATE public.garage_certificate_records g
    SET invoice_issued_on = (NEW.sheet->>'invoiceIssueDate')::date
    WHERE g.invoice_issued_on IS NULL
      AND nullif(NEW.sheet->>'invoiceIssueDate','') IS NOT NULL
      AND g.id IN (
        SELECT (row->>'garageCertificateRecordId')::uuid
        FROM jsonb_array_elements(coalesce(NEW.sheet->'rows','[]'::jsonb)) row
        WHERE nullif(row->>'garageCertificateRecordId','') IS NOT NULL
          AND NEW.sheet->'invoiceStatuses'->(row->>'invoiceKey')->>'state' = 'issued'
      );
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS mark_monthly_garage_certificates_issued ON public.tenant_invoice_sheet;
CREATE TRIGGER mark_monthly_garage_certificates_issued
AFTER UPDATE ON public.tenant_invoice_sheet
FOR EACH ROW EXECUTE FUNCTION public.mark_monthly_garage_certificates_issued();
