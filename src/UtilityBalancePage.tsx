import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from './lib/supabase';
import './UtilityBalancePage.css';

type Asset = { asset_id: string; asset_code: number; asset_name: string; short_name: string | null };
type Utility = { key: 'electricity' | 'water' | 'gas' | 'total'; name: string };
type BillingLine = { asset_id: string; billing_charge_type_id: string };
type ChargeType = { billing_charge_type_id: string; utility_kind: string | null };
type UtilityContract = { asset_id: string; report_category: string; is_active: boolean };
const utilities: Utility[] = [
  { key: 'electricity', name: '電気' },
  { key: 'water', name: '水道' },
  { key: 'gas', name: 'ガス' },
];
const kinds = ['収入', '支出', '収支計'] as const;
const currentFiscalYear = () => { const now = new Date(); return now.getFullYear() - (now.getMonth() < 3 ? 1 : 0); };
const monthsFor = (year: number) => Array.from({ length: 12 }, (_, index) => `${index < 9 ? year : year + 1}年${index < 9 ? index + 4 : index - 8}月`);

export function UtilityBalancePage() {
  const [assets, setAssets] = useState<Asset[]>([]);
  const [assetId, setAssetId] = useState('');
  const [fiscalYear, setFiscalYear] = useState(currentFiscalYear);
  const [basis, setBasis] = useState<'accrual' | 'billing'>('accrual');
  const [metric, setMetric] = useState<'amount' | 'usage'>('amount');
  const [utilityFilter, setUtilityFilter] = useState<'all' | Utility['key']>('all');
  const [error, setError] = useState('');
  const [incomeUse, setIncomeUse] = useState<Set<string> | null>(null);
  const [incomeError, setIncomeError] = useState('');
  const [expenseUse, setExpenseUse] = useState<Set<string> | null>(null);
  const [contractSyncedAssets, setContractSyncedAssets] = useState<Set<string>>(new Set());
  const [contractError, setContractError] = useState('');
  useEffect(() => {
    if (!supabase) return;
    void supabase.from('asset_master').select('asset_id,asset_code,asset_name,short_name').eq('is_utility_balance_visible', true).order('asset_code').range(0, 1999).then(({ data, error: reason }) => {
      if (reason) setError(reason.message);
      else setAssets((data ?? []) as Asset[]);
    });
  }, []);
  useEffect(() => {
    if (!supabase) return;
    let active = true;
    void (async () => {
      const [contracts, synced] = await Promise.all([
        supabase.from('kanameisai_utility_contract_master').select('asset_id,report_category,is_active').eq('is_active', true).range(0, 1999),
        supabase.from('kanameisai_utility_contract_sync').select('asset_id').range(0, 1999),
      ]);
      if (contracts.error || synced.error) throw contracts.error ?? synced.error;
      if (active) {
        setExpenseUse(new Set(((contracts.data ?? []) as UtilityContract[]).map((row) => `${row.asset_id}:${row.report_category}`)));
        setContractSyncedAssets(new Set(((synced.data ?? []) as { asset_id: string }[]).map((row) => row.asset_id)));
        setContractError('');
      }
    })().catch((reason) => { if (active) setContractError(reason instanceof Error ? reason.message : String(reason)); });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!supabase) return;
    let active = true;
    void (async () => {
      const used = new Set<string>();
      const types = await supabase.from('billing_charge_type').select('billing_charge_type_id,utility_kind').eq('is_active', true);
      if (types.error) throw types.error;
      const categoryByType = new Map(((types.data ?? []) as ChargeType[]).map((row) => [row.billing_charge_type_id, row.utility_kind]));
      for (let offset = 0; ; offset += 1000) {
        const page = await supabase.from('asset_billing_line_item').select('asset_id,billing_charge_type_id').eq('is_active', true).order('asset_billing_line_item_id').range(offset, offset + 999);
        if (page.error) throw page.error;
        const rows = (page.data ?? []) as BillingLine[];
        rows.forEach((row) => { const category = categoryByType.get(row.billing_charge_type_id); if (category) used.add(`${row.asset_id}:${category}`); });
        if (rows.length < 1000) break;
      }
      if (active) { setIncomeUse(used); setIncomeError(''); }
    })().catch((reason) => { if (active) setIncomeError(reason instanceof Error ? reason.message : String(reason)); });
    return () => { active = false; };
  }, []);
  const visibleAssets = useMemo(() => assetId ? assets.filter((asset) => asset.asset_id === assetId) : assets, [assets, assetId]);
  const months = monthsFor(fiscalYear);
  const label = metric === 'amount' ? '金額（円）' : '使用量';
  const shownUtilities = utilityFilter === 'all' ? utilities : utilityFilter === 'total' ? [{ key: 'total', name: '合計' } as Utility] : utilities.filter((utility) => utility.key === utilityFilter);
  const showUtilityColumn = utilityFilter === 'all';
  const columnCount = 17 + (showUtilityColumn ? 1 : 0);
  return <section className="utility-balance-page">
    <header className="admin-console-page-heading"><p className="section-kicker">DEVELOPMENT / UTILITY BALANCE</p><h1>公共料金収支</h1><p>ビルごとの電気・水道・ガスの収入、支出、収支計を年度別に確認します。</p></header>
    <div className="utility-balance-notice" role="status"><strong>画面準備中</strong><span>金額・使用量は未連携です。「—」は未集計を示します。KANAMEISAI契約の同期前は、契約の有無を判定しません。</span></div>
    <div className="utility-balance-controls">
      <label>年度<select value={fiscalYear} onChange={(event) => setFiscalYear(Number(event.target.value))}>{Array.from({ length: 7 }, (_, index) => currentFiscalYear() + 1 - index).map((year) => <option key={year} value={year}>{year}年度（4月～翌3月）</option>)}</select></label>
      <label>ビル<select value={assetId} onChange={(event) => setAssetId(event.target.value)}><option value="">全ビル</option>{assets.map((asset) => <option key={asset.asset_id} value={asset.asset_id}>{asset.asset_code}　{asset.short_name || asset.asset_name}</option>)}</select></label>
      <label>分類<select value={utilityFilter} onChange={(event) => { const value = event.target.value as typeof utilityFilter; setUtilityFilter(value); if (value === 'total') setMetric('amount'); }}><option value="all">すべて</option><option value="electricity">電気</option><option value="water">水道</option><option value="gas">ガス</option><option value="total">合計</option></select></label>
      <fieldset><legend>集計方法</legend><button type="button" aria-pressed={basis === 'accrual'} onClick={() => setBasis('accrual')}>発生ベース</button><button type="button" aria-pressed={basis === 'billing'} onClick={() => setBasis('billing')}>請求ベース</button></fieldset>
      <fieldset><legend>表示項目</legend><button type="button" aria-pressed={metric === 'amount'} onClick={() => setMetric('amount')}>金額</button><button type="button" aria-pressed={metric === 'usage'} disabled={utilityFilter === 'total'} title={utilityFilter === 'total' ? '費目間で使用量の単位が異なるため合計しません' : undefined} onClick={() => setMetric('usage')}>使用量</button></fieldset>
    </div>
    <p className="utility-balance-rule">{basis === 'accrual' ? '対象期間の日数で収入・支出の金額と使用量を各月へ配分します。端数は最終月で調整し、明細全体の合計を保ちます。' : '収入は請求月、支出は引落日（支払日）の月に計上します。'} 「合計」は金額のみ表示します。</p>
    {error && <p role="alert" className="utility-balance-error">ビル一覧を取得できませんでした: {error}</p>}
    {incomeError && <p role="alert" className="utility-balance-error">収入分類を確認できませんでした: {incomeError}</p>}
    {contractError && <p role="alert" className="utility-balance-error">KANAMEISAI契約を確認できませんでした: {contractError}</p>}
    <div className="utility-balance-table-wrap"><table><thead><tr>{showUtilityColumn && <th rowSpan={2}>分類</th>}<th rowSpan={2}>ビル</th><th rowSpan={2}>区分</th><th colSpan={12}>{fiscalYear}年度・{basis === 'accrual' ? '発生ベース' : '請求ベース'}・{label}</th><th rowSpan={2}>年度合計</th><th rowSpan={2}>前年同期</th><th rowSpan={2}>前年差</th></tr><tr>{months.map((month) => <th key={month}>{month}</th>)}</tr></thead><tbody>{shownUtilities.flatMap((utility) => visibleAssets.flatMap((asset) => kinds.map((kind, index) => { const unusedIncome = kind === '収入' && utility.key !== 'total' && incomeUse !== null && !incomeUse.has(`${asset.asset_id}:${utility.key}`); const unusedExpense = kind === '支出' && utility.key !== 'total' && expenseUse !== null && contractSyncedAssets.has(asset.asset_id) && !expenseUse.has(`${asset.asset_id}:${utility.key}`); return <tr key={`${utility.key}:${asset.asset_id}:${kind}`} className={`${kind === '収支計' ? 'utility-balance-total ' : ''}${unusedIncome || unusedExpense ? 'utility-balance-unused' : ''}`} title={unusedIncome ? 'テナント請求で、この公共料金分類の有効な請求種別を使用していません' : unusedExpense ? 'KANAMEISAI契約マスタに、この帳票分類の有効な契約はありません' : undefined}>{showUtilityColumn && index === 0 && <th scope="rowgroup" rowSpan={3} className={`utility-balance-category utility-balance-${utility.key}`}>{utility.name}</th>}{index === 0 && <th scope="rowgroup" rowSpan={3}>{asset.short_name || asset.asset_name}</th>}<td>{kind}</td>{months.map((month) => <td key={month}>—</td>)}<td>—</td><td>—</td><td>—</td></tr>; })))}{!visibleAssets.length && <tr><td colSpan={columnCount} className="utility-balance-empty">物件登録で「公共料金収支」をオンにしたビルがありません。</td></tr>}</tbody></table></div>
    <p className="utility-balance-footnote">前年差は「年度合計 − 前年同期」です。収支計は各費目・各月の「収入 − 支出」で計算します。異なる費目の使用量は合算しません。</p>
    <Link to="/admin/development">開発中の機能へ戻る</Link>
  </section>;
}
