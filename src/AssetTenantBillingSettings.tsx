import { useEffect, useRef, useState } from 'react';
import { supabase } from './lib/supabase';

type Asset = { asset_id: string; asset_code: number; asset_name: string; short_name: string | null };
type Person = { user_id: string; email: string; employee: { employee_name: string } | { employee_name: string }[] | null };
type Setting = { asset_id: string; billing_owner_user_id: string | null; first_reviewer_user_id: string | null; invoice_issue_day: number; invoice_issue_month_offset: -1 | 0 };
const emptySetting = (assetId: string): Setting => ({ asset_id: assetId, billing_owner_user_id: null, first_reviewer_user_id: null, invoice_issue_day: 1, invoice_issue_month_offset: 0 });
const personName = (person: Person) => (Array.isArray(person.employee) ? person.employee[0]?.employee_name : person.employee?.employee_name) || person.email;

export function AssetTenantBillingSettings() {
  const [assets, setAssets] = useState<Asset[]>([]);
  const [people, setPeople] = useState<Person[]>([]);
  const [settings, setSettings] = useState<Record<string, Setting>>({});
  const settingsRef = useRef<Record<string, Setting>>({});
  const timers = useRef<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [savingId, setSavingId] = useState('');
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!supabase) { setMessage('データベースに接続できません。'); setLoading(false); return; }
    const client = supabase;
    void (async () => {
      const [assetResult, personResult, settingResult] = await Promise.all([
        client.from('asset_master').select('asset_id,asset_code,asset_name,short_name').eq('is_tenant_billing_enabled', true).order('asset_code'),
        client.from('user_profiles').select('user_id,email,employee:employee_master(employee_name)').eq('account_status', 'active').order('email'),
        client.from('asset_tenant_billing_settings').select('asset_id,billing_owner_user_id,first_reviewer_user_id,invoice_issue_day,invoice_issue_month_offset'),
      ]);
      const error = assetResult.error ?? personResult.error ?? settingResult.error;
      if (error) setMessage(`ビルごとの請求設定を読み込めませんでした: ${error.message}`);
      else {
        setAssets((assetResult.data ?? []) as Asset[]);
        setPeople((personResult.data ?? []) as Person[]);
        const loaded = Object.fromEntries(((settingResult.data ?? []) as Setting[]).map((row) => [row.asset_id, row]));
        settingsRef.current = loaded; setSettings(loaded);
      }
      setLoading(false);
    })();
  }, []);

  const update = (assetId: string, patch: Partial<Setting>) => {
    const next = { ...(settingsRef.current[assetId] ?? emptySetting(assetId)), ...patch };
    settingsRef.current = { ...settingsRef.current, [assetId]: next }; setSettings(settingsRef.current);
    if (timers.current[assetId]) window.clearTimeout(timers.current[assetId]);
    timers.current[assetId] = window.setTimeout(() => { void save(next); }, 500);
  };
  const save = async (setting: Setting) => {
    if (!supabase) return;
    if (!Number.isInteger(setting.invoice_issue_day) || setting.invoice_issue_day < 1 || setting.invoice_issue_day > 31) { setMessage('請求書発行日は1～31日で指定してください。'); return; }
    if (setting.billing_owner_user_id && setting.billing_owner_user_id === setting.first_reviewer_user_id) { setMessage('請求担当者と一次確認者は別の利用者を指定してください。'); return; }
    setSavingId(setting.asset_id); setMessage('');
    const { error } = await supabase.from('asset_tenant_billing_settings').upsert({ ...setting, updated_at: new Date().toISOString(), updated_by: (await supabase.auth.getUser()).data.user?.id ?? null }, { onConflict: 'asset_id' });
    setSavingId('');
    setMessage(error ? `保存できませんでした: ${error.message}` : '変更を自動保存しました。');
  };

  return <section className="tenant-billing-settings-panel">
    <header><div><h3>ビルごとの請求設定</h3><p>物件登録で「テナント請求」を有効にしたビルを表示します。入力内容は自動保存します。</p></div></header>
    {message && <p className="tenant-billing-settings-message" role="status">{message}</p>}
    <div className="tenant-billing-settings-table-wrap"><table className="tenant-billing-settings-table asset-billing-settings-table"><thead><tr><th>コード</th><th>ビル名</th><th>請求担当者</th><th>一次確認者</th><th>請求書発行日</th></tr></thead><tbody>
      {loading ? <tr><td colSpan={5}>読み込み中…</td></tr> : assets.map((asset) => { const row = settings[asset.asset_id] ?? emptySetting(asset.asset_id); return <tr key={asset.asset_id}>
        <td>{asset.asset_code}</td><td><strong>{asset.short_name || asset.asset_name}</strong>{savingId === asset.asset_id && <small> 保存中…</small>}</td>
        <td><select aria-label={`${asset.asset_name}の請求担当者`} value={row.billing_owner_user_id ?? ''} onChange={(event) => update(asset.asset_id, { billing_owner_user_id: event.target.value || null })}><option value="">未設定</option>{people.map((person) => <option key={person.user_id} value={person.user_id}>{personName(person)}</option>)}</select></td>
        <td><select aria-label={`${asset.asset_name}の一次確認者`} value={row.first_reviewer_user_id ?? ''} onChange={(event) => update(asset.asset_id, { first_reviewer_user_id: event.target.value || null })}><option value="">未設定</option>{people.map((person) => <option key={person.user_id} value={person.user_id}>{personName(person)}</option>)}</select></td>
        <td><label className="asset-billing-day"><select aria-label={`${asset.asset_name}の発行月`} value={row.invoice_issue_month_offset} onChange={(event) => update(asset.asset_id, { invoice_issue_month_offset: Number(event.target.value) as -1 | 0 })}><option value={0}>当月</option><option value={-1}>前月</option></select><input type="number" min="1" max="31" aria-label={`${asset.asset_name}の発行日`} value={row.invoice_issue_day} onChange={(event) => update(asset.asset_id, { invoice_issue_day: Number(event.target.value) })} />日</label></td>
      </tr>; })}
      {!loading && !assets.length && <tr><td colSpan={5}>テナント請求対象のビルがありません。</td></tr>}
    </tbody></table></div>
  </section>;
}
