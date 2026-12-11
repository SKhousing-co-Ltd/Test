-- 数字だけの階ラベルに「階」を付け、複数階を階数順に並べ直す。
WITH subjects AS (
  SELECT bc.billing_code_id, asset.asset_name, scope.has_room, scope.room_floors, scope.other_types
  FROM public.billing_code bc
  JOIN public.asset_master asset ON asset.asset_id = bc.property_id
  LEFT JOIN LATERAL (
    SELECT
      coalesce(bool_or(unit.unit_type IN ('office','retail','residential')), false) AS has_room,
      array_to_string(array_agg(DISTINCT unit.floor_label)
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
), formatted AS (
  SELECT subjects.*,
    (SELECT string_agg(floor.display_label, '・' ORDER BY floor.sort_order, floor.display_label)
     FROM (
       SELECT DISTINCT
         CASE WHEN raw ~ '^[0-9]+$' THEN raw::int::text || '階'
              WHEN raw ~* '^[0-9]+F$' THEN left(raw,length(raw)-1)::int::text || '階'
              WHEN raw ~* '^B[0-9]+$' THEN '地下' || substring(raw from 2)::int::text || '階'
              ELSE raw END AS display_label,
         CASE WHEN raw ~* '^B[0-9]+$' THEN -substring(raw from 2)::int
              WHEN raw ~ '^[0-9]+$' THEN raw::int
              WHEN raw ~* '^[0-9]+F$' THEN left(raw,length(raw)-1)::int
              WHEN raw ~ '^[0-9]+階$' THEN left(raw,length(raw)-1)::int
              ELSE 99999 END AS sort_order
       FROM unnest(string_to_array(subjects.room_floors, '・')) AS floor_label(raw)
     ) floor) AS displayed_floors
  FROM subjects
)
UPDATE public.billing_code bc
SET invoice_subject = formatted.asset_name ||
  CASE WHEN formatted.has_room THEN ' ' || coalesce(nullif(formatted.displayed_floors,''), '貸室')
       WHEN nullif(formatted.other_types,'') IS NOT NULL THEN ' ' || formatted.other_types
       ELSE '' END || ' 御請求書',
    updated_at = now()
FROM formatted
WHERE bc.billing_code_id = formatted.billing_code_id;
