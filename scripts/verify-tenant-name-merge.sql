WITH source_ids AS (
  SELECT old_id FROM (VALUES
    ('9495f2e6-e67f-41c3-a230-855faaf950ed'::uuid),
    ('f529fec0-2851-4037-86dd-a1247924b525'::uuid),
    ('ecde14a3-26cc-4283-9da6-687b1d1ca6da'::uuid),
    ('3c1a9223-2d67-47dc-b3ee-b56779521acb'::uuid),
    ('5d887041-0304-4786-9b61-c23702c27dba'::uuid),
    ('98ecac04-bc1a-43e0-bcd1-77a5cc70481f'::uuid),
    ('5146ffe5-3df6-4621-8259-264258208bd3'::uuid),
    ('7e3151b4-a708-4637-a745-eb3076d05a8e'::uuid),
    ('4e009f64-f574-4d66-be2c-7e2311fce7ad'::uuid),
    ('bc4404bf-2ee9-451e-b852-78e0c3cc7b71'::uuid),
    ('42fa7970-441e-484b-8c3b-be7962c65d6f'::uuid),
    ('8ed1711e-54cb-44bc-84c4-a84123d5c4e9'::uuid),
    ('b420f3c9-f373-4938-94a0-e7ff4bb52340'::uuid)
  ) AS x(old_id)
)
SELECT
  (SELECT count(*) FROM public.tenant_master) AS tenant_count,
  (SELECT count(*) FROM public.tenant_master t JOIN source_ids s ON s.old_id = t.tenant_id) AS old_tenant_count,
  (SELECT count(*) FROM public.lease_contract c JOIN source_ids s ON s.old_id = c.tenant_id) AS old_contract_count,
  (SELECT count(*) FROM public.tenant_master
   WHERE tenant_name ~ '株式会社|有限会社|[(（][株有][)）]') AS unstandardized_name_count;
