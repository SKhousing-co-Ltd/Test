import { useEffect, useMemo, useState, type DragEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { supabase } from './lib/supabase';
import { alignCrossBillingRows, alignStatementTenantFloors, applyCurrentBillingDisplayNames, buildInvoiceSheet, includeUnbilledCodes, loadSavedInvoiceSheet, resolveCrossAssetRows, statementChargeRows, statementRows, type InvoiceSheet, type StatementBillingCode, type StatementRow } from './utils/invoiceSheet';
import { mergeRecurringInvoiceRows } from './utils/recurringInvoiceRows';
import type { BillingPeriod } from './TenantBillingControls';
import { loadSavedBillingCodeOrder, loadSavedTenantOrder, moveBefore, saveBillingCodeOrder, saveTenantOrder } from './utils/tenantOrder';
import { monthStart, spotInvoicesForMonth } from './utils/spotInvoices';
import { RevenuePostingPanel } from './RevenuePostingPanel';
import { PaymentReconciliationPanel } from './PaymentReconciliationPanel';
import './BillingStatementPage.css';

// 入金明細表・請求明細表です。中身はすべて請求書作成の内容から作ります。
//   請求書作成を保存していれば、その保存内容（手で直した金額・税区分なども含む）を、
//   保存していなければ、請求書作成と同じくレントロール・検針データから作った内容を表示します。
// 行は請求書1通ごとで、請求種別の列には明細の金額を請求種別ごとに合計して出し、
// 小計・消費税・合計は請求書の金額（消費税は課税の明細の合計×10%、切り捨て）を使います。
type StatementKind = 'payment' | 'invoice';
type ChargeType = { billing_charge_type_id: string; charge_type_name: string; sort_order?: number };
type BillingLineItem = { billing_charge_type_id: string; line_item_name: string; display_name: string | null };
type Column = { key: string; label: string };
const currency = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 0 });
const amount = (value: number) => value ? currency.format(value) : '—';
type ColumnWidthKey = 'code' | 'floor' | 'tenant' | 'amount' | 'date';
const columnWidthStorageKey = 'tenant-billing-statement-column-widths-v1';
const defaultColumnWidths: Record<ColumnWidthKey, number> = { code: 72, floor: 54, tenant: 420, amount: 125, date: 94 };
const loadColumnWidths = (): Record<ColumnWidthKey, number> => {
  try {
    const saved = JSON.parse(localStorage.getItem(columnWidthStorageKey) ?? '{}') as Partial<Record<ColumnWidthKey, number>>;
    return Object.fromEntries(Object.entries(defaultColumnWidths).map(([key, width]) => [key, Number.isFinite(saved[key as ColumnWidthKey]) ? Math.max(44, saved[key as ColumnWidthKey]!) : width])) as Record<ColumnWidthKey, number>;
  } catch { return defaultColumnWidths; }
};

export function BillingStatementPage({ kind, propertyId, propertyName, period, canEdit }: { kind: StatementKind; propertyId: string; propertyName: string; period: BillingPeriod; canEdit: boolean }) {
  const [rows, setRows] = useState<StatementRow[]>([]);
  const [billingCodeIds, setBillingCodeIds] = useState<Record<string, string>>({});
  const [spotRows, setSpotRows] = useState<StatementRow[]>([]);
  const [includeSpots, setIncludeSpots] = useState(false);
  const [invoiceSheet, setInvoiceSheet] = useState<InvoiceSheet | null>(null);
  const [chargeTypes, setChargeTypes] = useState<ChargeType[]>([]);
  const [invoiceIssueDate, setInvoiceIssueDate] = useState('');
  const [crossBillingAdjustment, setCrossBillingAdjustment] = useState(0);
  const [paymentDisplay, setPaymentDisplay] = useState<Record<string, { unpaid: number; received: number; dates: string[] }>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropBefore, setDropBefore] = useState<number | null>(null);
  const [columnWidths, setColumnWidths] = useState(loadColumnWidths);
  const calendarYear = period.fiscalYear + (period.month <= 3 ? 1 : 0);
  useEffect(() => { localStorage.setItem(columnWidthStorageKey, JSON.stringify(columnWidths)); }, [columnWidths]);
  const startColumnResize = (key: ColumnWidthKey, event: ReactPointerEvent<HTMLButtonElement>) => {
    event.preventDefault(); event.stopPropagation();
    const startX = event.clientX;
    const startWidth = columnWidths[key];
    const resize = (moveEvent: PointerEvent) => setColumnWidths((current) => ({ ...current, [key]: Math.max(key === 'tenant' ? 120 : 44, startWidth + moveEvent.clientX - startX) }));
    const stop = () => { window.removeEventListener('pointermove', resize); window.removeEventListener('pointerup', stop); document.body.classList.remove('statement-column-resizing'); };
    document.body.classList.add('statement-column-resizing');
    window.addEventListener('pointermove', resize); window.addEventListener('pointerup', stop);
  };
  const resizer = (label: string, key: ColumnWidthKey) => <button type="button" className="statement-column-resizer" aria-label={`${label}の列幅を変更`} onPointerDown={(event) => startColumnResize(key, event)} />;
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (!supabase || !propertyId) { setRows([]); setChargeTypes([]); setLoading(false); return; }
      setLoading(true); setError('');
      try {
        const [lineItemResult, typeResult, saved, savedOrder, recurringResult, spotResult, codeResult, savedCodeOrder] = await Promise.all([
          supabase.from('asset_billing_line_item').select('billing_charge_type_id, line_item_name, display_name').eq('asset_id', propertyId).eq('is_active', true),
          supabase.from('billing_charge_type').select('billing_charge_type_id, charge_type_name, sort_order').eq('is_active', true).order('sort_order'),
          loadSavedInvoiceSheet(supabase, propertyId, calendarYear, period.month),
          loadSavedTenantOrder(supabase, propertyId),
          supabase.from('tenant_invoice_sheet').select('sheet,billing_month').eq('asset_id', propertyId).lt('billing_month', `${calendarYear}-${String(period.month).padStart(2, '0')}-01`).order('billing_month', { ascending: false }),
          supabase.from('tenant_invoice_sheet').select('sheet').eq('asset_id', propertyId),
          supabase.from('billing_code').select('billing_code_id,tenant_id,issue_code,recipient_name,invoice_display_name,tenant:tenant_master(tenant_name)').eq('property_id', propertyId).eq('is_active', true).order('issue_code'),
          loadSavedBillingCodeOrder(supabase, propertyId),
        ]);
        if (lineItemResult.error || typeResult.error) throw new Error(`明細項目の請求種別を読み込めませんでした: ${lineItemResult.error?.message ?? typeResult.error?.message}`);
        if (recurringResult.error) throw new Error(`継続明細を読み込めませんでした: ${recurringResult.error.message}`);
        if (spotResult.error) throw new Error(`スポット請求書を読み込めませんでした: ${spotResult.error.message}`);
        if (codeResult.error) throw new Error(`テナントコードを読み込めませんでした: ${codeResult.error.message}`);
        const billingCodes = codeResult.data as unknown as StatementBillingCode[];
        const codeIds = Object.fromEntries(billingCodes.map((code) => [code.issue_code, code.billing_code_id]));
        setBillingCodeIds(codeIds);
        const rawBaseSheet = saved?.sheet.rows.length ? saved.sheet : { ...(await buildInvoiceSheet(supabase, propertyId, propertyName, calendarYear, period.month)).sheet, spotInvoices: saved?.sheet.spotInvoices ?? [] };
        const baseSheet = saved && rawBaseSheet.rows.some((row) => row.sourceContractId) && !Object.values(rawBaseSheet.invoiceStatuses ?? {}).some((status) => status.state === 'issued')
          ? alignCrossBillingRows(rawBaseSheet, (await buildInvoiceSheet(supabase, propertyId, propertyName, calendarYear, period.month)).sheet)
          : rawBaseSheet;
        const sheet = mergeRecurringInvoiceRows(baseSheet, (recurringResult.data ?? []).map((record) => record.sheet as InvoiceSheet), `${calendarYear}-${String(period.month).padStart(2, '0')}-01`);
        if (cancelled) return;
        const usedTypeIds = new Set(((lineItemResult.data ?? []) as BillingLineItem[]).map((item) => item.billing_charge_type_id));
        const configuredTypes = ((typeResult.data ?? []) as ChargeType[]).filter((type) => usedTypeIds.has(type.billing_charge_type_id));
        const knownChargeTypes = new Set(configuredTypes.map((type) => type.charge_type_name));
        const tenantRank = new Map(savedOrder.sort((left, right) => left.sort_order - right.sort_order).map((item, index) => [item.tenant_id, index]));
        const codeRank = new Map(savedCodeOrder.map((item) => [item.billing_code_id, item.sort_order]));
        const currentNames = await applyCurrentBillingDisplayNames(supabase, propertyId, sheet.rows);
        const resolvedRows = await resolveCrossAssetRows(supabase, propertyId, calendarYear, period.month, currentNames.map((row, index) => sheet.invoiceStatuses?.[row.invoiceKey] ? sheet.rows[index] : row));
        const typeNames = new Map(((typeResult.data ?? []) as ChargeType[]).map((type) => [type.billing_charge_type_id, type.charge_type_name]));
        const chargeTypeByItem = new Map(((lineItemResult.data ?? []) as BillingLineItem[]).map((item) => [item.display_name || item.line_item_name, typeNames.get(item.billing_charge_type_id)]));
        const displayRows = resolvedRows.map((row) => row.id.includes(':manual:')
          ? { ...row, chargeType: chargeTypeByItem.get(row.values[11]) ?? row.chargeType }
          : row);
        if (cancelled) return;
        const physicalRows = displayRows.filter((row) => !row.sourceAssetId || row.sourceAssetId === propertyId);
        const matchingSpots = spotInvoicesForMonth((spotResult.data ?? []).map((record) => record.sheet as InvoiceSheet), monthStart(calendarYear, period.month));
        const currentSpotRows = matchingSpots.filter((spot) => spot.state !== 'draft').flatMap((spot) => spot.rows);
        const hasOtherCharges = [...physicalRows, ...currentSpotRows].some((row) => !knownChargeTypes.has(row.chargeType));
        setChargeTypes(hasOtherCharges && !knownChargeTypes.has('その他') ? [...configuredTypes, { billing_charge_type_id: 'other', charge_type_name: 'その他' }] : configuredTypes);
        const physicalTotal = statementRows(physicalRows).reduce((sum, row) => sum + row.total, 0);
        const issuedTotal = statementRows(displayRows.filter((row) => !row.billedByAssetId)).reduce((sum, row) => sum + row.total, 0);
        setCrossBillingAdjustment(issuedTotal - physicalTotal);
        setRows(alignStatementTenantFloors(includeUnbilledCodes(statementRows(statementChargeRows(physicalRows, knownChargeTypes)), billingCodes)).sort((left, right) => (tenantRank.get(left.tenantId) ?? Number.MAX_SAFE_INTEGER) - (tenantRank.get(right.tenantId) ?? Number.MAX_SAFE_INTEGER) || (codeRank.get(codeIds[left.code]) ?? Number.MAX_SAFE_INTEGER) - (codeRank.get(codeIds[right.code]) ?? Number.MAX_SAFE_INTEGER)));
        setSpotRows(statementRows(statementChargeRows(currentSpotRows, knownChargeTypes)));
        setInvoiceSheet({ ...sheet, rows: displayRows });
        const billedByAssets = [...new Set(displayRows.map((row) => row.billedByAssetId).filter((id): id is string => Boolean(id)))];
        if (billedByAssets.length && !saved?.sheet.invoiceIssueDate) {
          const { data: billingSheets, error: billingSheetError } = await supabase.from('tenant_invoice_sheet').select('sheet').eq('billing_month', `${calendarYear}-${String(period.month).padStart(2, '0')}-01`).in('asset_id', billedByAssets);
          if (billingSheetError) throw billingSheetError;
          setInvoiceIssueDate((billingSheets ?? []).map((record) => (record.sheet as InvoiceSheet).invoiceIssueDate).find(Boolean) ?? '');
        } else setInvoiceIssueDate(saved?.sheet.invoiceIssueDate ?? '');
      } catch (loadError) {
        if (cancelled) return;
        setError(loadError instanceof Error ? loadError.message : '明細を読み込めませんでした'); setRows([]); setSpotRows([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load(); return () => { cancelled = true; };
  }, [propertyId, propertyName, calendarYear, period.month]);

  const endDrag = () => { setDragIndex(null); setDropBefore(null); };
  const dragOver = (event: DragEvent<HTMLTableRowElement>, index: number) => {
    if (dragIndex === null) return;
    event.preventDefault(); event.dataTransfer.dropEffect = 'move';
    const box = event.currentTarget.getBoundingClientRect();
    setDropBefore(event.clientY < box.top + box.height / 2 ? index : index + 1);
  };
  const drop = async (event: DragEvent<HTMLTableRowElement>) => {
    event.preventDefault();
    if (includeSpots) { endDrag(); return; }
    if (dragIndex === null || dropBefore === null || dropBefore === dragIndex || dropBefore === dragIndex + 1 || !supabase) { endDrag(); return; }
    const next = moveBefore(rows, dragIndex, dropBefore);
    setRows(next); endDrag(); setNotice('並び順を保存しています…'); setError('');
    try { await saveTenantOrder(supabase, propertyId, next.map((row) => row.tenantId)); await saveBillingCodeOrder(supabase, propertyId, next.map((row) => billingCodeIds[row.code])); setNotice('テナント並び順を保存しました。'); }
    catch (saveError) { setError(saveError instanceof Error ? saveError.message : 'テナント並び順を保存できませんでした'); setNotice(''); }
  };

  // 列は明細項目で使っている請求種別だけを並べます。
  const columns = useMemo<Column[]>(() => {
    return chargeTypes.map((type) => ({ key: type.charge_type_name, label: type.charge_type_name }));
  }, [chargeTypes]);
  const title = kind === 'payment' ? '入金明細表' : '請求明細表';
  const allRows = useMemo(() => [...rows, ...spotRows], [rows, spotRows]);
  const visibleRows = includeSpots ? allRows : rows;
  const spotKeys = new Set(spotRows.map((row) => row.key));
  const columnTotals = useMemo(() => columns.map((column) => visibleRows.reduce((sum, row) => sum + (row.amounts[column.key] ?? 0), 0)), [visibleRows, columns]);
  const columnCounts = useMemo(() => columns.map((column) => visibleRows.reduce((sum, row) => sum + (row.counts[column.key] ?? 0), 0)), [visibleRows, columns]);
  const subtotal = visibleRows.reduce((sum, row) => sum + row.subtotal, 0);
  const tax = visibleRows.reduce((sum, row) => sum + row.tax, 0);
  const total = visibleRows.reduce((sum, row) => sum + row.total, 0);
  const dueDates = [...new Set(visibleRows.map((row) => row.dueDate).filter(Boolean))];
  const columnCount = 3 + columns.length + 3 + (kind === 'payment' ? 3 : 0);
  return <section className="billing-statement-page">
    <header className="billing-statement-heading">
      <div className="billing-statement-title"><div><h3>{title}（{propertyName || '物件未選択'}）</h3></div><label><input type="checkbox" checked={includeSpots} onChange={(event) => setIncludeSpots(event.target.checked)} />スポット発行分を含む</label></div>
      <div className="billing-statement-dates">
        {kind === 'invoice' && <span>支払期日：{dueDates.length ? dueDates.join('・') : '未設定'}</span>}
        {kind === 'invoice' && <span>請求書発行日：{invoiceIssueDate ? invoiceIssueDate.replace(/-/g, '/') : '未設定'}</span>}
        {kind === 'invoice' && canEdit && <span id="revenue-posting-toolbar" />}
      </div>
    </header>
    {kind === 'payment' && <PaymentReconciliationPanel propertyId={propertyId} period={period} rows={allRows} invoiceSheet={invoiceSheet} canEdit={canEdit} onChange={setPaymentDisplay} />}
    {kind === 'invoice' && canEdit && <RevenuePostingPanel propertyId={propertyId} propertyName={propertyName} period={period} statementOrder={[...rows, ...spotRows].map((row) => ({ code: row.code, tenantName: row.tenantName }))} />}
    {notice && <p className="billing-statement-notice">{notice}</p>}
    {error && <p className="billing-statement-notice">{error}</p>}
    <div className="billing-statement-table-wrap"><table style={{ width: 34 + columnWidths.code + columnWidths.floor + columnWidths.tenant + columnWidths.amount * (columns.length + 3 + (kind === 'payment' ? 2 : 0)) + (kind === 'payment' ? columnWidths.date : 0) }}>
      <colgroup><col className="statement-handle" /><col style={{ width: columnWidths.code }} /><col style={{ width: columnWidths.floor }} /><col style={{ width: columnWidths.tenant }} />{columns.map((column) => <col style={{ width: columnWidths.amount }} key={column.key} />)}<col style={{ width: columnWidths.amount }} /><col style={{ width: columnWidths.amount }} /><col style={{ width: columnWidths.amount }} />{kind === 'payment' && <><col style={{ width: columnWidths.amount }} /><col style={{ width: columnWidths.amount }} /><col style={{ width: columnWidths.date }} /></>}</colgroup>
      <thead><tr><th aria-label="並べ替え" /><th>コード{resizer('コード', 'code')}</th><th>階{resizer('階', 'floor')}</th><th>テナント名{resizer('テナント名', 'tenant')}</th>{columns.map((column) => <th className="numeric" key={column.key}>{column.label}{resizer(column.label, 'amount')}</th>)}<th className="numeric">小計{resizer('小計', 'amount')}</th><th className="numeric">消費税{resizer('消費税', 'amount')}</th><th className="numeric">合計{resizer('合計', 'amount')}</th>{kind === 'payment' && <><th className="numeric">未入金額{resizer('未入金額', 'amount')}</th><th className="numeric">入金額{resizer('入金額', 'amount')}</th><th>入金日{resizer('入金日', 'date')}</th></>}</tr></thead>
      <tbody>{loading ? <tr><td colSpan={columnCount + 1}>読み込み中…</td></tr> : visibleRows.map((row, index) => <tr key={row.key} className={[spotKeys.has(row.key) ? 'statement-spot-row' : '', dragIndex === index ? 'statement-dragging' : '', dropBefore === index ? 'statement-drop-before' : '', dropBefore === index + 1 && index === visibleRows.length - 1 ? 'statement-drop-after' : ''].filter(Boolean).join(' ') || undefined} onDragOver={(event) => dragOver(event, index)} onDrop={(event) => void drop(event)}>
        <td className="statement-handle-cell"><span className={`statement-drag-handle${includeSpots ? ' statement-drag-handle-hidden' : ''}`} draggable={!includeSpots} title={includeSpots ? undefined : 'ドラッグして並べ替え'} aria-label={includeSpots ? undefined : `${row.tenantName}を並べ替え`} aria-hidden={includeSpots || undefined} onDragStart={(event) => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', row.key); setDragIndex(index); }} onDragEnd={endDrag}>⋮⋮</span></td>
        <td><strong>{row.code || '—'}</strong></td><td>{row.floor.replace(/[FＦ]$/i, '') || '—'}</td><td>{row.tenantName}{spotKeys.has(row.key) && <small className="statement-spot-label">スポット</small>}</td>
        {columns.map((column) => <td className="numeric" key={column.key}>{amount(row.amounts[column.key] ?? 0)}</td>)}
        <td className="numeric">{amount(row.subtotal)}</td><td className="numeric">{amount(row.tax)}</td><td className="numeric total">{amount(row.total)}</td>
        {kind === 'payment' && <><td className="numeric">{amount(paymentDisplay[row.key]?.unpaid ?? row.total)}</td><td className="numeric">{amount(paymentDisplay[row.key]?.received ?? 0)}</td><td>{paymentDisplay[row.key]?.dates.map((date) => date.replace(/-/g, '/')).join('・') || '—'}</td></>}
      </tr>)}{!loading && !visibleRows.length && <tr><td colSpan={columnCount + 1} className="billing-statement-empty">請求書がありません。</td></tr>}</tbody>
      <tfoot>{visibleRows.length > 0 && <><tr><th colSpan={4}>合計</th>{columnTotals.map((value, index) => <th className="numeric" key={columns[index].key}>{amount(value)}{/駐車|駐輪/.test(columns[index].key) && <small className="statement-count-total">{columnCounts[index].toLocaleString('ja-JP')}台</small>}</th>)}<th className="numeric">{amount(subtotal)}</th><th className="numeric">{amount(tax)}</th><th className="numeric total">{amount(total)}</th>{kind === 'payment' && <><th className="numeric">{amount(visibleRows.reduce((sum, row) => sum + (paymentDisplay[row.key]?.unpaid ?? row.total), 0))}</th><th className="numeric">{amount(visibleRows.reduce((sum, row) => sum + (paymentDisplay[row.key]?.received ?? 0), 0))}</th><th>—</th></>}</tr>{crossBillingAdjustment !== 0 && <tr><th colSpan={4 + columns.length + 2}>発行金額合計</th><th className="numeric total">{amount(total + crossBillingAdjustment)}</th>{kind === 'payment' && <th colSpan={3} />}</tr>}</>}</tfoot>
    </table></div>
  </section>;
}
