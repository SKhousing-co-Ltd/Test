import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from './lib/supabase';
import './UtilityTrendPage.css';

type Asset = { asset_id: string; asset_code: number; asset_name: string; short_name: string | null };
type Amount = { billing_month: string; tenant_id: string | null; tenant_name: string | null; category: string; usage_amount: number | null; usage_unit: string | null; amount: number };
const categories = [{ value: 'electric', label: '電気' }, { value: 'water', label: '水道' }, { value: 'gas', label: 'ガス' }];
const yen = new Intl.NumberFormat('ja-JP');
const months = (count: number) => { const now = new Date(); return Array.from({ length: count }, (_, index) => { const date = new Date(now.getFullYear(), now.getMonth() - (count - 1 - index), 1); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`; }); };

export function UtilityTrendPage() {
  const [assets, setAssets] = useState<Asset[]>([]);
  const [assetId, setAssetId] = useState('');
  const [category, setCategory] = useState('electric');
  const [tenantId, setTenantId] = useState('');
  const [rows, setRows] = useState<Amount[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const period = useMemo(() => months(24), []);

  useEffect(() => {
    if (!supabase) return;
    void supabase.from('asset_master').select('asset_id,asset_code,asset_name,short_name').order('asset_code').then(({ data, error: reason }) => {
      if (reason) setError(reason.message);
      else { const options = (data ?? []) as Asset[]; setAssets(options); setAssetId((current) => current || options[0]?.asset_id || ''); }
    });
  }, []);
  useEffect(() => {
    let active = true;
    setRows([]); setError(''); setLoading(Boolean(assetId));
    void (async () => {
      if (!supabase || !assetId) return;
      const result: Amount[] = [];
      for (let offset = 0; ; offset += 1000) {
        const page = await supabase.from('meter_reading_confirmed_amount')
          .select('billing_month,tenant_id,tenant_name,category,usage_amount,usage_unit,amount')
          .eq('asset_id', assetId).eq('category', category).gte('billing_month', `${period[0]}-01`)
          .order('billing_month').range(offset, offset + 999);
        if (page.error) throw page.error;
        result.push(...(page.data ?? []) as Amount[]);
        if ((page.data ?? []).length < 1000) break;
      }
      if (active) setRows(result);
    })().catch((reason) => { if (active) setError(reason instanceof Error ? reason.message : String(reason)); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [assetId, category, period]);

  const tenants = useMemo(() => [...new Map(rows.filter((row) => row.tenant_id).map((row) => [row.tenant_id!, row.tenant_name || '名称未設定'])).entries()].sort((a, b) => a[1].localeCompare(b[1], 'ja')), [rows]);
  const selected = tenantId ? rows.filter((row) => row.tenant_id === tenantId) : rows;
  const summary = period.map((month) => {
    const items = selected.filter((row) => row.billing_month.slice(0, 7) === month);
    const units = new Set(items.map((row) => row.usage_unit).filter(Boolean));
    return { month, amount: items.reduce((sum, row) => sum + Number(row.amount ?? 0), 0), usage: units.size === 1 ? items.reduce((sum, row) => sum + Number(row.usage_amount ?? 0), 0) : null, unit: units.size === 1 ? [...units][0] : '', count: items.length };
  });
  const max = Math.max(1, ...summary.map((item) => item.amount));
  return <section className="utility-trend-page">
    <header className="admin-console-page-heading"><p className="section-kicker">DEVELOPMENT / UTILITY</p><h1>公共料金推移</h1><p>確定済みの検針金額と使用量を月別に確認します。</p></header>
    <div className="utility-trend-controls"><label>ビル<select value={assetId} onChange={(event) => { setAssetId(event.target.value); setTenantId(''); }}>{assets.map((asset) => <option value={asset.asset_id} key={asset.asset_id}>{asset.asset_code}　{asset.short_name || asset.asset_name}</option>)}</select></label><label>費目<select value={category} onChange={(event) => { setCategory(event.target.value); setTenantId(''); }}>{categories.map((item) => <option value={item.value} key={item.value}>{item.label}</option>)}</select></label><label>テナント<select value={tenantId} onChange={(event) => setTenantId(event.target.value)}><option value="">ビル全体</option>{tenants.map(([id, name]) => <option value={id} key={id}>{name}</option>)}</select></label></div>
    {error && <p role="alert" className="utility-trend-error">{error}</p>}
    <div className="utility-trend-card"><h2>月別推移</h2>{loading ? <p>読み込み中…</p> : <><div className="utility-trend-chart" role="img" aria-label="月別の公共料金金額の棒グラフ">{summary.map((item) => <div className="utility-trend-bar-cell" key={item.month} title={`${item.month}：${yen.format(item.amount)}円`}><div className="utility-trend-bar" style={{ height: `${Math.max(item.amount ? 3 : 0, item.amount / max * 100)}%` }} /><span>{item.month.slice(5)}</span></div>)}</div><div className="utility-trend-table-wrap"><table><thead><tr><th>月</th><th className="numeric">金額</th><th className="numeric">使用量</th><th className="numeric">明細数</th></tr></thead><tbody>{summary.filter((item) => item.count).map((item) => <tr key={item.month}><td>{item.month}</td><td className="numeric">{yen.format(item.amount)}円</td><td className="numeric">{item.usage === null ? '単位混在' : `${yen.format(item.usage)} ${item.unit}`}</td><td className="numeric">{item.count}</td></tr>)}</tbody></table>{!summary.some((item) => item.count) && <p>確定済みのデータがありません。</p>}</div></>}</div>
    <Link to="/admin/development">開発中の機能へ戻る</Link>
  </section>;
}
