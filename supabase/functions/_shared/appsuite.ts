import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { isCancelledApprovalStatus, resolvePresidentApprovalStatus } from './appsuiteApprovalStatus.ts';

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-appsuite-scheduler-secret',
};

export type AppsuiteRecord = {
  app_id: string; data_id: string; revision: string | null; workflow_type: string; approval_status: string | null;
  president_approval_status: string | null; president_approval_fetched_at: string | null;
  property_name: string | null; tenant_name: string | null; source_created_at: string | null; source_updated_at: string | null;
  ringi_number: string | null;
  raw_payload: Record<string, unknown>;
};

type StoredAppsuiteRecord = { data_id: string; revision: string | null; raw_payload: unknown; is_present: boolean; ringi_number: string | null; property_name?: string | null; tenant_name?: string | null; president_approval_status?: string | null; president_approval_fetched_at?: string | null };

export function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

export function adminClient() {
  const serviceRoleKey = Deno.env.get('APPSUITE_SYNC_SERVICE_ROLE_KEY') ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!serviceRoleKey) throw new Error('同期用サービスロールキーが設定されていません');
  return createClient(Deno.env.get('SUPABASE_URL')!, serviceRoleKey);
}

export function errorMessage(error: unknown) {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object') {
    const value = error as { message?: unknown; details?: unknown; hint?: unknown; code?: unknown };
    const parts = [value.message, value.details, value.hint, value.code].filter((part): part is string => typeof part === 'string' && part.length > 0);
    if (parts.length) return parts.join(' | ');
    try { return JSON.stringify(error); } catch { return 'Unknown object error'; }
  }
  return String(error);
}

export async function upsertAppsuiteRecords(admin: ReturnType<typeof adminClient>, records: AppsuiteRecord[], now: string) {
  for (let offset = 0; offset < records.length; offset += 100) {
    const batch = records.slice(offset, offset + 100).map((record) => ({ ...record, is_present: true, last_seen_at: now }));
    const { error } = await admin.from('appsuite_record').upsert(batch, { onConflict: 'app_id,data_id' });
    if (error) throw error;
  }
}

export async function fetchStoredAppsuiteRecords(admin: ReturnType<typeof adminClient>, appId: string): Promise<StoredAppsuiteRecord[]> {
  const records: StoredAppsuiteRecord[] = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await admin.from('appsuite_record')
      .select('data_id, revision, raw_payload, is_present, ringi_number, property_name, tenant_name, president_approval_status, president_approval_fetched_at')
      .eq('app_id', appId).order('data_id').range(offset, offset + 999);
    if (error) throw error;
    records.push(...(data ?? []));
    if (!data || data.length < 1000) return records;
  }
}

export async function requireActiveUser(request: Request) {
  const userClient = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: request.headers.get('Authorization') ?? '' } } });
  const { data: { user } } = await userClient.auth.getUser();
  if (!user) throw new Error('Unauthorized');
  const { data: active, error } = await userClient.rpc('current_account_is_active');
  if (error || !active) throw new Error('有効なアカウントが必要です');
  return { user, userClient };
}

function apiUrl() {
  const base = (Deno.env.get('APPSUITE_URL') ?? '').replace(/\/$/, '');
  if (!base) throw new Error('APPSUITE_URL が未設定です');
  if (/\/appsr\.cgi$/.test(base)) return base;
  if (/\/[^/]+\.cgi$/.test(base)) return base.replace(/\/[^/]+\.cgi$/, '/appsr.cgi');
  return `${base}/cgi-bin/dneo/appsr.cgi`;
}

async function postAppsuite(params: Record<string, string>) {
  const key = Deno.env.get('APPSUITE_ACCESS_KEY');
  if (!key) throw new Error('APPSUITE_ACCESS_KEY が未設定です');
  const response = await fetch(apiUrl(), { method: 'POST', headers: { 'X-Desknets-Auth': key }, body: new URLSearchParams(params) });
  if (response.status === 429) throw new Error('AppSuite API が混雑しています。しばらくしてから再試行してください');
  if (!response.ok) throw new Error(`AppSuite API の取得に失敗しました (${response.status})`);
  const body = await response.json();
  if (body.status !== 'ok') throw new Error(body.errormessage ?? 'AppSuite API がエラーを返しました');
  return body;
}

function value(payload: Record<string, unknown>, key: string): string | null {
  const field = payload[key] as { val?: unknown } | undefined;
  if (!field || field.val === undefined || field.val === null) return null;
  return typeof field.val === 'string' ? field.val.trim() || null : String(field.val);
}

function workflowType(name: string | null, appId: string) {
  if (appId === '87') return '修繕発注稟議';
  if (['23', '63', '65', '66', '67', '72', '78'].includes(appId)) return '新規契約';
  if (['24', '69', '77', '79', '83', '84', '85', '143'].includes(appId)) return '契約内容変更';
  if (appId === '100') return '決裁済み稟議取消';
  if (!name) return 'その他';
  if (/定期借家.*(?:まき直し|巻き直し)|(?:まき直し|巻き直し).*定期借家/.test(name)) return '定期借家まき直し稟議';
  if (name.includes('新規契約稟議')) return '新規契約稟議';
  if (name.includes('入居稟議')) return '入居稟議';
  return 'その他';
}

export async function listApplications() {
  const body = await postAppsuite({ action: 'list_apps' });
  return (body.list?.item ?? []).map((item: Record<string, unknown>) => ({ app_id: String(item.id), app_name: String(item.name), app_status: item.app_status ? String(item.app_status) : null }));
}

export async function fetchRecords(appId: string): Promise<AppsuiteRecord[]> {
  const count = await postAppsuite({ action: 'count_data', app_id: appId });
  const total = Number(count.allcnt ?? 0);
  const results: AppsuiteRecord[] = [];
  for (let offset = 0; offset < total; offset += 100) {
    const page = await postAppsuite({ action: 'list_data', app_id: appId, offset: String(offset), limit: '100' });
    for (const raw of page.list?.item ?? []) {
      const payload = raw as Record<string, unknown>;
      const requirement = value(payload, '申請の要件');
      const dataId = value(payload, 'データID');
      if (!dataId) continue;
      results.push({ app_id: appId, data_id: dataId, revision: value(payload, 'revision'), workflow_type: workflowType(requirement, appId), approval_status: value(payload, '決裁状況'), president_approval_status: value(payload, '社長決裁'), president_approval_fetched_at: null, property_name: value(payload, '物件名') ?? value(payload, '建物名称'), tenant_name: value(payload, 'テナント名') ?? value(payload, '契約者名') ?? value(payload, '契約者') ?? value(payload, '会社名'), source_created_at: value(payload, '登録日時'), source_updated_at: value(payload, '更新日時'), ringi_number: value(payload, '稟議番号'), raw_payload: payload });
    }
  }
  return results;
}

// NRR forms often omit the property name and leave 物件コード empty. Use the
// room number only when it identifies exactly one active residential unit.
export async function resolveNrrPropertyFromRoom(admin: ReturnType<typeof adminClient>, records: AppsuiteRecord[]) {
  const unresolved = records.filter((record) => /^SKH?-NRR-/i.test(record.ringi_number ?? '') && !record.property_name && value(record.raw_payload, '号室'));
  const roomNumbers = [...new Set(unresolved.map((record) => value(record.raw_payload, '号室')!))];
  if (!roomNumbers.length) return records;

  const units: Array<{ property_id: string; unit_code: string }> = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin.from('unit_master').select('property_id, unit_code')
      .eq('is_active', true).eq('unit_type', 'residential').in('unit_code', roomNumbers).order('unit_id').range(from, from + 999);
    if (error) throw error;
    units.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  const propertyIds = [...new Set(units.map((unit) => unit.property_id))];
  const propertyNames = new Map<string, string>();
  for (let offset = 0; offset < propertyIds.length; offset += 500) {
    const { data, error } = await admin.from('asset_master').select('asset_id, asset_name').in('asset_id', propertyIds.slice(offset, offset + 500));
    if (error) throw error;
    for (const property of data ?? []) propertyNames.set(property.asset_id, property.asset_name);
  }

  for (const record of unresolved) {
    const room = value(record.raw_payload, '号室');
    const matches = units.filter((unit) => unit.unit_code === room);
    const propertyIdsForRoom = [...new Set(matches.map((unit) => unit.property_id))];
    if (matches.length === 1 && propertyIdsForRoom.length === 1) record.property_name = propertyNames.get(propertyIdsForRoom[0]) ?? null;
  }
  return records;
}

async function fetchApprovalDetails(appId: string, dataId: string) {
  const body = await postAppsuite({ action: 'get_data', app_id: appId, data_id: dataId });
  const record = (body.record ?? {}) as Record<string, unknown>;
  return {
    record,
    ringi_number: value(record, '稟議番号'),
    president_approval_status: value(record, '社長決裁'),
  };
}

// list_data does not contain the generated approval number. Fetch the detail
// only for changed/new records, plus one-time backfill records missing the value.
export async function enrichRingiNumbers(records: AppsuiteRecord[], existing: Map<string, StoredAppsuiteRecord>) {
  const enriched = Array<AppsuiteRecord>(records.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < records.length) {
      const index = nextIndex++;
      const record = records[index];
      const stored = existing.get(record.data_id);
      const storedPayload = stored?.raw_payload && typeof stored.raw_payload === 'object' && !Array.isArray(stored.raw_payload)
        ? stored.raw_payload as Record<string, unknown>
        : {};
      const changedRecord = changed(record, stored);
      const needsPresidentApproval = record.president_approval_status === null && !stored?.president_approval_status && !storedPayload['社長決裁'];
      const needsRingiNumber = !record.ringi_number && !stored?.ringi_number;
      const shouldFetchDetail = changedRecord && (needsPresidentApproval || needsRingiNumber) || (!stored?.president_approval_fetched_at && needsPresidentApproval);
      const detail = shouldFetchDetail ? await fetchApprovalDetails(record.app_id, record.data_id) : null;
      const rawPayload = { ...record.raw_payload };
      const hasListPresidentApproval = Object.prototype.hasOwnProperty.call(record.raw_payload, '社長決裁');
      const hasStoredPresidentApproval = Object.prototype.hasOwnProperty.call(storedPayload, '社長決裁');
      const hasDetailPresidentApproval = detail !== null
        && Object.prototype.hasOwnProperty.call(detail.record, '社長決裁');
      // Some AppSuite forms omit the president decision field from list_data.
      // Preserve the prior synced value for unchanged rows and fill it from get_data
      // for new/updated rows so request creation never relies on approval_status.
      if (rawPayload['社長決裁'] === undefined && storedPayload['社長決裁'] !== undefined) rawPayload['社長決裁'] = storedPayload['社長決裁'];
      if (detail?.record['社長決裁'] !== undefined) rawPayload['社長決裁'] = detail.record['社長決裁'];
      const presidentApprovalStatus = resolvePresidentApprovalStatus({
        listFieldPresent: hasListPresidentApproval,
        listStatus: record.president_approval_status,
        detailFieldPresent: hasDetailPresidentApproval,
        detailStatus: detail?.president_approval_status ?? null,
        storedStatus: stored?.president_approval_status ?? null,
        storedPayloadFieldPresent: hasStoredPresidentApproval,
        storedPayloadStatus: storedPayload['社長決裁'] ? value(storedPayload, '社長決裁') : null,
      });
      enriched[index] = {
        ...record,
        raw_payload: rawPayload,
        ringi_number: record.ringi_number ?? detail?.ringi_number ?? stored?.ringi_number ?? null,
        president_approval_status: isCancelledApprovalStatus(record.approval_status) ? null : presidentApprovalStatus,
        president_approval_fetched_at: record.president_approval_status !== null || record.raw_payload['社長決裁'] !== undefined || detail
          ? stored?.president_approval_fetched_at ?? new Date().toISOString()
          : stored?.president_approval_fetched_at ?? null,
      };
    }
  };
  await Promise.all(Array.from({ length: Math.min(5, records.length) }, worker));
  return enriched;
}

export function changed(source: AppsuiteRecord, stored?: { revision: string | null; raw_payload: unknown; is_present: boolean; property_name?: string | null; tenant_name?: string | null }) {
  return !stored || !stored.is_present || source.revision !== stored.revision ||
    (stored.property_name !== undefined && source.property_name !== stored.property_name) ||
    (stored.tenant_name !== undefined && source.tenant_name !== stored.tenant_name) ||
    JSON.stringify(sortJsonKeys(source.raw_payload)) !== JSON.stringify(sortJsonKeys(stored.raw_payload));
}

function sortJsonKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, field]) => [key, sortJsonKeys(field)]));
  }
  return value;
}
