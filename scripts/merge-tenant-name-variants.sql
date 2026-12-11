-- Run in Supabase SQL Editor after reviewing the 12 identity matches.
-- The transaction aborts if source IDs, names, or other FK references changed.
BEGIN;

CREATE TEMP TABLE tenant_merge_map (
  old_id uuid PRIMARY KEY,
  keep_id uuid NOT NULL,
  old_name text NOT NULL
) ON COMMIT DROP;

INSERT INTO tenant_merge_map (old_id, keep_id, old_name) VALUES
('9495f2e6-e67f-41c3-a230-855faaf950ed','5073fcbe-413f-4d89-9413-314fc93cd4b2','（株）ニュージェック'),
('f529fec0-2851-4037-86dd-a1247924b525','5073fcbe-413f-4d89-9413-314fc93cd4b2','株式会社ニュージェック'),
('ecde14a3-26cc-4283-9da6-687b1d1ca6da','1001ca40-3b04-4303-972c-37c680d20ea6','㈱ふうりん'),
('3c1a9223-2d67-47dc-b3ee-b56779521acb','6ca88bdd-8ae1-4bc9-a338-38425ae4ea04','（株）宝幸'),
('5d887041-0304-4786-9b61-c23702c27dba','d80dca84-84a0-4bc2-901a-5c5515f8c4e7','株式会社帝国データバンク'),
('98ecac04-bc1a-43e0-bcd1-77a5cc70481f','58f8bb29-b121-44c8-a29c-85ff34eacc78','株式会社福島放送'),
('5146ffe5-3df6-4621-8259-264258208bd3','d5368530-c2bb-4a42-9899-8300b4aeb6d4','Wireless City Planning㈱'),
('7e3151b4-a708-4637-a745-eb3076d05a8e','4d4c322f-2a0d-4f36-bd42-339d18b362bd','コグニビジョン株式会社'),
('4e009f64-f574-4d66-be2c-7e2311fce7ad','0c6af659-f74c-4386-9d58-dc3e877ad8fd','シダックス大新東ヒューマンサービス（株）'),
('bc4404bf-2ee9-451e-b852-78e0c3cc7b71','ddf08567-ecdf-48cb-8f34-c49e1e93e8ca','ファーマライズ株式会社'),
('42fa7970-441e-484b-8c3b-be7962c65d6f','e7a22659-eebf-480e-a542-ebb4bca81c40','ミナモト通信（株）'),
('8ed1711e-54cb-44bc-84c4-a84123d5c4e9','639f07b3-e10f-47d1-b530-4c8150998031','九州日植（株）'),
('b420f3c9-f373-4938-94a0-e7ff4bb52340','f749ed45-f8d5-4f46-8302-4554d2fc0bbb','日本ハム冷凍食品（株）');

DO $$
DECLARE
  fk record;
  n bigint;
BEGIN
  IF (SELECT count(*) FROM tenant_merge_map) <> 13 THEN
    RAISE EXCEPTION 'Unexpected merge map size';
  END IF;
  IF EXISTS (
    SELECT 1 FROM tenant_merge_map m
    LEFT JOIN public.tenant_master old_t ON old_t.tenant_id = m.old_id
    LEFT JOIN public.tenant_master keep_t ON keep_t.tenant_id = m.keep_id
    WHERE old_t.tenant_id IS NULL OR old_t.tenant_name <> m.old_name
       OR old_t.external_tenant_code IS NOT NULL OR keep_t.tenant_id IS NULL
  ) THEN
    RAISE EXCEPTION 'Tenant identity changed; review merge map';
  END IF;
  IF (SELECT count(*) FROM public.lease_contract lc
      JOIN tenant_merge_map m ON m.old_id = lc.tenant_id) <> 19 THEN
    RAISE EXCEPTION 'Source contract count changed; review before merging';
  END IF;

  -- A secondary ID must have no references outside lease_contract.
  FOR fk IN
    SELECT c.conrelid::regclass AS table_name, a.attname AS column_name
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.contype = 'f'
      AND c.confrelid = 'public.tenant_master'::regclass
      AND array_length(c.conkey, 1) = 1
      AND c.conrelid <> 'public.lease_contract'::regclass
  LOOP
    EXECUTE format(
      'SELECT count(*) FROM %s WHERE %I IN (SELECT old_id FROM tenant_merge_map)',
      fk.table_name, fk.column_name
    ) INTO n;
    IF n > 0 THEN
      RAISE EXCEPTION 'Secondary tenant referenced by %.%: % rows',
        fk.table_name, fk.column_name, n;
    END IF;
  END LOOP;
END $$;

UPDATE public.lease_contract lc
SET tenant_id = m.keep_id, updated_at = now()
FROM tenant_merge_map m
WHERE lc.tenant_id = m.old_id;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.lease_contract lc
             JOIN tenant_merge_map m ON m.old_id = lc.tenant_id) THEN
    RAISE EXCEPTION 'Source contracts remain after reassignment';
  END IF;
END $$;

DELETE FROM public.tenant_master t
USING tenant_merge_map m
WHERE t.tenant_id = m.old_id;

CREATE TEMP TABLE tenant_name_update ON COMMIT DROP AS
SELECT t.tenant_id, t.tenant_name AS old_name,
  replace(replace(replace(replace(replace(replace(
    t.tenant_name,
    '株式会社', '㈱'), '（株）', '㈱'), '(株)', '㈱'),
    '有限会社', '㈲'), '（有）', '㈲'), '(有)', '㈲') AS new_name
FROM public.tenant_master t;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM tenant_name_update
    GROUP BY lower(regexp_replace(new_name, '[[:space:]　]+', '', 'g'))
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Normalized name collision remains; review tenant identities';
  END IF;
END $$;

INSERT INTO public.tenant_name_history (tenant_id, old_name, new_name)
SELECT tenant_id, old_name, new_name
FROM tenant_name_update
WHERE old_name <> new_name;

-- Free old normalized keys before assigning new keys.
UPDATE public.tenant_master t
SET normalized_tenant_name = '__tenant_merge__' || t.tenant_id::text
FROM tenant_name_update u
WHERE t.tenant_id = u.tenant_id AND u.old_name <> u.new_name;

UPDATE public.tenant_master t
SET tenant_name = u.new_name,
    normalized_tenant_name = lower(regexp_replace(u.new_name, '[[:space:]　]+', '', 'g')),
    updated_at = now()
FROM tenant_name_update u
WHERE t.tenant_id = u.tenant_id AND u.old_name <> u.new_name;

SELECT count(*) AS remaining_old_ids
FROM public.tenant_master t
JOIN tenant_merge_map m ON m.old_id = t.tenant_id;

SELECT count(*) AS remaining_long_or_parenthesized_corporate_names
FROM public.tenant_master
WHERE tenant_name ~ '株式会社|有限会社|[(（][株有][)）]';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.tenant_master t JOIN tenant_merge_map m ON m.old_id = t.tenant_id)
     OR EXISTS (SELECT 1 FROM public.tenant_master
                WHERE tenant_name ~ '株式会社|有限会社|[(（][株有][)）]') THEN
    RAISE EXCEPTION 'Post-merge verification failed';
  END IF;
END $$;

COMMIT;
