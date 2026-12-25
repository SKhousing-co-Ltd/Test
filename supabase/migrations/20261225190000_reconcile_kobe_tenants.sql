-- Reconcile the 2026-12-25 Kobe rent roll with existing tenant identities.
BEGIN;

CREATE TEMP TABLE kobe_merge (old_id uuid PRIMARY KEY, keep_id uuid NOT NULL, contract_id uuid NOT NULL) ON COMMIT DROP;
INSERT INTO kobe_merge VALUES
 ('625c09bd-5be4-45ef-9870-d6d24dbbb741','0fd9b84f-3e7c-44a4-afaa-cb083f29e5d0','32f52e04-aae3-4c8f-848b-ec29eadcd7a3'),
 ('3b47ee30-cc01-4b7e-8b85-308b31619ea6','524b3e52-eff5-4e61-a73c-85f18af6b3d9','e1f6918c-47dc-4184-a196-142a04f9bf3a'),
 ('a415bcaf-c9fe-4a31-8e13-fd2696726e7c','ab982afb-818b-42d3-a9b3-1d8271de4740','32893292-9ff2-4f07-baa1-1fd041df29b0');

DO $$ DECLARE fk record; n bigint; BEGIN
 IF (SELECT count(*) FROM public.lease_contract c JOIN kobe_merge m ON m.old_id=c.tenant_id)<>3
 OR EXISTS (SELECT 1 FROM public.lease_contract c JOIN kobe_merge m ON m.old_id=c.tenant_id WHERE c.lease_contract_id<>m.contract_id)
 OR EXISTS (SELECT 1 FROM kobe_merge m LEFT JOIN public.tenant_master o ON o.tenant_id=m.old_id LEFT JOIN public.tenant_master k ON k.tenant_id=m.keep_id WHERE o.tenant_id IS NULL OR k.tenant_id IS NULL OR o.external_tenant_code IS NOT NULL OR k.external_tenant_code IS NULL)
 THEN RAISE EXCEPTION 'Kobe tenant identity or contract changed'; END IF;
 IF (SELECT count(*) FROM public.meter_reading_confirmed_amount a JOIN kobe_merge m ON m.old_id=a.tenant_id)<>8
 THEN RAISE EXCEPTION 'Kobe meter references changed'; END IF;
 FOR fk IN SELECT c.conrelid::regclass AS table_name,a.attname AS column_name
   FROM pg_constraint c JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=c.conkey[1]
   WHERE c.contype='f' AND c.confrelid='public.tenant_master'::regclass AND array_length(c.conkey,1)=1
     AND c.conrelid NOT IN ('public.lease_contract'::regclass,'public.meter_reading_confirmed_amount'::regclass)
 LOOP
   EXECUTE format('SELECT count(*) FROM %s WHERE %I IN (SELECT old_id FROM kobe_merge)',fk.table_name,fk.column_name) INTO n;
   IF n<>0 THEN RAISE EXCEPTION 'Other Kobe tenant references: %.% %',fk.table_name,fk.column_name,n; END IF;
 END LOOP;
 IF (SELECT count(*) FROM public.billing_code WHERE property_id='798d59c7-16ef-4d32-a6e4-5d917e37dda5' AND issue_code IN ('2753','2755','2767') AND tenant_id IS NULL)<>3
 THEN RAISE EXCEPTION 'Kobe billing codes changed'; END IF;
 IF NOT EXISTS (SELECT 1 FROM public.tenant_master WHERE tenant_id='09d4443a-9523-4b14-9068-e2a90c0b9f37' AND external_tenant_code IS NULL)
 OR EXISTS (SELECT 1 FROM public.tenant_master WHERE external_tenant_code IN ('2753','2755'))
 THEN RAISE EXCEPTION 'Kobe new tenant identities changed'; END IF;
 IF EXISTS (SELECT 1 FROM public.unit_master WHERE property_id='798d59c7-16ef-4d32-a6e4-5d917e37dda5' AND unit_code IN ('アンテナ B1・1～3','アンテナ R他','アンテナ R','EV内プロジェクター'))
 THEN RAISE EXCEPTION 'Kobe special units already exist'; END IF;
 IF EXISTS (SELECT 1 FROM public.lease_contract WHERE source_record_key IN ('rr:v2:ec8415029e3f5c8167c7c3a37a35a2985c5a96407334060900347a578a4583f1','rr:v2:caa10618f6274f4e671702087bb647e777f46f5aff27ffe438173941b4adc133','rr:v2:da785ac1a4c327da185d776a7b79022c87655542a1ebe17e8d70552eaefa3e95','kobe-rent-roll-2026-row-79'))
 THEN RAISE EXCEPTION 'Kobe source contracts already exist'; END IF;
END $$;

UPDATE public.lease_contract c SET tenant_id=m.keep_id,updated_at=now() FROM kobe_merge m WHERE c.tenant_id=m.old_id;
UPDATE public.meter_reading_confirmed_amount a SET tenant_id=m.keep_id FROM kobe_merge m WHERE a.tenant_id=m.old_id;
DELETE FROM public.tenant_master t USING kobe_merge m WHERE t.tenant_id=m.old_id;

-- Existing legal entity for NTT Docomo; the Kobe source code was not assigned.
UPDATE public.tenant_master SET external_tenant_code='2753',updated_at=now()
WHERE tenant_id='09d4443a-9523-4b14-9068-e2a90c0b9f37' AND external_tenant_code IS NULL;

INSERT INTO public.tenant_master (tenant_name,normalized_tenant_name,external_tenant_code)
VALUES ('阪神ケーブルエンジニアリング株式会社','阪神ケーブルエンジニアリング株式会社','2755');

CREATE TEMP TABLE kobe_new_contract (unit_code text PRIMARY KEY,unit_type text NOT NULL,floor_label text,tenant_id uuid NOT NULL,monthly_amount numeric NOT NULL,deposit_amount numeric,starts date NOT NULL,ends date NOT NULL,renewal_terms text,payment_terms text,source_key text NOT NULL,notes text) ON COMMIT DROP;
INSERT INTO kobe_new_contract VALUES
 ('アンテナ B1・1～3','antenna','B1・1～3','09d4443a-9523-4b14-9068-e2a90c0b9f37',12080,0,'2018-03-01','2028-03-31','10年間','翌月分当月末','rr:v2:ec8415029e3f5c8167c7c3a37a35a2985c5a96407334060900347a578a4583f1','神戸レントロール10行'),
 ('アンテナ R他','antenna','R他','09d4443a-9523-4b14-9068-e2a90c0b9f37',300000,0,'2009-05-01','2028-04-30','2年間','翌月分当月末','rr:v2:caa10618f6274f4e671702087bb647e777f46f5aff27ffe438173941b4adc133','神戸レントロール11行'),
 ('アンテナ R','antenna','R',(SELECT tenant_id FROM public.tenant_master WHERE external_tenant_code='2755'),25000,360000,'2017-05-01','2027-03-31','1年間','翌月分当月末','rr:v2:da785ac1a4c327da185d776a7b79022c87655542a1ebe17e8d70552eaefa3e95','神戸レントロール12行'),
 ('EV内プロジェクター','other','EV','c5cba8b6-13e3-47b9-a3b2-3083d1f9ff8f',2000,0,'2025-06-20','2027-06-19','1年間','年払い（6月末：前年6/20～6/19）','kobe-rent-roll-2026-row-79','神戸レントロール79行。EV内プロジェクター設置料2台、月額2,000円');

DO $$ DECLARE r record; new_unit_id uuid; new_contract_id uuid; BEGIN
 FOR r IN SELECT * FROM kobe_new_contract LOOP
  INSERT INTO public.unit_master (property_id,unit_code,unit_type,floor_label,is_active,source_discriminator)
  VALUES ('798d59c7-16ef-4d32-a6e4-5d917e37dda5',r.unit_code,r.unit_type,r.floor_label,true,'kobe-rent-roll-2026') RETURNING unit_id INTO new_unit_id;
  INSERT INTO public.lease_contract (tenant_id,contract_status,contract_start_date,contract_end_date,renewal_terms,payment_terms,notes,source_system,source_record_key,is_annual_billing,annual_billing_month,annual_start_offset)
  VALUES (r.tenant_id,'active',r.starts,r.ends,r.renewal_terms,r.payment_terms,r.notes,'rent_roll_xlsx',r.source_key,r.unit_code='EV内プロジェクター',CASE WHEN r.unit_code='EV内プロジェクター' THEN 6 END,CASE WHEN r.unit_code='EV内プロジェクター' THEN 1 END) RETURNING lease_contract_id INTO new_contract_id;
  INSERT INTO public.lease_contract_unit (lease_contract_id,unit_id,monthly_rent_amount,deposit_amount,lease_start_date,lease_end_date)
  VALUES (new_contract_id,new_unit_id,r.monthly_amount,r.deposit_amount,r.starts,r.ends);
 END LOOP;
END $$;

UPDATE public.billing_code b SET tenant_id=t.tenant_id,match_status='matched'
FROM public.tenant_master t
WHERE b.property_id='798d59c7-16ef-4d32-a6e4-5d917e37dda5' AND b.issue_code IN ('2753','2755','2767')
AND t.tenant_id=CASE b.issue_code WHEN '2753' THEN '09d4443a-9523-4b14-9068-e2a90c0b9f37'::uuid WHEN '2755' THEN (SELECT tenant_id FROM public.tenant_master WHERE external_tenant_code='2755') WHEN '2767' THEN 'c5cba8b6-13e3-47b9-a3b2-3083d1f9ff8f'::uuid END;

DO $$ BEGIN
 IF (SELECT count(*) FROM public.billing_code WHERE property_id='798d59c7-16ef-4d32-a6e4-5d917e37dda5' AND issue_code IN ('2753','2755','2767') AND tenant_id IS NOT NULL)<>3
 OR (SELECT count(*) FROM public.lease_contract WHERE source_record_key IN ('rr:v2:ec8415029e3f5c8167c7c3a37a35a2985c5a96407334060900347a578a4583f1','rr:v2:caa10618f6274f4e671702087bb647e777f46f5aff27ffe438173941b4adc133','rr:v2:da785ac1a4c327da185d776a7b79022c87655542a1ebe17e8d70552eaefa3e95','kobe-rent-roll-2026-row-79'))<>4
 THEN RAISE EXCEPTION 'Kobe reconciliation verification failed'; END IF;
END $$;
COMMIT;
