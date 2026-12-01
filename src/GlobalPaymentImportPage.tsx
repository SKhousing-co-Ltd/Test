import { useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type KeyboardEvent } from 'react';
import { supabase } from './lib/supabase';
import { readJournalPayments, type PaymentJournalRow } from './utils/paymentJournalImport';
import './GlobalPaymentImportPage.css';

type Asset = { asset_id: string; asset_code: number; asset_name: string; short_name: string | null };
type ImportRecord = { file_name: string; row_count: number; imported_at: string };
const yen = new Intl.NumberFormat('ja-JP');
const previousMonth = () => { const now = new Date(); const prior = new Date(now.getFullYear(), now.getMonth() - 1, 1); return `${prior.getFullYear()}-${String(prior.getMonth() + 1).padStart(2, '0')}`; };

export function GlobalPaymentImportPage({ canEdit, initialJournalMonth, onImported }: { canEdit: boolean; initialJournalMonth?: string; onImported?: () => void }) {
  const [month, setMonth] = useState(initialJournalMonth?.slice(0, 7) || previousMonth());
  const [assets, setAssets] = useState<Asset[]>([]);
  const [unconfirmed, setUnconfirmed] = useState<Array<{ asset_id: string; asset_name: string }>>([]);
  const [existing, setExisting] = useState<ImportRecord | null>(null);
  const [sourceRows, setSourceRows] = useState<PaymentJournalRow[] | null>(null);
  const [fileName, setFileName] = useState('');
  const [busy, setBusy] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const dragDepth = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => { if (initialJournalMonth) setMonth(initialJournalMonth.slice(0, 7)); }, [initialJournalMonth]);
  const refresh = async () => {
    if (!supabase) return;
    const [assetResult, importResult, confirmationResult] = await Promise.all([
      supabase.from('asset_master').select('asset_id,asset_code,asset_name,short_name').eq('is_tenant_billing_enabled', true).order('asset_code'),
      supabase.from('tenant_payment_monthly_import').select('file_name,row_count,imported_at').eq('journal_month', `${month}-01`).maybeSingle(),
      supabase.rpc('tenant_payment_unconfirmed_assets', { p_journal_month: `${month}-01` }),
    ]);
    if (assetResult.error || importResult.error || confirmationResult.error) throw assetResult.error || importResult.error || confirmationResult.error;
    setAssets((assetResult.data ?? []) as Asset[]);
    setUnconfirmed((confirmationResult.data ?? []) as Array<{ asset_id: string; asset_name: string }>);
    setExisting(importResult.data as ImportRecord | null);
  };
  useEffect(() => { let active = true; setError(''); setSourceRows(null); void refresh().catch((reason) => { if (active) setError(reason instanceof Error ? reason.message : '取込状況を読み込めませんでした。'); }); return () => { active = false; }; }, [month]);
  const targetCodes = useMemo(() => new Set(assets.map((asset) => String(asset.asset_code))), [assets]);
  const currentRows = useMemo(() => (sourceRows ?? []).filter((row) => row.paymentDate.slice(0, 7) === month), [sourceRows, month]);
  const targetRows = useMemo(() => currentRows.filter((row) => targetCodes.has(row.assetCode)), [currentRows, targetCodes]);
  const totals = useMemo(() => {
    const byCode = new Map<string, { count: number; amount: number }>();
    for (const row of targetRows) { const current = byCode.get(row.assetCode) ?? { count: 0, amount: 0 }; current.count += 1; current.amount += row.amount; byCode.set(row.assetCode, current); }
    return byCode;
  }, [targetRows]);
  const readFile = async (file: File) => {
    if (busy || !month || !assets.length) return;
    if (!/\.(xlsx|xlsm)$/i.test(file.name)) { setSourceRows(null); setError('Excelファイル（.xlsx または .xlsm）を選択してください。'); return; }
    setBusy(true); setError(''); setNotice('');
    try { setSourceRows(await readJournalPayments(file)); setFileName(file.name); }
    catch (reason) { setSourceRows(null); setError(reason instanceof Error ? reason.message : '仕訳日記帳を読み込めませんでした。'); }
    finally { setBusy(false); }
  };
  const chooseFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) void readFile(file);
    event.target.value = '';
  };
  const dragFile = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault(); event.stopPropagation();
    if (!busy && month && assets.length) event.dataTransfer.dropEffect = 'copy';
  };
  const enterDropzone = (event: DragEvent<HTMLDivElement>) => {
    dragFile(event);
    if (busy || !month || !assets.length) return;
    dragDepth.current += 1; setDragActive(true);
  };
  const leaveDropzone = (event: DragEvent<HTMLDivElement>) => {
    dragFile(event);
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragActive(false);
  };
  const dropFile = (event: DragEvent<HTMLDivElement>) => {
    dragFile(event); dragDepth.current = 0; setDragActive(false);
    const file = event.dataTransfer.files[0];
    if (file) void readFile(file);
  };
  const openPicker = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); fileInput.current?.click(); }
  };
  const importRows = async () => {
    if (!supabase || busy || !targetRows.length || unconfirmed.length) return;
    if (!window.confirm(`${month}の仕訳日記帳から、テナント請求対象${totals.size}ビル・${targetRows.length}件を取り込みます。${existing ? '既存の同月取込は置き換わります。' : ''}続けますか？`)) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const { data, error: importError } = await supabase.rpc('replace_all_tenant_payment_imports', { p_journal_month: `${month}-01`, p_file_name: fileName, p_rows: currentRows });
      if (importError) throw importError;
      const result = data as { rowCount: number; assetCount: number; completedRequestId: string | null };
      setNotice(`${result.rowCount}件を全ビル共通の仕訳日記帳から取り込みました。${result.completedRequestId ? '対象月の対応依頼も完了にしました。' : ''}`);
      setSourceRows(null); await refresh(); onImported?.();
    } catch (reason) { setError(reason instanceof Error ? reason.message : '入金仕訳を取り込めませんでした。'); }
    finally { setBusy(false); }
  };
  return <section className="global-payment-import">
    <header><div><p className="section-kicker">PAYMENT JOURNAL</p><h3>入金取込</h3><p>仕訳日記帳の「ミロク」シートを全ビルまとめて取り込みます。借方科目1120の仕訳を、貸方のビルコードで振り分けます。</p></div></header>
    <div className="global-payment-import-controls"><label>仕訳の対象月<input type="month" value={month} disabled={busy || Boolean(initialJournalMonth)} onChange={(event) => setMonth(event.target.value)} /></label></div>
    {unconfirmed.length > 0 && <p role="alert" className="global-payment-import-error">入金取込には請求対象の全ビルの請求明細確定が必要です。未確定：{unconfirmed.map((asset) => asset.asset_name).join('、')} <button type="button" onClick={() => void refresh().catch((reason) => setError(reason instanceof Error ? reason.message : '確定状況を更新できませんでした。'))}>確定状況を更新</button></p>}
    {canEdit && <div className={`global-payment-dropzone${dragActive ? ' is-dragging' : ''}${busy || !month || !assets.length ? ' is-disabled' : ''}`} role="button" tabIndex={busy || !month || !assets.length ? -1 : 0} aria-label="仕訳日記帳のExcelファイルをドロップまたは選択" aria-disabled={busy || !month || !assets.length} onClick={() => { if (!busy && month && assets.length) fileInput.current?.click(); }} onKeyDown={openPicker} onDragEnter={enterDropzone} onDragOver={dragFile} onDragLeave={leaveDropzone} onDrop={dropFile}>
      <input ref={fileInput} className="global-payment-file-input" type="file" accept=".xlsx,.xlsm" tabIndex={-1} disabled={busy || !month || !assets.length} onChange={chooseFile} />
      <span className="global-payment-dropzone-icon" aria-hidden="true">↑</span>
      <strong>{busy ? '仕訳日記帳を読み込み中…' : dragActive ? 'ここにファイルをドロップ' : '仕訳日記帳をここにドロップ'}</strong>
      <span>クリックしてファイルを選択することもできます</span>
      <small>Excelファイル（.xlsx / .xlsm）{sourceRows ? `　選択中：${fileName}` : ''}</small>
    </div>}
    {existing && <p className="global-payment-import-status">取込済み：{existing.file_name}／{existing.row_count}件／{new Date(existing.imported_at).toLocaleString('ja-JP')}</p>}
    {error && <p role="alert" className="global-payment-import-error">{error}</p>}
    {notice && <p role="status" className="global-payment-import-status">{notice}</p>}
    {sourceRows && <><p>選択月の借方1120：{currentRows.length}件。このうちテナント請求対象ビル：{targetRows.length}件・{yen.format(targetRows.reduce((sum, row) => sum + row.amount, 0))}円。対象外のビルコード：{currentRows.length - targetRows.length}件。</p><div className="global-payment-import-list"><table><thead><tr><th>ビルコード</th><th>ビル名</th><th>入金件数</th><th>入金額</th></tr></thead><tbody>{assets.filter((asset) => totals.has(String(asset.asset_code))).map((asset) => <tr key={asset.asset_id}><td>{asset.asset_code}</td><td>{asset.short_name || asset.asset_name}</td><td>{totals.get(String(asset.asset_code))!.count}</td><td>{yen.format(totals.get(String(asset.asset_code))!.amount)}円</td></tr>)}</tbody></table></div><button type="button" className="primary-button" disabled={busy || !targetRows.length || unconfirmed.length > 0} onClick={() => void importRows()}>{busy ? '取込中…' : '全ビルの入金を取り込む'}</button></>}
  </section>;
}
