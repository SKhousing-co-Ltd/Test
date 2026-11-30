import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from './lib/supabase';
import './VendingMachineManagementPage.css';

type Asset = { asset_id: string; asset_code: number; asset_name: string; short_name: string | null };
type Machine = { vending_machine_id: string; asset_id: string; company_name: string; machine_count: number | null; fee_rate: number | null; is_active: boolean };
type Fee = { vending_machine_id: string; expected_amount: number };
const yen = new Intl.NumberFormat('ja-JP');
const monthNow = () => new Date().toISOString().slice(0, 7);

export function VendingMachineManagementPage() {
  const [assets, setAssets] = useState<Asset[]>([]);
  const [assetId, setAssetId] = useState('');
  const [month, setMonth] = useState(monthNow());
  const [machines, setMachines] = useState<Machine[]>([]);
  const [fees, setFees] = useState<Fee[]>([]);
  const [company, setCompany] = useState('');
  const [count, setCount] = useState('1');
  const [rate, setRate] = useState('');
  const [editingId, setEditingId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (!supabase) return;
    void supabase.from('asset_master').select('asset_id,asset_code,asset_name,short_name').order('asset_code').then(({ data, error: reason }) => {
      if (reason) setError(reason.message);
      else { const rows = (data ?? []) as Asset[]; setAssets(rows); }
    });
  }, []);
  const load = async () => {
    if (!supabase) return;
    const [master, monthly] = await Promise.all([
      supabase.from('vending_machine').select('vending_machine_id,asset_id,company_name,machine_count,fee_rate,is_active').order('asset_id').order('company_name'),
      supabase.from('vending_monthly_fee').select('vending_machine_id,expected_amount').eq('fee_month', `${month}-01`),
    ]);
    if (master.error || monthly.error) throw master.error || monthly.error;
    const order = new Map(assets.map((asset) => [asset.asset_id, asset.asset_code]));
    setMachines(((master.data ?? []) as Machine[]).sort((a, b) => (order.get(a.asset_id) ?? 9999) - (order.get(b.asset_id) ?? 9999) || a.company_name.localeCompare(b.company_name, 'ja'))); setFees((monthly.data ?? []) as Fee[]);
  };
  useEffect(() => { setError(''); setMachines([]); setFees([]); void load().catch((reason) => setError(String(reason))); }, [month, assets]);
  const feeMap = useMemo(() => new Map(fees.map((fee) => [fee.vending_machine_id, Number(fee.expected_amount)])), [fees]);
  const reset = () => { setAssetId(''); setCompany(''); setCount('1'); setRate(''); setEditingId(''); };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!supabase || busy || !assetId) return;
    const machineCount = count.trim() ? Number(count) : null, feeRate = rate.trim() ? Number(rate) : null;
    if (!company.trim() || (machineCount !== null && (!Number.isSafeInteger(machineCount) || machineCount < 1)) || (feeRate !== null && (!Number.isFinite(feeRate) || feeRate < 0 || feeRate > 100))) { setError('会社・台数（1以上の整数）・料率（0～100%）を確認してください。'); return; }
    setBusy(true); setError(''); setNotice('');
    const payload = { asset_id: assetId, company_name: company.trim(), machine_count: machineCount, fee_rate: feeRate };
    const result = editingId ? await supabase.from('vending_machine').update(payload).eq('vending_machine_id', editingId) : await supabase.from('vending_machine').insert(payload);
    if (result.error) setError(result.error.message);
    else { const wasEditing = Boolean(editingId); reset(); await load(); setNotice(wasEditing ? '更新しました。' : '登録しました。'); }
    setBusy(false);
  };
  const toggle = async (machine: Machine) => {
    if (!supabase || busy || !window.confirm(`${machine.company_name}を${machine.is_active ? '停止' : '再開'}しますか？`)) return;
    setBusy(true); setError('');
    const result = await supabase.from('vending_machine').update({ is_active: !machine.is_active }).eq('vending_machine_id', machine.vending_machine_id);
    if (result.error) setError(result.error.message); else await load();
    setBusy(false);
  };
  const ownFees = machines.filter((machine) => feeMap.has(machine.vending_machine_id));
  return <section className="vending-admin-page">
    <header className="page-heading"><div><p className="section-kicker">DEVELOPMENT / VENDING</p><h2>自販機管理</h2><p>ビルごとに会社・台数・料率を登録します。</p><Link to="/admin/development">開発中の機能へ戻る</Link></div></header>
    <div className="vending-admin-filters"><label>対象月<input type="month" value={month} onChange={(event) => setMonth(event.target.value)} /></label></div>
    {error && <p className="vending-admin-error" role="alert">{error}</p>}{notice && <p className="vending-admin-notice" role="status">{notice}</p>}
    <div className="vending-admin-grid">
      <form className="vending-admin-card vending-admin-form" onSubmit={(event) => void save(event)}><h3>{editingId ? '登録内容を編集' : '自販機を登録'}</h3><label>ビル<select value={assetId} onChange={(event) => setAssetId(event.target.value)} required><option value="">選択してください</option>{assets.map((asset) => <option key={asset.asset_id} value={asset.asset_id}>{asset.asset_code}　{asset.short_name || asset.asset_name}</option>)}</select></label><label>会社<input value={company} onChange={(event) => setCompany(event.target.value)} required /></label><label>台数<input type="number" min="1" step="1" value={count} onChange={(event) => setCount(event.target.value)} placeholder="未設定" /></label><label>料率（%）<input type="number" min="0" max="100" step="0.01" value={rate} onChange={(event) => setRate(event.target.value)} placeholder="未設定" /></label><div className="vending-admin-actions"><button type="submit" className="primary-button" disabled={busy || !assetId}>{busy ? '保存中…' : editingId ? '更新' : '登録'}</button>{editingId && <button type="button" className="secondary-button" onClick={reset}>取消</button>}</div></form>
      <div className="vending-admin-card vending-admin-fees"><h3>自販機管理表</h3><strong className="vending-admin-total">{ownFees.length ? `${yen.format(ownFees.reduce((sum, machine) => sum + feeMap.get(machine.vending_machine_id)!, 0))}円` : '月次フィー未連携'}</strong><p>{month.replace('-', '年')}月の予定額はKANAMEISAI連携後に表示されます。</p><div className="vending-admin-table-wrap"><table><thead><tr><th>ビル</th><th>会社</th><th className="numeric">台数</th><th className="numeric">料率</th><th>状態</th><th className="numeric">予定額</th><th>操作</th></tr></thead><tbody>{machines.length ? machines.map((machine) => <tr key={machine.vending_machine_id}><td>{assets.find((asset) => asset.asset_id === machine.asset_id)?.short_name || assets.find((asset) => asset.asset_id === machine.asset_id)?.asset_name || '—'}</td><td>{machine.company_name}</td><td className="numeric">{machine.machine_count ?? '未設定'}</td><td className="numeric">{machine.fee_rate == null ? '未設定' : `${machine.fee_rate}%`}</td><td>{machine.is_active ? '稼働中' : '停止中'}</td><td className="numeric">{feeMap.has(machine.vending_machine_id) ? `${yen.format(feeMap.get(machine.vending_machine_id)!)}円` : '未連携'}</td><td><button type="button" onClick={() => { setEditingId(machine.vending_machine_id); setAssetId(machine.asset_id); setCompany(machine.company_name); setCount(machine.machine_count == null ? '' : String(machine.machine_count)); setRate(machine.fee_rate == null ? '' : String(machine.fee_rate)); }}>編集</button><button type="button" disabled={busy} onClick={() => void toggle(machine)}>{machine.is_active ? '停止' : '再開'}</button></td></tr>) : <tr><td colSpan={7}>登録がありません。</td></tr>}</tbody></table></div></div>
    </div>
  </section>;
}
