-- 日本橋・肥後橋の手入力済み件名を保持し、その他のビルの空欄だけを補完する。
WITH subjects AS (
  SELECT bc.billing_code_id, asset.asset_name,
    scope.has_room, scope.room_floors, scope.other_types
  FROM public.billing_code bc
  JOIN public.asset_master asset ON asset.asset_id = bc.property_id
  LEFT JOIN LATERAL (
    SELECT
      coalesce(bool_or(unit.unit_type IN ('office','retail','residential')), false) AS has_room,
      array_to_string(array_agg(DISTINCT unit.floor_label ORDER BY unit.floor_label)
        FILTER (WHERE unit.unit_type IN ('office','retail','residential') AND nullif(btrim(unit.floor_label),'') IS NOT NULL), '・') AS room_floors,
      array_to_string(array_agg(DISTINCT CASE unit.unit_type
        WHEN 'parking' THEN '駐車場' WHEN 'bicycle_parking' THEN '駐輪場'
        WHEN 'antenna' THEN 'アンテナ' WHEN 'signage' THEN '看板'
        WHEN 'warehouse' THEN '倉庫' WHEN 'storage' THEN '倉庫'
        WHEN 'equipment' THEN '設備' WHEN 'other' THEN 'その他' ELSE NULL END), '・') AS other_types
    FROM public.lease_contract contract
    JOIN public.lease_contract_unit contract_unit ON contract_unit.lease_contract_id = contract.lease_contract_id
    JOIN public.unit_master unit ON unit.unit_id = contract_unit.unit_id
    WHERE contract.tenant_id = bc.tenant_id
      AND unit.property_id = bc.property_id AND unit.is_active
      AND contract.contract_status IN ('scheduled','active','terminated','expired')
      AND (contract.actual_end_date IS NULL OR contract.actual_end_date >= current_date)
      AND (contract.lease_term_type = 'ordinary' OR contract.contract_end_date IS NULL OR contract.contract_end_date >= current_date)
      AND (contract_unit.lease_end_date IS NULL OR contract_unit.lease_end_date >= current_date)
  ) scope ON true
  WHERE asset.asset_code NOT IN (14,17)
    AND bc.issue_code <> (asset.asset_code::text || '00')
)
UPDATE public.billing_code bc
SET invoice_subject = subjects.asset_name ||
  CASE WHEN subjects.has_room THEN ' ' || coalesce(nullif(subjects.room_floors,''), '貸室')
       WHEN nullif(subjects.other_types,'') IS NOT NULL THEN ' ' || subjects.other_types
       ELSE '' END || ' 御請求書',
    updated_at = now()
FROM subjects
WHERE bc.billing_code_id = subjects.billing_code_id
  AND nullif(btrim(bc.invoice_subject), '') IS NULL;
