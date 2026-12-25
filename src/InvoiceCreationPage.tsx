import { useEffect, useMemo, useRef, useState, type DragEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { supabase } from './lib/supabase';
import type { BillingPeriod } from './TenantBillingControls';
import {
  applyCurrentBillingDisplayNames, buildInvoiceSheet, csvHeaders, invalidAmountRows, loadSavedInvoiceSheet, numberValue, orderInvoiceCardsByTenants, recalcInvoices, reorderInvoiceCards, saveInvoiceSheet, sortInvoiceCardsByTenants, statementRows, taxCategories,
  type DuePattern, type InvoiceRow, type InvoiceSheet, type SpotInvoice,
} from './utils/invoiceSheet';
import { loadSavedBillingCodeOrder, loadSavedTenantOrder, moveBefore, saveBillingCodeOrder, saveTenantOrder } from './utils/tenantOrder';
import { buildBtobInvoiceCsv } from './utils/btobInvoiceCsv';
import { mergeRecurringInvoiceRows, removeManualInvoiceRow } from './utils/recurringInvoiceRows';
import { inheritInvoiceLineOrder, moveInvoiceLineBefore } from './utils/invoiceLineOrder';
import { inheritInvoiceLineNotes } from './utils/invoiceLineNotes';
import { beginInvoiceReissue, exportableInvoiceKeys, reissuePrefix, rowsForInvoiceKeys } from './utils/invoiceIssuance';
import Encoding from 'encoding-japanese';
import './InvoiceCreationPage.css';
import { SpotInvoicePanel } from './SpotInvoicePanel';
import { InvoiceCreationHeader } from './InvoiceCreationHeader';
import { clearDepositInvoicesIssued } from './utils/depositInvoice';
import { clearGuaranteeInvoicesIssued } from './utils/guaranteeInvoice';
import { assertRevenuePostingReleased } from './utils/revenuePostingLock';
import { adjustedInvoiceIssueDate, checkedInvoiceIssueDate } from './utils/invoiceIssueDate';
import { manualPeriodOptions, manualPeriodText } from './utils/manualInvoicePeriod';
import { reconcilePayments, type CarryApproval, type PaymentObligation, type PaymentReceipt } from './utils/paymentReconciliation';

const screenHeaders = csvHeaders.map((header, index) => index === 5 ? '請求金額（税抜）' : index === 6 ? '消費税額' : index === 7 ? '請求金額（税込）' : index === 9 ? '請求書備考' : header);
// 幅の狭い列は見出しを2行に分けて表示します。
const headerLines: Record<number, [string, string]> = { 0: ['請求書', '番号'], 1: ['発行先', 'コード'], 5: ['請求金額', '（税抜）'], 7: ['請求金額', '（税込）'] };
// 列ごとの文字ぞろえです。金額は右、コードや区分は中央にします。
const rightAlignedColumns = new Set([5, 6, 7, 12, 14, 15]);
const centerAlignedColumns = new Set([0, 1, 4, 18, 19]);
const cellClass = (column: number) => rightAlignedColumns.has(column) ? 'invoice-cell-right' : centerAlignedColumns.has(column) ? 'invoice-cell-center' : '';
const headerLabel = (column: number) => { const lines = headerLines[column]; return lines ? <span className="invoice-header-label">{lines[0]}<i>{lines[1]}</i></span> : screenHeaders[column]; };
const baseColumns = [0, 1, 2, 4, 5, 6, 7, 10, 11, 12, 13, 14, 15, 18, 19, 20];
// 請求書備考（9列目）は内容があるとき、締日の次に表示します。
const invoiceNoteColumn = 9;
// 請求書ごとの金額（税抜・消費税・税込）は明細から計算し、税率は税区分から決めるため、直接は編集しません。
const calculatedColumns = new Set([0, 5, 6, 7, 19]);
const initialColumnWidths: Record<number, number> = { 0: 88, 1: 72, 2: 150, 4: 130, 5: 100, 6: 100, 7: 100, 9: 150, 10: 132, 11: 135, 12: 48, 13: 52, 14: 96, 15: 96, 18: 70, 19: 70, 20: 130 };
const columnWidthStorageKey = 'invoice-creation-column-widths-v2';
const amountColumnVisibilityKey = 'invoice-creation-amount-columns-v2';
const amountColumns = [5, 6, 7] as const;
const loadAmountColumnVisibility = () => localStorage.getItem(amountColumnVisibilityKey) !== 'false';
const legacyColumnWidthStorageKey = 'invoice-creation-column-widths';
const loadColumnWidths = (): Record<number, number> => {
  const widths = { ...initialColumnWidths };
  try {
    const stored = JSON.parse(localStorage.getItem(columnWidthStorageKey) ?? 'null');
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      for (const column of Object.keys(initialColumnWidths)) { const width = stored[column]; if (typeof width === 'number' && width >= 44) widths[Number(column)] = width; }
      return widths;
    }
    // 旧形式は表示順の配列だったため、請求書備考を除いた並びに対応付けて引き継ぎます。
    const legacy = JSON.parse(localStorage.getItem(legacyColumnWidthStorageKey) ?? 'null');
    if (Array.isArray(legacy) && legacy.length === baseColumns.length) baseColumns.forEach((column, position) => { const width = legacy[position]; if (typeof width === 'number' && width >= 44) widths[column] = width; });
  } catch { return widths; }
  return widths;
};
const yen = new Intl.NumberFormat('ja-JP');
const currency = new Intl.NumberFormat('ja-JP');
const moneyColumns = new Set([5, 6, 7, 15]);
const moneyDisplay = (value: string) => value.trim() && Number.isFinite(Number(value.replace(/,/g, ''))) ? currency.format(Number(value.replace(/,/g, ''))) : value;
const patternMark = (number: number) => '①②③④⑤⑥⑦⑧⑨⑩'.charAt(number - 1) || String(number);
// 入金期限の見出しです。末日・25日・翌5日のように期日で表し、土日祝が翌日送りの条件だけ書き添えます。
const duePatternMark = (pattern: DuePattern) => `${pattern.month_offset ? '翌' : ''}${pattern.day_of_month === 0 ? '末日' : `${pattern.day_of_month}日`}${pattern.holiday_adjustment === 'next' ? '（休日は翌日）' : ''}`;
const duePatternLabel = (pattern: DuePattern) => `${patternMark(pattern.pattern_number)} ${pattern.month_offset ? '翌月' : '当月'}${pattern.day_of_month === 0 ? '末日' : `${pattern.day_of_month}日`}（休日は${pattern.holiday_adjustment === 'previous' ? '前日' : '翌日'}）`;
const isNonMonthEndDueDate = (value: string) => {
  const match = value.trim().match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (!match) return false;
  const year = Number(match[1]); const month = Number(match[2]); const day = Number(match[3]);
  return month >= 1 && month <= 12 && day >= 1 && day <= new Date(year, month, 0).getDate()
    && day !== new Date(year, month, 0).getDate();
};

function MultiSelectFilter({ label, options, selected, onChange }: { label: string; options: string[]; selected: Set<string> | null; onChange: (selected: Set<string> | null) => void }) {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      if (detailsRef.current && !detailsRef.current.contains(event.target as Node)) detailsRef.current.open = false;
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, []);
  const allSelected = selected === null || (options.length > 0 && options.every((option) => selected.has(option)));
  const selectedCount = allSelected ? options.length : options.filter((option) => selected.has(option)).length;
  const summary = allSelected ? 'すべて' : selectedCount === 0 ? '選択なし' : `${selectedCount}件選択`;
  const toggleOption = (option: string, checked: boolean) => {
    const next = new Set(selected ?? options);
    if (checked) next.add(option); else next.delete(option);
    onChange(next.size === options.length ? null : next);
  };
  return <div className="invoice-multi-filter"><span>{label}</span><details ref={detailsRef}><summary>{summary}</summary><div className="invoice-multi-filter-menu"><label><input type="checkbox" checked={allSelected} onChange={(event) => onChange(event.target.checked ? null : new Set())} /><strong>すべての項目</strong></label>{options.map((option) => <label key={option}><input type="checkbox" checked={allSelected || selected?.has(option) === true} onChange={(event) => toggleOption(option, event.target.checked)} /><span>{option}</span></label>)}</div></details></div>;
}

export function InvoiceCreationPage(props: { propertyId: string; propertyName: string; propertyShortName: string; period: BillingPeriod }) {
  const [mode, setMode] = useState<'monthly' | 'spot'>('monthly');
  const modeButtons = <div className="invoice-issue-mode"><button type="button" className={mode === 'monthly' ? 'active' : ''} onClick={() => setMode('monthly')}>月次発行</button><button type="button" className={mode === 'spot' ? 'active' : ''} onClick={() => setMode('spot')}>スポット発行</button></div>;
  return mode === 'monthly' ? <MonthlyInvoicePage {...props} modeButtons={modeButtons} /> : <SpotInvoicePanel {...props} modeButtons={modeButtons} />;
}

function MonthlyInvoicePage({ propertyId, propertyName, propertyShortName, period, modeButtons }: { propertyId: string; propertyName: string; propertyShortName: string; period: BillingPeriod; modeButtons: ReactNode }) {
  const [rows, setRowsState] = useState<InvoiceRow[]>([]);
  const [editingMoneyCell, setEditingMoneyCell] = useState('');
  const [billingCodeIds, setBillingCodeIds] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [showInvoiceNote, setShowInvoiceNote] = useState(false);
  const [invoiceNote, setInvoiceNote] = useState('');
  const [duePatterns, setDuePatterns] = useState<DuePattern[]>([]);
  const [duePatternByInvoice, setDuePatternByInvoice] = useState<Record<string, string>>({});
  const [dueDateByPattern, setDueDateByPattern] = useState<Record<string, string>>({});
  const [periodPatternByRow, setPeriodPatternByRow] = useState<Record<string, string>>({});
  const [periodRangeByPattern, setPeriodRangeByPattern] = useState<Record<string, { start: string; end: string }>>({});
  const [meterNotice, setMeterNotice] = useState('');
  const [termsNotice, setTermsNotice] = useState('');
  const [lineItem1Filter, setLineItem1Filter] = useState<Set<string> | null>(null);
  const [lineItem2Filter, setLineItem2Filter] = useState<Set<string> | null>(null);
  const [columnWidths, setColumnWidths] = useState<Record<number, number>>(loadColumnWidths);
  const [amountColumnVisibility, setAmountColumnVisibility] = useState(loadAmountColumnVisibility);
  const [invoiceNoteModalOpen, setInvoiceNoteModalOpen] = useState(false);
  const [selectedNoteInvoices, setSelectedNoteInvoices] = useState<Set<string>>(new Set());
  const [invoiceNoteDraft, setInvoiceNoteDraft] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dragInvoiceKey, setDragInvoiceKey] = useState<string | null>(null);
  const [dropBeforeInvoice, setDropBeforeInvoice] = useState<number | null>(null);
  const [dragLineId, setDragLineId] = useState<string | null>(null);
  const [dropLine, setDropLine] = useState<{ id: string; after: boolean } | null>(null);
  const [editingSubjectInvoiceKey, setEditingSubjectInvoiceKey] = useState<string | null>(null);
  const subjectEditorRef = useRef<HTMLDivElement>(null);
  const subjectSaveTimer = useRef<number | null>(null);
  const pendingSubject = useRef<{ code: string; value: string } | null>(null);
  const [addingRow, setAddingRow] = useState(false);
  const [editingNoteRowId, setEditingNoteRowId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [repeatNoteDraft, setRepeatNoteDraft] = useState(false);
  const [newRowInvoiceKey, setNewRowInvoiceKey] = useState('');
  const [newRowValues, setNewRowValues] = useState<Record<number, string>>({ 10: '', 11: '', 12: '', 13: '', 14: '', 15: '', 18: '課税', 20: '' });
  const [repeatNewRow, setRepeatNewRow] = useState(false);
  const [availableLineItems, setAvailableLineItems] = useState<string[]>([]);
  const [lineItemChargeTypes, setLineItemChargeTypes] = useState<Record<string, string>>({});
  const [cancelledRecurringIds, setCancelledRecurringIds] = useState<string[]>([]);
  const [invoiceStatuses, setInvoiceStatuses] = useState<NonNullable<InvoiceSheet['invoiceStatuses']>>({});
  const [invoiceIssueDate, setInvoiceIssueDate] = useState('');
  const [invoiceIssueDay, setInvoiceIssueDay] = useState(1);
  const [invoiceIssueMonthOffset, setInvoiceIssueMonthOffset] = useState<-1 | 0>(0);
  const [firstReviewerName, setFirstReviewerName] = useState('未設定');
  const [approvalRequest, setApprovalRequest] = useState<{ change_request_id: string; status: string; source_payload: { invoice_keys?: string[] } } | null>(null);
  const [invoiceSettingsReady, setInvoiceSettingsReady] = useState(false);
  const [invoiceSettingsError, setInvoiceSettingsError] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [approvalError, setApprovalError] = useState('');
  const [plannedIssueDate, setPlannedIssueDate] = useState('');
  const [spotInvoices, setSpotInvoices] = useState<SpotInvoice[]>([]);
  // 合計行の高さは内容で変わるため、見出し行の吸着位置を実測値に合わせて2行をまとめて固定します。
  const totalRowRef = useRef<HTMLTableRowElement>(null);
  const [totalRowHeight, setTotalRowHeight] = useState(42);
  const calendarYear = period.fiscalYear + (period.month <= 3 ? 1 : 0);
  useEffect(() => {
    if (!supabase || !propertyId) return;
    let cancelled = false;
    const client = supabase;
    const refreshApproval = () => { void client.from('change_request').select('change_request_id,status,source_payload')
      .eq('request_type', 'invoice_approval')
      .eq('source_record_key', `${propertyId}:${calendarYear}-${String(period.month).padStart(2, '0')}-01`)
      .order('created_at', { ascending: false }).limit(1).maybeSingle()
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) setError(`承認状況を読み込めませんでした: ${error.message}`);
        else setApprovalRequest((previous) => {
          if (previous && (previous.status === 'open' || previous.status === 'in_review') && data && (data.status === 'applied' || data.status === 'excluded')) window.setTimeout(() => window.location.reload(), 0);
          return data as typeof approvalRequest;
        });
      }); };
    refreshApproval();
    const timer = window.setInterval(refreshApproval, 10000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [propertyId, calendarYear, period.month]);
  const approvalPending = approvalRequest?.status === 'open' || approvalRequest?.status === 'in_review';
  useEffect(() => {
    if (!supabase || !propertyId) return;
    let cancelled = false;
    setInvoiceSettingsReady(false); setInvoiceSettingsError('');
    void (async () => {
      const { data, error: settingsError } = await supabase.from('asset_tenant_billing_settings').select('invoice_issue_day,invoice_issue_month_offset,first_reviewer_user_id').eq('asset_id', propertyId).maybeSingle();
      if (cancelled) return;
      if (settingsError) { setInvoiceSettingsError(`ビルの請求設定を読み込めませんでした: ${settingsError.message}`); return; }
      setInvoiceIssueDay(data?.invoice_issue_day ?? 1);
      setInvoiceIssueMonthOffset(data?.invoice_issue_month_offset === -1 ? -1 : 0);
      setInvoiceSettingsReady(true);
      if (!data?.first_reviewer_user_id) { setFirstReviewerName('未設定'); return; }
      const { data: reviewer } = await supabase.from('user_profiles').select('email,employee:employee_master(employee_name)').eq('user_id', data.first_reviewer_user_id).maybeSingle();
      if (!cancelled) { const employee = reviewer?.employee as { employee_name: string } | { employee_name: string }[] | null; setFirstReviewerName((Array.isArray(employee) ? employee[0]?.employee_name : employee?.employee_name) || reviewer?.email || '未設定'); }
    })();
    return () => { cancelled = true; };
  }, [propertyId]);

  // 明細を変えたら、請求書ごとの金額（税抜・消費税・税込）と税率を出し直します。
  // 保存中に直した内容を保存済み扱いにしないよう、編集のたびに版を進めます。
  const revision = useRef(0);
  const setRows = (update: (current: InvoiceRow[]) => InvoiceRow[]) => { setRowsState((current) => recalcInvoices(update(current))); revision.current += 1; setDirty(true); };
  const applySheet = (sheet: InvoiceSheet) => {
    setRowsState(recalcInvoices(sheet.rows)); setDuePatternByInvoice(sheet.duePatternByInvoice); setDueDateByPattern(sheet.dueDateByPattern);
    setCancelledRecurringIds(sheet.cancelledRecurringIds ?? []);
    setInvoiceStatuses(sheet.invoiceStatuses ?? {});
    setInvoiceIssueDate(sheet.invoiceIssueDate ?? '');
    setSpotInvoices(sheet.spotInvoices ?? []);
    setPeriodPatternByRow(sheet.periodPatternByRow); setPeriodRangeByPattern(sheet.periodRangeByPattern);
    setInvoiceNote(sheet.invoiceNote); setShowInvoiceNote(sheet.showInvoiceNote || sheet.rows.some((row) => Boolean(row.values[invoiceNoteColumn]?.trim())));
    setLineItem1Filter(null); setLineItem2Filter(null);
  };
  const currentSheet = (): InvoiceSheet => ({ rows, spotInvoices, invoiceStatuses, invoiceIssueDate, cancelledRecurringIds, duePatternByInvoice, dueDateByPattern, periodPatternByRow, periodRangeByPattern, invoiceNote, showInvoiceNote });
  const latestSheetRef = useRef<InvoiceSheet>(currentSheet());
  const dirtyRef = useRef(dirty);
  latestSheetRef.current = currentSheet(); dirtyRef.current = dirty;
  const retainManualRows = (sheet: InvoiceSheet, previous: InvoiceSheet | null): InvoiceSheet => {
    if (!previous) return sheet;
    const existing = new Set(sheet.rows.map((row) => row.id));
    const rows = [...sheet.rows];
    const transferredByInvoice = new Map<string, InvoiceRow[]>();
    for (const row of previous.rows.filter((item) => item.sourceSpotId)) transferredByInvoice.set(row.invoiceKey, [...(transferredByInvoice.get(row.invoiceKey) ?? []), row]);
    for (const [invoiceKey, transferred] of transferredByInvoice) {
      if (rows.some((row) => row.invoiceKey === invoiceKey)) continue;
      rows.push(...transferred.filter((row) => !existing.has(row.id)));
      transferred.forEach((row) => existing.add(row.id));
    }
    for (const row of previous.rows.filter((item) => item.id.includes(':manual:') || item.sourceSpotId)) {
      if (existing.has(row.id) || !rows.some((item) => item.invoiceKey === row.invoiceKey)) continue;
      const previousIndex = previous.rows.findIndex((item) => item.id === row.id);
      const following = previous.rows.slice(previousIndex + 1).find((item) => item.invoiceKey === row.invoiceKey && rows.some((current) => current.id === item.id));
      const preceding = [...previous.rows.slice(0, previousIndex)].reverse().find((item) => item.invoiceKey === row.invoiceKey && rows.some((current) => current.id === item.id));
      const index = following ? rows.findIndex((item) => item.id === following.id) : preceding ? rows.findIndex((item) => item.id === preceding.id) + 1 : rows.reduce((found, item, position) => item.invoiceKey === row.invoiceKey ? position + 1 : found, 0);
      rows.splice(index, 0, row);
    }
    return { ...sheet, rows: recalcInvoices(rows), cancelledRecurringIds: previous.cancelledRecurringIds ?? [], invoiceStatuses: previous.invoiceStatuses ?? {}, invoiceIssueDate: previous.invoiceIssueDate, spotInvoices: previous.spotInvoices ?? [] };
  };
  // 未確定分は毎回最新の契約・検針データから作り、確定済み分と手入力部分を保持します。
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (!supabase || !propertyId) { setRowsState([]); setLoading(false); return; }
      setLoading(true); setError(''); setNotice('');
      try {
        // 最新データから作れなくても（レントロールの読み込み失敗など）、保存した内容は開けるようにします。
        const previousDate = new Date(calendarYear, period.month - 2, 1);
        const [builtResult, savedResult, orderResult, previousResult, lineItemsResult, recurringResult, chargeTypesResult, billingCodesResult, codeOrderResult] = await Promise.allSettled([
          buildInvoiceSheet(supabase, propertyId, propertyName, calendarYear, period.month),
          loadSavedInvoiceSheet(supabase, propertyId, calendarYear, period.month),
          loadSavedTenantOrder(supabase, propertyId),
          loadSavedInvoiceSheet(supabase, propertyId, previousDate.getFullYear(), previousDate.getMonth() + 1),
          supabase.from('asset_billing_line_item').select('line_item_name, display_name, billing_charge_type_id').eq('asset_id', propertyId).eq('is_active', true).order('sort_order'),
          supabase.from('tenant_invoice_sheet').select('sheet,billing_month').eq('asset_id', propertyId).lt('billing_month', `${calendarYear}-${String(period.month).padStart(2, '0')}-01`).order('billing_month', { ascending: false }),
          supabase.from('billing_charge_type').select('billing_charge_type_id, charge_type_name').eq('is_active', true),
          supabase.from('billing_code').select('billing_code_id,issue_code').eq('property_id', propertyId).eq('is_active', true),
          loadSavedBillingCodeOrder(supabase, propertyId),
        ]);
        if (cancelled) return;
        if (savedResult.status === 'rejected') throw savedResult.reason;
        const saved = savedResult.value;
        const built = builtResult.status === 'fulfilled' ? builtResult.value : null;
        if (!built && !saved) throw builtResult.status === 'rejected' ? builtResult.reason : new Error('請求データを読み込めませんでした');
        if (!built && builtResult.status === 'rejected') setError(`最新データから作れなかったため、保存した内容を表示しています: ${builtResult.reason instanceof Error ? builtResult.reason.message : ''}`);
        setDuePatterns(built?.duePatterns ?? []); setMeterNotice(built?.meterNotice ?? ''); setTermsNotice(built?.termsNotice ?? '');
        setAvailableLineItems(lineItemsResult.status === 'fulfilled' ? [...new Set((lineItemsResult.value.data ?? []).map((item) => item.display_name || item.line_item_name).filter(Boolean))] : []);
        const chargeNames = new Map(chargeTypesResult.status === 'fulfilled' ? (chargeTypesResult.value.data ?? []).map((item) => [item.billing_charge_type_id, item.charge_type_name] as const) : []);
        const chargeTypeByItem = Object.fromEntries(lineItemsResult.status === 'fulfilled' ? (lineItemsResult.value.data ?? []).map((item) => [item.display_name || item.line_item_name, chargeNames.get(item.billing_charge_type_id) ?? item.display_name ?? item.line_item_name]) : []);
        setLineItemChargeTypes(chargeTypeByItem);

        const statuses = saved?.sheet.invoiceStatuses ?? {};
        const hasIssuedInvoices = Object.keys(statuses).length > 0;
        const savedByInvoice = new Map<string, InvoiceRow>();
        for (const row of saved?.sheet.rows ?? []) if (!savedByInvoice.has(row.invoiceKey)) savedByInvoice.set(row.invoiceKey, row);
        const refreshedInvoiceHeaders = new Set<string>();
        const refreshedRows = built && saved ? [
          ...built.sheet.rows.filter((row) => !statuses[row.invoiceKey]).map((row) => {
            const previous = savedByInvoice.get(row.invoiceKey);
            if (!previous || refreshedInvoiceHeaders.has(row.invoiceKey)) return row;
            refreshedInvoiceHeaders.add(row.invoiceKey);
            const values = [...row.values];
            for (const column of [3, 4, invoiceNoteColumn]) values[column] = previous.values[column] ?? values[column];
            return { ...row, values };
          }),
          ...saved.sheet.rows.filter((row) => Boolean(statuses[row.invoiceKey])),
        ] : saved?.sheet.rows ?? built!.sheet.rows;
        const selectedSourceSheet = built && saved ? retainManualRows({ ...built.sheet, rows: refreshedRows, dueDateByPattern: saved.sheet.dueDateByPattern, periodPatternByRow: { ...saved.sheet.periodPatternByRow, ...built.sheet.periodPatternByRow }, periodRangeByPattern: { ...saved.sheet.periodRangeByPattern, ...built.sheet.periodRangeByPattern }, invoiceNote: saved.sheet.invoiceNote, showInvoiceNote: saved.sheet.showInvoiceNote }, saved.sheet) : saved?.sheet ?? built!.sheet;
        const previousSheet = previousResult.status === 'fulfilled' ? previousResult.value?.sheet ?? null : null;
        const earlierSheets = recurringResult.status === 'fulfilled' ? (recurringResult.value.data ?? []).map((record) => record.sheet as InvoiceSheet) : [];
        // 最新構成へ並べ直す場合も、当月に入力済みの明細備考は対応する項目へ残します。
        const currentNotesAppliedSheet = saved && built ? inheritInvoiceLineNotes(selectedSourceSheet, saved.sheet, true) : selectedSourceSheet;
        const sourceSheet = saved ? currentNotesAppliedSheet : inheritInvoiceLineNotes(currentNotesAppliedSheet, previousSheet ?? earlierSheets[0] ?? null);
        const alignedSheet = sourceSheet;
        const recurringSheet = mergeRecurringInvoiceRows(alignedSheet, earlierSheets, `${calendarYear}-${String(period.month).padStart(2, '0')}-01`);
        const lineOrderSource = saved?.sheet ?? previousSheet ?? earlierSheets[0] ?? null;
        const orderedSheet = lineOrderSource && !hasIssuedInvoices
          ? { ...recurringSheet, rows: inheritInvoiceLineOrder(recurringSheet.rows, lineOrderSource.rows) }
          : recurringSheet;
        const inheritedPreviousNotes = sourceSheet.rows.some((row, index) => row.values[20] !== selectedSourceSheet.rows[index]?.values[20]);
        const tenantIds = orderResult.status === 'fulfilled' ? orderResult.value.sort((left, right) => left.sort_order - right.sort_order).map((item) => item.tenant_id) : [];
        if (codeOrderResult.status === 'rejected') throw codeOrderResult.reason;
        const codeIds = new Map(billingCodesResult.status === 'fulfilled' ? (billingCodesResult.value.data ?? []).map((code) => [code.billing_code_id, code.issue_code] as const) : []);
        setBillingCodeIds(Object.fromEntries([...codeIds].map(([id, code]) => [code, id])));
        const codeRank = new Map(codeOrderResult.value.map((item) => [codeIds.get(item.billing_code_id) ?? '', item.sort_order]));
        const currentNames = await applyCurrentBillingDisplayNames(supabase, propertyId, orderedSheet.rows);
        const displayRows = currentNames.map((row, index) => orderedSheet.invoiceStatuses?.[row.invoiceKey] ? orderedSheet.rows[index] : row);
        const recognitionRows = displayRows.filter((row) => row.annualBilling?.role === 'recognition');
        if (recognitionRows.length && recurringResult.status === 'fulfilled') {
          const priorRecords = (recurringResult.value.data ?? []) as Array<{ billing_month: string; sheet: InvoiceSheet }>;
          const obligations: PaymentObligation[] = [];
          const annualKeys = new Map<string, string>();
          for (const record of [...priorRecords].sort((left, right) => left.billing_month.localeCompare(right.billing_month))) {
            const issuedRows = record.sheet.rows.filter((row) => record.sheet.invoiceStatuses?.[row.invoiceKey]?.state === 'issued');
            for (const item of statementRows(issuedRows)) obligations.push({ invoiceKey: `${record.billing_month}:${item.key}`, tenantCode: item.code, billingMonth: record.billing_month, amount: item.total });
            const codes = new Map(issuedRows.filter((row) => row.values[1]).map((row) => [row.invoiceKey, row.values[1]]));
            for (const row of issuedRows) if (row.annualBilling?.role === 'current_month') annualKeys.set(`${row.tenantId}:${codes.get(row.invoiceKey) ?? ''}`, `${record.billing_month}:${row.invoiceKey}`);
          }
          const payments: PaymentReceipt[] = [];
          for (let offset = 0; ; offset += 1000) {
            const page = await supabase.from('tenant_payment_journal_entry').select('id,tenant_code,payment_date,amount').eq('asset_id', propertyId).lte('journal_month', `${calendarYear}-${String(period.month).padStart(2, '0')}-01`).order('payment_date').range(offset, offset + 999);
            if (page.error) throw page.error;
            payments.push(...(page.data ?? []).map((entry) => ({ id: entry.id, tenantCode: entry.tenant_code, paymentDate: entry.payment_date, amount: Number(entry.amount) })));
            if ((page.data ?? []).length < 1000) break;
          }
          const carries = await supabase.from('tenant_payment_carry_application').select('tenant_code,billing_month,amount').eq('asset_id', propertyId).lte('billing_month', `${calendarYear}-${String(period.month).padStart(2, '0')}-01`);
          if (carries.error) throw carries.error;
          const approvals: CarryApproval[] = (carries.data ?? []).map((entry) => ({ tenantCode: entry.tenant_code, billingMonth: entry.billing_month, amount: Number(entry.amount) }));
          const balanceByKey = new Map(reconcilePayments(obligations, payments, approvals).balances.map((balance) => [balance.invoiceKey, balance]));
          const invoiceCodes = new Map(displayRows.filter((row) => row.values[1]).map((row) => [row.invoiceKey, row.values[1]]));
          for (const row of recognitionRows) {
            if (orderedSheet.invoiceStatuses?.[row.invoiceKey]?.state === 'issued') continue;
            const prior = balanceByKey.get(annualKeys.get(`${row.tenantId}:${invoiceCodes.get(row.invoiceKey) ?? ''}`) ?? '');
            const paid = prior && prior.received > 0 && prior.unpaid === 0;
            row.values = row.values.map((value, index) => index === 20 ? value.replace(/\u5206(?:\u8acb\u6c42\u6e08|\u5165\u91d1\u6e08)$/, paid ? '\u5206\u5165\u91d1\u6e08' : '\u5206\u8acb\u6c42\u6e08') : value);
          }
        }
        if (cancelled) return;
        const finalSheet = { ...orderedSheet, rows: (hasIssuedInvoices ? sortInvoiceCardsByTenants(displayRows, tenantIds, codeRank) : orderInvoiceCardsByTenants(displayRows, tenantIds, codeRank)).map((row) => {
          if (!row.id.includes(':manual:') || row.sourceSpotId) return row;
          const chargeType = chargeTypeByItem[row.values[11]] ?? row.chargeType;
          const legacyOption = manualPeriodOptions.find((option) => option.label && option.label === row.values[10]);
          if (!legacyOption) return chargeType === row.chargeType ? row : { ...row, chargeType };
          const offset = legacyOption.offset;
          return { ...row, chargeType, manualPeriodOffset: offset, values: row.values.map((value, index) => index === 10 ? manualPeriodText(calendarYear, period.month, offset) : value) };
        }) };
        applySheet(finalSheet);
        if (saved && JSON.stringify(finalSheet.rows) !== JSON.stringify(saved.sheet.rows)) {
          revision.current += 1; setDirty(true); setNotice('未確定の請求書へ最新の契約・検針データを反映しました。自動保存します。');
        } else if (!saved && inheritedPreviousNotes) {
          revision.current += 1; setDirty(true); setNotice('前月の同じ明細から備考を引き継ぎました。');
        } else setDirty(false);
      } catch (loadError) {
        if (cancelled) return;
        setError(loadError instanceof Error ? loadError.message : '請求データを読み込めませんでした'); setRowsState([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load(); return () => { cancelled = true; };
  // applySheet は state の setter だけを使うため、依存に含めません。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [propertyId, propertyName, period.fiscalYear, period.month, calendarYear]);

  const save = async (automatic = false) => {
    if (!supabase || !propertyId) return;
    // 数値として読めない金額があると請求額が狂うため、保存させません。
    const invalid = invalidAmountRows(rows);
    if (invalid.length) { setError(`金額が数値として読めない明細があります（請求書番号 ${[...new Set(invalid.map((row) => rows.find((item) => item.invoiceKey === row.invoiceKey)?.values[0] ?? ''))].join('・')}）。直してから保存してください。`); return; }
    setSaving(true); setError('');
    const savingRevision = revision.current;
    try {
      await saveInvoiceSheet(supabase, propertyId, calendarYear, period.month, currentSheet());
      setDirty(revision.current !== savingRevision);
      setNotice(revision.current !== savingRevision || automatic ? '' : '保存しました。入金明細・請求明細にこの内容を表示します。');
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : '保存できませんでした');
    } finally {
      setSaving(false);
    }
  };
  // 入力が一段落してから自動保存します。連続入力中の通信をまとめつつ、保存完了後は他の明細画面へ反映されます。
  useEffect(() => {
    if (!dirty || saving || loading || !propertyId) return;
    const timer = window.setTimeout(() => { void save(true); }, 500);
    return () => window.clearTimeout(timer);
  // save はこの描画時点の各 state を保存するため、保存対象の state を明示的に監視します。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dirty, saving, loading, propertyId, rows, invoiceStatuses, spotInvoices, cancelledRecurringIds, duePatternByInvoice, dueDateByPattern, periodPatternByRow, periodRangeByPattern, invoiceNote, showInvoiceNote]);

  // 自動保存の待機中に別タブへ移動しても、最後の変更を取りこぼさないように退場時にも保存します。
  useEffect(() => () => {
    if (supabase && propertyId && dirtyRef.current) void saveInvoiceSheet(supabase, propertyId, calendarYear, period.month, latestSheetRef.current);
  }, [propertyId, calendarYear, period.month]);

  const submitApproval = async () => {
    if (!supabase || saving || approvalPending) return;
    if (dirty) { setApprovalError('変更内容の自動保存が完了してから申請してください。'); return; }
    const sheet = currentSheet();
    const keys = exportableInvoiceKeys(sheet);
    if (!keys.length) { setApprovalError('承認申請できる請求書がありません。'); return; }
    setApprovalError('');
    try {
      const issueDate = checkedInvoiceIssueDate(plannedIssueDate, calendarYear, period.month);
      setSaving(true);
      const { data, error: submitError } = await supabase.rpc('submit_tenant_invoice_approval', {
        p_asset_id: propertyId,
        p_billing_month: `${calendarYear}-${String(period.month).padStart(2, '0')}-01`,
        p_issue_date: issueDate.replace(/\//g, '-'),
        p_invoice_keys: keys,
      });
      if (submitError) throw submitError;
      setApprovalRequest({ change_request_id: String(data), status: 'open', source_payload: { invoice_keys: keys } });
      setConfirmOpen(false);
      setNotice(`${keys.length}件の請求書を承認申請しました。ビル担当承認者の対応依頼に表示されます。`);
    } catch (reason) {
      setApprovalError(reason instanceof Error ? reason.message : '承認申請できませんでした。');
    } finally { setSaving(false); }
  };
  const downloadInvoiceCsv = () => {
    const keys = [...new Set(rows.filter((row) => !row.billedByAssetId).map((row) => row.invoiceKey))];
    if (!keys.length) return;
    try {
      const csv = buildBtobInvoiceCsv(rowsForInvoiceKeys(rows, keys));
      const encoded = Encoding.convert(Encoding.stringToCode(csv), { to: 'SJIS', from: 'UNICODE', type: 'array', fallback: 'error' });
      const url = URL.createObjectURL(new Blob([new Uint8Array(encoded)], { type: 'text/csv;charset=shift_jis' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `★請求書_${propertyShortName.replace(/[\\/:*?"<>|]/g, '_')}_${calendarYear}${String(period.month).padStart(2, '0')}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice(`${keys.length}件の請求書をCSVに出力しました。`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'CSVを出力できませんでした。');
    }
  };
  const cancelConfirmation = async () => {
    if (!supabase || saving || dirty || !propertyId) return;
    setSaving(true); setError(''); setNotice('');
    try {
      const billingMonth = `${calendarYear}-${String(period.month).padStart(2, '0')}-01`;
      const relatedAssets = [...new Set([propertyId, ...currentSheet().rows.map((row) => row.sourceAssetId).filter((id): id is string => Boolean(id))])];
      const { data, error: postingError } = await supabase.from('revenue_posting_source').select('id').in('asset_id', relatedAssets).eq('billing_month', billingMonth).is('released_at', null).limit(1);
      if (postingError) throw postingError;
      if (data?.length) throw new Error('請求明細が確定済みです。先に請求明細画面で確定取消してください。');
      if (!window.confirm('請求書作成の確定を取り消しますか？ 保存済みの請求書を再編集できます。既に出力したCSVは会計側で取消・差替えし、再確定後のCSVを連携してください。')) return;
      const sheet = currentSheet();
      const issuedKeys = Object.keys(sheet.invoiceStatuses ?? {}).filter((key) => sheet.invoiceStatuses?.[key]?.state === 'issued');
      const next: InvoiceSheet = { ...sheet, invoiceStatuses: {} };
      await saveInvoiceSheet(supabase, propertyId, calendarYear, period.month, next);
      applySheet(next); setDirty(false);
      await clearDepositInvoicesIssued(supabase, sheet.rows.filter((row) => issuedKeys.includes(row.invoiceKey) && row.depositId).map((row) => row.id));
      await clearGuaranteeInvoicesIssued(supabase, sheet.rows.filter((row) => issuedKeys.includes(row.invoiceKey) && row.guaranteeFeeId).map((row) => row.id));
      setNotice('確定を取り消しました。編集後に再確定し、新しいCSVを会計へ連携してください。');
    } catch (reason) { setError(reason instanceof Error ? reason.message : '確定を取り消せませんでした。'); }
    finally { setSaving(false); }
  };
  const beginReissue = async (invoiceKey: string) => {
    if (!supabase || saving || dirty) return;
    const next = beginInvoiceReissue(currentSheet(), invoiceKey);
    if (next.invoiceStatuses?.[invoiceKey]?.state !== 'reissuing') return;
    setSaving(true); setError('');
    try {
      await assertRevenuePostingReleased(supabase, propertyId, 'monthly', invoiceKey);
      const relatedAssets = [...new Set(next.rows.filter((row) => row.invoiceKey === invoiceKey && row.sourceAssetId && row.sourceAssetId !== propertyId).map((row) => row.sourceAssetId!))];
      if (relatedAssets.length) {
        const billingMonth = `${calendarYear}-${String(period.month).padStart(2, '0')}-01`;
        const { data: relatedPostings, error: relatedPostingError } = await supabase.from('revenue_posting_source').select('id').in('asset_id', relatedAssets).eq('billing_month', billingMonth).is('released_at', null).limit(1);
        if (relatedPostingError) throw relatedPostingError;
        if (relatedPostings?.length) throw new Error('関連する他ビルの請求明細が確定済みです。先に確定取消してください。');
      }
      await saveInvoiceSheet(supabase, propertyId, calendarYear, period.month, next);
      applySheet(next); setDirty(false);
      setNotice('再発行の編集を開始しました。件名に【再発行】を付けました。編集後、CSVを出力してください。');
    } catch (reason) { setError(reason instanceof Error ? reason.message : '再発行を開始できませんでした。'); }
    finally { setSaving(false); }
  };

  useEffect(() => { localStorage.setItem(columnWidthStorageKey, JSON.stringify(columnWidths)); }, [columnWidths]);
  useEffect(() => { localStorage.setItem(amountColumnVisibilityKey, String(amountColumnVisibility)); }, [amountColumnVisibility]);

  useEffect(() => {
    const row = totalRowRef.current;
    if (!row) return;
    const measure = () => setTotalRowHeight(row.getBoundingClientRect().height);
    const observer = new ResizeObserver(measure); observer.observe(row); measure();
    return () => observer.disconnect();
  }, []);

  const lineItem1Options = useMemo(() => [...new Set(rows.map((row) => row.values[10]).filter(Boolean))].sort(), [rows]);
  const lineItem2Options = useMemo(() => [...new Set(rows.map((row) => row.values[11]).filter(Boolean))].sort(), [rows]);
  const filteredRows = useMemo(() => rows.filter((row) => !row.billedByAssetId && (lineItem1Filter === null || lineItem1Filter.has(row.values[10])) && (lineItem2Filter === null || lineItem2Filter.has(row.values[11]))), [lineItem1Filter, lineItem2Filter, rows]);
  const rankedUnitPrices = useMemo(() => [...new Set(filteredRows.map((row) => {
    const value = row.values[14]?.trim();
    return value === '' || !Number.isFinite(Number(value.replace(/,/g, ''))) ? null : Number(value.replace(/,/g, ''));
  }).filter((price): price is number => price !== null))].sort((left, right) => right - left), [filteredRows]);
  const unitPriceClass = (value: string) => {
    if (lineItem2Filter === null || lineItem2Filter.size !== 1) return '';
    const normalized = value.trim().replace(/,/g, '');
    if (normalized === '' || !Number.isFinite(Number(normalized))) return '';
    const rank = rankedUnitPrices.indexOf(Number(normalized));
    return rank >= 0 && rank < 3 ? `invoice-unit-price-rank-${rank + 1}` : '';
  };
  const invoiceSummaryByKey = useMemo(() => { const result = new Map<string, InvoiceRow>(); for (const row of rows) if (!result.has(row.invoiceKey)) result.set(row.invoiceKey, row); return result; }, [rows]);
  const firstVisibleRowIds = useMemo(() => { const result = new Set<string>(); const seen = new Set<string>(); for (const row of filteredRows) if (!seen.has(row.invoiceKey)) { seen.add(row.invoiceKey); result.add(row.id); } return result; }, [filteredRows]);
  const visibleInvoiceKeys = useMemo(() => [...new Set(filteredRows.map((row) => row.invoiceKey))], [filteredRows]);
  const visibleRowCountByInvoice = useMemo(() => { const result = new Map<string, number>(); for (const row of filteredRows) result.set(row.invoiceKey, (result.get(row.invoiceKey) ?? 0) + 1); return result; }, [filteredRows]);
  const totals = useMemo(() => ({
    5: visibleInvoiceKeys.reduce((sum, key) => sum + numberValue(invoiceSummaryByKey.get(key)?.values[5] ?? ''), 0),
    6: visibleInvoiceKeys.reduce((sum, key) => sum + numberValue(invoiceSummaryByKey.get(key)?.values[6] ?? ''), 0),
    7: visibleInvoiceKeys.reduce((sum, key) => sum + numberValue(invoiceSummaryByKey.get(key)?.values[7] ?? ''), 0),
    12: filteredRows.reduce((sum, row) => sum + numberValue(row.values[12]), 0),
    15: filteredRows.reduce((sum, row) => sum + numberValue(row.values[15]), 0),
  }), [filteredRows, invoiceSummaryByKey, visibleInvoiceKeys]);
  const updateCell = (rowId: string, column: number, value: string) => setRows((current) => current.map((row) => row.id === rowId ? { ...row, values: row.values.map((cell, index) => index === column ? value : cell) } : row));
  const updateInvoiceCell = (invoiceKey: string, column: number, value: string) => setRows((current) => { let updated = false; return current.map((row) => { if (updated || row.invoiceKey !== invoiceKey) return row; updated = true; return { ...row, values: row.values.map((cell, index) => index === column ? value : cell) }; }); });
  const persistSubject = async () => {
    const pending = pendingSubject.current;
    pendingSubject.current = null;
    if (!pending || !supabase) return;
    const { error: saveError } = await supabase.from('billing_code').update({ invoice_subject: pending.value.trim() }).eq('property_id', propertyId).eq('issue_code', pending.code);
    if (saveError) setError(`件名をテナントコードへ保存できませんでした: ${saveError.message}`);
  };
  const updateSubject = (invoiceKey: string, value: string) => {
    if (invoiceStatuses[invoiceKey]?.state === 'issued') return;
    if (invoiceStatuses[invoiceKey]?.state === 'reissuing') {
      const prefixedValue = value.startsWith(reissuePrefix) ? value : `${reissuePrefix}${value}`;
      setRows((current) => current.map((row) => row.invoiceKey === invoiceKey && row.id === invoiceSummaryByKey.get(invoiceKey)?.id ? { ...row, values: row.values.map((cell, index) => index === 3 ? prefixedValue : cell) } : row));
      return;
    }
    const code = invoiceSummaryByKey.get(invoiceKey)?.values[1];
    if (!code || code === '未採番') { setError('件名を保存するには請求先コードを設定してください。'); return; }
    if (pendingSubject.current && pendingSubject.current.code !== code) void persistSubject();
    setRows((current) => { const written = new Set<string>(); return current.map((row) => {
      if (row.values[1] !== code || written.has(row.invoiceKey)) return row;
      written.add(row.invoiceKey);
      const values = [...row.values]; values[3] = value;
      return { ...row, values };
    }); });
    pendingSubject.current = { code, value };
    if (subjectSaveTimer.current !== null) window.clearTimeout(subjectSaveTimer.current);
    subjectSaveTimer.current = window.setTimeout(() => { subjectSaveTimer.current = null; void persistSubject(); }, 400);
  };
  useEffect(() => {
    if (!editingSubjectInvoiceKey) return;
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!subjectEditorRef.current?.contains(event.target as Node)) { setEditingSubjectInvoiceKey(null); if (subjectSaveTimer.current !== null) window.clearTimeout(subjectSaveTimer.current); subjectSaveTimer.current = null; void persistSubject(); }
    };
    document.addEventListener('pointerdown', closeOnOutsideClick);
    return () => document.removeEventListener('pointerdown', closeOnOutsideClick);
  }, [editingSubjectInvoiceKey]);
  useEffect(() => () => {
    if (subjectSaveTimer.current !== null) window.clearTimeout(subjectSaveTimer.current);
    void persistSubject();
  // 終了時に入力途中の件名を保存します。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [propertyId]);
  const addManualRow = () => {
    const source = invoiceSummaryByKey.get(newRowInvoiceKey);
    if (!source) { setError('追加先の請求書を選択してください。'); return; }
    if (invoiceStatuses[newRowInvoiceKey]?.state === 'issued') { setError('請求済みの請求書には行を追加できません。再発行を開始してください。'); return; }
    if (newRowValues[11] !== 'その他' && !availableLineItems.includes(newRowValues[11])) { setError('明細項目２を選択してください。'); return; }
    if (newRowValues[15]?.trim() && !Number.isFinite(Number(newRowValues[15].replace(/,/g, '')))) { setError('金額は数値で入力してください。'); return; }
    const values = Array.from({ length: csvHeaders.length }, () => '');
    for (const [column, value] of Object.entries(newRowValues)) values[Number(column)] = value;
    const manualPeriodOffset = newRowValues[10] === '' ? null : Number(newRowValues[10]);
    values[10] = manualPeriodText(calendarYear, period.month, manualPeriodOffset);
    const manualId = crypto.randomUUID();
    const row: InvoiceRow = { ...source, id: `${newRowInvoiceKey}:manual:${manualId}`, values, chargeType: lineItemChargeTypes[newRowValues[11]] ?? newRowValues[11], manualPeriodOffset, floor: source.floor, recurring: repeatNewRow ? { id: manualId, startMonth: `${calendarYear}-${String(period.month).padStart(2, '0')}-01` } : undefined };
    setRows((current) => {
      const next = [...current];
      const index = next.reduce((found, item, position) => item.invoiceKey === newRowInvoiceKey ? position : found, -1);
      next.splice(index + 1, 0, row);
      return next;
    });
    setAddingRow(false); setError(''); setNotice(repeatNewRow ? '継続明細を追加しました。翌月以降にも表示します。' : '明細行を追加しました。自動保存します。');
  };
  const deleteManualRow = (rowId: string) => {
    if (invoiceStatuses[rows.find((row) => row.id === rowId)?.invoiceKey ?? '']?.state === 'issued') return;
    const next = removeManualInvoiceRow(currentSheet(), rowId);
    setRows(() => next.rows);
    setCancelledRecurringIds(next.cancelledRecurringIds ?? []);
    setNotice('追加した明細を削除しました。自動保存します。');
  };
  const openLineNote = (row: InvoiceRow) => {
    setEditingNoteRowId(row.id);
    setNoteDraft(row.values[20] ?? '');
    setRepeatNoteDraft(row.lineNoteRepeat ?? Boolean(row.values[20]?.trim()));
  };
  const saveLineNote = () => {
    if (!editingNoteRowId) return;
    const value = noteDraft.trim();
    setRows((current) => current.map((row) => row.id === editingNoteRowId
      ? { ...row, values: row.values.map((cell, index) => index === 20 ? value : cell), lineNoteRepeat: value ? repeatNoteDraft : false }
      : row));
    setEditingNoteRowId(null);
    setNotice(repeatNoteDraft && value ? '備考を変更しました。翌月以降にも引き継ぎます。' : '備考を変更しました。この月の内容として自動保存します。');
  };
  const endLineDrag = () => { setDragLineId(null); setDropLine(null); };
  const dragLineOver = (event: DragEvent<HTMLTableSectionElement>, target: InvoiceRow) => {
    if (!dragLineId) return;
    const source = rows.find((row) => row.id === dragLineId);
    if (!source || source.invoiceKey !== target.invoiceKey || source.id === target.id) return;
    event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'move';
    const box = (event.target as HTMLElement).closest('tr[data-line-id]')?.getBoundingClientRect();
    if (!box) return;
    setDropLine({ id: target.id, after: event.clientY >= box.top + box.height / 2 });
  };
  const dropLineOn = (event: DragEvent<HTMLTableSectionElement>, target: InvoiceRow) => {
    if (!dragLineId) return;
    event.preventDefault(); event.stopPropagation();
    const source = rows.find((row) => row.id === dragLineId);
    const box = (event.target as HTMLElement).closest('tr[data-line-id]')?.getBoundingClientRect();
    if (source?.invoiceKey === target.invoiceKey && source.id !== target.id && box) {
      const after = event.clientY >= box.top + box.height / 2;
      setRows((current) => moveInvoiceLineBefore(current, dragLineId, target.id, after));
      setNotice('明細の並び順を変更しました。自動保存します。');
    }
    endLineDrag();
  };
  const setInvoiceValue = (matches: (invoiceKey: string) => boolean, column: number, value: string) => setRows((current) => { const written = new Set<string>(); return current.map((row) => { if (written.has(row.invoiceKey) || !matches(row.invoiceKey)) return row; written.add(row.invoiceKey); return { ...row, values: row.values.map((cell, index) => index === column ? value : cell) }; }); });
  // 上部の入金期限を書き換えると、そのパターンを使う請求書すべてに反映します。
  const changeDueDate = (patternId: string, value: string) => { setDueDateByPattern((current) => ({ ...current, [patternId]: value })); setInvoiceValue((invoiceKey) => invoiceStatuses[invoiceKey]?.state !== 'issued' && (duePatternByInvoice[invoiceKey] ?? '') === patternId, 4, value); };
  // 明細行の請求期間パターンを切り替えると、上部で確認・編集している期間をそのまま取り込みます。
  const updatePeriodText = (rowId: string, value: string) => {
    setPeriodPatternByRow((current) => { const next = { ...current }; delete next[rowId]; return next; });
    setRows((current) => current.map((row) => row.id === rowId
      ? row.id.includes(':manual:') && !row.sourceSpotId
        ? { ...row, manualPeriodOffset: manualPeriodOptions.find((option) => manualPeriodText(calendarYear, period.month, option.offset) === value)?.offset, values: row.values.map((cell, index) => index === 10 ? value : cell) }
        : { ...row, values: row.values.map((cell, index) => index === 10 ? value : cell) }
      : row));
  };
  const openInvoiceNoteModal = () => {
    setSelectedNoteInvoices(new Set());
    setInvoiceNoteDraft('');
    setInvoiceNoteModalOpen(true);
  };
  const saveSelectedInvoiceNotes = () => {
    if (!selectedNoteInvoices.size) { setError('備考を設定する請求書を選択してください。'); return; }
    const note = invoiceNoteDraft.trim();
    const written = new Set<string>();
    const nextRows = rows.map((row) => {
      if (!selectedNoteInvoices.has(row.invoiceKey) || written.has(row.invoiceKey)) return row;
      written.add(row.invoiceKey);
      return { ...row, values: row.values.map((cell, index) => index === invoiceNoteColumn ? note : cell) };
    });
    setRows(() => nextRows);
    setShowInvoiceNote(nextRows.some((row) => row.values[invoiceNoteColumn]?.trim()));
    setInvoiceNote('');
    setInvoiceNoteModalOpen(false);
    setError('');
    setNotice('選択した請求書の備考を変更しました。自動保存します。');
  };
  const startColumnResize = (column: number, event: ReactPointerEvent<HTMLButtonElement>) => {
    event.preventDefault();
    const startX = event.clientX; const startWidth = columnWidths[column];
    const resize = (moveEvent: PointerEvent) => setColumnWidths((current) => ({ ...current, [column]: Math.max(44, startWidth + moveEvent.clientX - startX) }));
    const stop = () => { window.removeEventListener('pointermove', resize); window.removeEventListener('pointerup', stop); document.body.classList.remove('invoice-column-resizing'); };
    document.body.classList.add('invoice-column-resizing'); window.addEventListener('pointermove', resize); window.addEventListener('pointerup', stop);
  };
  const fitColumnToContent = (column: number, header: HTMLTableCellElement) => {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) return;
    const sample = document.querySelector<HTMLElement>('.invoice-csv-table tbody td') ?? header;
    context.font = getComputedStyle(sample).font;
    const widthOf = (value: string) => Math.max(0, ...String(value).split(/\r?\n/).map((line) => context.measureText(line).width));
    let contentWidth = widthOf(screenHeaders[column] ?? '');
    for (const row of filteredRows) {
      const source = invoiceLevelColumns.has(column) ? invoiceSummaryByKey.get(row.invoiceKey) ?? row : row;
      contentWidth = Math.max(contentWidth, widthOf(source.values[column] ?? ''));
    }
    // 明細項目２には行移動のハンドルがある。見出しのフィルター幅も確保する。
    const extra = column === 11 ? 38 : 24;
    const filterWidth = column === 10 || column === 11 ? 132 : 0;
    setColumnWidths((current) => ({ ...current, [column]: Math.max(44, filterWidth, Math.ceil(contentWidth + extra)) }));
  };
  const endInvoiceDrag = () => { setDragInvoiceKey(null); setDropBeforeInvoice(null); };
  const dragInvoiceOver = (event: DragEvent<HTMLTableRowElement>, invoiceKey: string) => {
    if (!dragInvoiceKey || invoiceKey === dragInvoiceKey) return;
    event.preventDefault(); event.dataTransfer.dropEffect = 'move';
    const index = visibleInvoiceKeys.indexOf(invoiceKey); const box = event.currentTarget.getBoundingClientRect();
    setDropBeforeInvoice(event.clientY < box.top + box.height / 2 ? index : index + 1);
  };
  const dropInvoice = async (event: DragEvent<HTMLTableRowElement>) => {
    event.preventDefault();
    if (Object.keys(invoiceStatuses).length) { endInvoiceDrag(); return; }
    if (!dragInvoiceKey || dropBeforeInvoice === null || !supabase) { endInvoiceDrag(); return; }
    const from = visibleInvoiceKeys.indexOf(dragInvoiceKey);
    if (from < 0 || dropBeforeInvoice === from || dropBeforeInvoice === from + 1) { endInvoiceDrag(); return; }
    const nextVisibleKeys = moveBefore(visibleInvoiceKeys, from, dropBeforeInvoice);
    const currentKeys = [...new Set(rows.map((row) => row.invoiceKey))];
    const visibleSet = new Set(nextVisibleKeys); let visibleIndex = 0;
    const mergedKeys = currentKeys.map((key) => visibleSet.has(key) ? nextVisibleKeys[visibleIndex++] : key);
    const nextRows = reorderInvoiceCards(rows, mergedKeys);
    setRows(() => nextRows); endInvoiceDrag(); setNotice('請求書とテナントの並び順を保存しています…'); setError('');
    try { await saveTenantOrder(supabase, propertyId, nextRows.map((row) => row.tenantId)); await saveBillingCodeOrder(supabase, propertyId, nextRows.map((row) => billingCodeIds[row.values[1]])); setNotice('並び順を変更しました。請求書の内容は「保存」で確定してください。'); }
    catch (saveError) { setError(saveError instanceof Error ? saveError.message : 'テナント並び順を保存できませんでした'); setNotice(''); }
  };
  const invoiceLevelColumns = new Set([0, 1, 2, 4, 5, 6, 7, invoiceNoteColumn]);
  const totalColumns = new Set([5, 6, 7, 12, 15]);
  const visibleColumns = baseColumns.flatMap((column) => [
    ...(column === 10 && showInvoiceNote ? [invoiceNoteColumn] : []),
    ...(amountColumns.includes(column as (typeof amountColumns)[number]) && !amountColumnVisibility ? [] : [column]),
  ]);
  const tableWidth = 36 + 124 + visibleColumns.reduce((sum, column) => sum + columnWidths[column], 0);
  const cellEditor = (row: InvoiceRow, column: number, summary: InvoiceRow) => {
    const issued = approvalPending || invoiceStatuses[row.invoiceKey]?.state === 'issued';
    if (column === 2) return <div className="invoice-name-subject" ref={editingSubjectInvoiceKey === row.invoiceKey ? subjectEditorRef : undefined}><button type="button" className="invoice-company-name" title={summary.values[2]} aria-label={`${summary.values[2]}の件名を編集`} aria-expanded={editingSubjectInvoiceKey === row.invoiceKey} disabled={issued} onClick={() => setEditingSubjectInvoiceKey((current) => current === row.invoiceKey ? null : row.invoiceKey)}>{summary.values[2]}</button>{editingSubjectInvoiceKey === row.invoiceKey && !issued && <div className="invoice-subject-editor"><label>請求書の件名<input aria-label={`${summary.values[2]}の件名`} value={summary.values[3]} onChange={(event) => updateSubject(row.invoiceKey, event.target.value)} /></label></div>}</div>;
    if (column === 10) return <input aria-label={`明細項目１ ${row.id}`} value={row.values[10]} disabled={issued} onChange={(event) => updatePeriodText(row.id, event.target.value)} />;
    if (column === 11) return <div className="invoice-line-cell"><span className="invoice-line-drag-handle" draggable={!issued && lineItem1Filter === null && lineItem2Filter === null} title="この明細をドラッグして並べ替え" aria-label={`${row.values[11]}をドラッグして並べ替え`} onDragStart={(event) => { event.stopPropagation(); event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', row.id); setDragLineId(row.id); setDropLine(null); }} onDragEnd={endLineDrag}>⋮⋮</span>{row.id.includes(':manual:') && !row.sourceSpotId ? <><input aria-label={`明細項目２ ${row.id}`} value={row.values[11]} disabled={issued} onChange={(event) => updateCell(row.id, 11, event.target.value)} />{!row.depositId && !row.guaranteeFeeId && <button type="button" aria-label={`${row.values[11]}の追加行を削除`} title="追加行を削除" className="invoice-line-delete-button" disabled={issued} onClick={() => deleteManualRow(row.id)}>削除</button>}</> : <input aria-label={`明細項目２ ${row.id}`} value={row.values[11]} disabled={issued} onChange={(event) => updateCell(row.id, 11, event.target.value)} />}</div>;
    // 税区分は課税・非課税・不課税から選びます。課税の明細だけ税率10%で、消費税の対象になります。
    if (column === 18) return <select className="invoice-due-pattern" aria-label={`税区分 ${row.id}`} value={row.values[18]} disabled={issued} onChange={(event) => updateCell(row.id, 18, event.target.value)}>{!taxCategories.includes(row.values[18] as (typeof taxCategories)[number]) && <option value={row.values[18]}>{row.values[18] || '未設定'}</option>}{taxCategories.map((category) => <option key={category} value={category}>{category}</option>)}</select>;
    if (column === invoiceNoteColumn) return <span className="invoice-note-display">{summary.values[invoiceNoteColumn]}</span>;
    if (column === 20) return <button type="button" className="invoice-line-note-button" aria-label={`${row.values[11]}の備考を編集`} title="備考を編集" disabled={issued} onClick={() => openLineNote(row)}>{row.values[20]}</button>;
    const invoiceLevel = invoiceLevelColumns.has(column);
    const rawValue = (invoiceLevel ? summary : row).values[column];
    const moneyCellId = `${row.id}:${column}`;
    return <input aria-label={`${screenHeaders[column]} ${row.id}`} value={moneyColumns.has(column) && editingMoneyCell !== moneyCellId ? moneyDisplay(rawValue) : rawValue} readOnly={calculatedColumns.has(column)} disabled={issued} onFocus={() => { if (moneyColumns.has(column)) setEditingMoneyCell(moneyCellId); }} onBlur={() => { if (editingMoneyCell === moneyCellId) setEditingMoneyCell(''); }} onChange={(event) => { const value = moneyColumns.has(column) ? event.target.value.replace(/[¥￥]/g, '') : event.target.value; if (invoiceLevel) updateInvoiceCell(row.invoiceKey, column, value); else updateCell(row.id, column, value); }} />;
  };

  return <section className="invoice-creation-page"><InvoiceCreationHeader modeButtons={modeButtons}
    dueDates={duePatterns.length ? <ul>{duePatterns.map((pattern) => <li key={pattern.billing_due_date_pattern_id}><span title={duePatternLabel(pattern)}>{duePatternMark(pattern)}</span><input value={dueDateByPattern[pattern.billing_due_date_pattern_id] ?? ''} disabled={approvalPending || !rows.some((row) => invoiceStatuses[row.invoiceKey]?.state !== 'issued' && duePatternByInvoice[row.invoiceKey] === pattern.billing_due_date_pattern_id)} placeholder="YYYY/M/D" aria-label={`入金期限 ${duePatternLabel(pattern)}`} onChange={(event) => changeDueDate(pattern.billing_due_date_pattern_id, event.target.value)} /></li>)}</ul> : <p>契約情報の請求条件で設定してください</p>}
    actions={<><button type="button" className="secondary-button" disabled={loading || approvalPending || !rows.some((row) => invoiceStatuses[row.invoiceKey]?.state !== 'issued')} onClick={openInvoiceNoteModal}>請求書備考</button><button type="button" className="secondary-button" disabled={loading || approvalPending || !rows.some((row) => invoiceStatuses[row.invoiceKey]?.state !== 'issued')} onClick={() => { setNewRowInvoiceKey(rows.find((row) => invoiceStatuses[row.invoiceKey]?.state !== 'issued')?.invoiceKey ?? ''); setAddingRow(true); }}>行を追加</button><button type="button" className="secondary-button" disabled={loading || saving || dirty || !rows.some((row) => !row.billedByAssetId)} onClick={downloadInvoiceCsv}>CSV出力</button><button type="button" className="primary-button" disabled={loading || saving || dirty || approvalPending || !invoiceSettingsReady || !exportableInvoiceKeys(currentSheet()).length} onClick={() => { setPlannedIssueDate(invoiceIssueDate || adjustedInvoiceIssueDate(calendarYear, period.month, invoiceIssueDay, invoiceIssueMonthOffset)); setConfirmOpen(true); setError(''); setApprovalError(''); }}>承認申請</button><button type="button" className="secondary-button" disabled={loading || saving || dirty || approvalPending} onClick={() => void cancelConfirmation()}>確定取消</button></>} />
    {invoiceSettingsError && <p className="invoice-creation-notice invoice-creation-error" role="alert">{invoiceSettingsError}</p>}
    {error && <p className="invoice-creation-notice invoice-creation-error">{error}</p>}
    {notice && <p className="invoice-creation-notice">{notice}</p>}
    {meterNotice && <p className="invoice-creation-notice invoice-creation-error">{meterNotice}</p>}
    {termsNotice && <p className="invoice-creation-notice invoice-creation-error">{termsNotice}</p>}
    <div className="invoice-creation-table-wrap invoice-csv-table-wrap"><table className="invoice-csv-table" style={{ width: tableWidth }}><colgroup><col className="invoice-drag-column" />{visibleColumns.map((column) => <col key={column} style={{ width: columnWidths[column] }} />)}<col className="invoice-status-column" /></colgroup><thead><tr className="invoice-total-row" ref={totalRowRef}><th />{visibleColumns.map((column) => <th key={`total-${column}`} className={cellClass(column)}>{column === visibleColumns[0] ? <><span className="invoice-total-label">表示中合計</span><label className="invoice-total-visibility"><input type="checkbox" checked={amountColumnVisibility} onChange={(event) => setAmountColumnVisibility(event.target.checked)} />請求書ごとの合計を表示</label>{saving && <span className="invoice-total-saving">自動保存中…</span>}</> : totalColumns.has(column) ? <strong className={moneyColumns.has(column) && totals[column as keyof typeof totals] < 0 ? 'invoice-negative-amount' : undefined}>{moneyColumns.has(column) ? currency.format(totals[column as keyof typeof totals]) : yen.format(totals[column as keyof typeof totals])}</strong> : null}</th>)}<th className="invoice-status-heading" /></tr><tr><th style={{ top: totalRowHeight }} aria-label="並べ替え" />{visibleColumns.map((column) => <th key={column} style={{ top: totalRowHeight }}>{column === 10 || column === 11 ? <MultiSelectFilter label={screenHeaders[column]} options={column === 10 ? lineItem1Options : lineItem2Options} selected={column === 10 ? lineItem1Filter : lineItem2Filter} onChange={column === 10 ? setLineItem1Filter : setLineItem2Filter} /> : headerLabel(column)}<button type="button" className="invoice-column-resizer" aria-label={`${screenHeaders[column]}の列幅を変更`} onPointerDown={(event) => { if (event.detail < 2) startColumnResize(column, event); }} onDoubleClick={(event) => { event.preventDefault(); event.stopPropagation(); fitColumnToContent(column, event.currentTarget.closest('th')!); }} title="ドラッグで幅を変更・ダブルクリックで自動調整" /></th>)}<th className="invoice-status-heading" style={{ top: totalRowHeight }}>発行状態</th></tr></thead><tbody onPointerDownCapture={(event) => { const target = event.target as HTMLElement; const row = target.closest('tr[data-line-id]'); const item = rows.find((candidate) => candidate.id === row?.getAttribute('data-line-id')); if (item && invoiceStatuses[item.invoiceKey]?.state === 'issued' && target.closest('td') && !target.closest('.invoice-issue-state')) { event.preventDefault(); setNotice('編集するには先に確定を解除してください。'); } }} onDragOverCapture={(event) => { const id = (event.target as HTMLElement).closest('tr[data-line-id]')?.getAttribute('data-line-id'); const target = rows.find((item) => item.id === id); if (target) dragLineOver(event, target); }} onDropCapture={(event) => { const id = (event.target as HTMLElement).closest('tr[data-line-id]')?.getAttribute('data-line-id'); const target = rows.find((item) => item.id === id); if (target) dropLineOn(event, target); }}>{loading ? <tr><td colSpan={visibleColumns.length + 2} className="invoice-creation-empty">レントロールを読み込み中…</td></tr> : !filteredRows.length ? <tr><td colSpan={visibleColumns.length + 2} className="invoice-creation-empty">条件に一致する固定費の契約データがありません。</td></tr> : filteredRows.map((row) => { const firstVisible = firstVisibleRowIds.has(row.id); const summary = invoiceSummaryByKey.get(row.invoiceKey) ?? row; const invoiceIndex = visibleInvoiceKeys.indexOf(row.invoiceKey); return <tr key={row.id} data-line-id={row.id} className={[firstVisible ? 'invoice-start-row' : 'invoice-continuation-row', invoiceStatuses[row.invoiceKey]?.state === 'issued' ? 'invoice-issued-row' : '', row.values[20].includes('～賃料改定') ? 'invoice-rent-revised-row' : '', dragInvoiceKey === row.invoiceKey ? 'invoice-card-dragging' : '', dragLineId === row.id ? 'invoice-line-dragging' : '', dropLine?.id === row.id ? dropLine.after ? 'invoice-line-drop-after' : 'invoice-line-drop-before' : '', dropBeforeInvoice === invoiceIndex && firstVisible ? 'invoice-card-drop-before' : '', dropBeforeInvoice === invoiceIndex + 1 && invoiceIndex === visibleInvoiceKeys.length - 1 ? 'invoice-card-drop-after' : ''].filter(Boolean).join(' ')} onDragOver={(event) => dragInvoiceOver(event, row.invoiceKey)} onDrop={(event) => void dropInvoice(event)}>{firstVisible && <td className="invoice-drag-cell" rowSpan={visibleRowCountByInvoice.get(row.invoiceKey) ?? 1}><span className="invoice-drag-handle" draggable={!approvalPending && Object.keys(invoiceStatuses).length === 0} title="請求書ごとドラッグして並べ替え" aria-label={`請求書番号${summary.values[0]}を並べ替え`} onDragStart={(event) => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', row.invoiceKey); setDragInvoiceKey(row.invoiceKey); }} onDragEnd={endInvoiceDrag}>⋮⋮</span></td>}{visibleColumns.map((column) => column === 2 && !firstVisible ? null : <td key={`${row.id}-${column}`} rowSpan={column === 2 ? visibleRowCountByInvoice.get(row.invoiceKey) ?? 1 : undefined} className={`${cellClass(column)} ${column === 2 ? (visibleRowCountByInvoice.get(row.invoiceKey) ?? 1) === 1 ? 'invoice-company-cell invoice-company-single' : 'invoice-company-cell' : ''} ${column === 4 && firstVisible && isNonMonthEndDueDate(summary.values[4]) ? 'invoice-non-month-end-due' : ''} ${moneyColumns.has(column) && Number((invoiceLevelColumns.has(column) ? summary : row).values[column]?.replace(/,/g, '')) < 0 ? 'invoice-negative-amount' : ''} ${column === 14 ? `invoice-unit-price-cell ${unitPriceClass(row.values[14])}` : ''}`.trim()}>{invoiceLevelColumns.has(column) && !firstVisible ? null : cellEditor(row, column, summary)}</td>)}{firstVisible && <td className="invoice-status-cell" rowSpan={visibleRowCountByInvoice.get(row.invoiceKey) ?? 1}>{invoiceStatuses[row.invoiceKey] && <div className="invoice-issue-state"><span>{invoiceStatuses[row.invoiceKey].state === 'issued' ? '請求済み' : '再発行編集中'}</span>{invoiceStatuses[row.invoiceKey].state === 'issued' && <button type="button" disabled={saving || dirty || approvalPending} onClick={() => void beginReissue(row.invoiceKey)}>再発行</button>}</div>}</td>}</tr>; })}</tbody></table></div>
    {invoiceNoteModalOpen && <div className="invoice-row-modal-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget) setInvoiceNoteModalOpen(false); }}><div className="invoice-row-modal" role="dialog" aria-modal="true" aria-labelledby="invoice-note-title"><header><div><p className="section-kicker">INVOICE NOTE</p><h3 id="invoice-note-title">請求書備考</h3></div><button type="button" aria-label="閉じる" onClick={() => setInvoiceNoteModalOpen(false)}>×</button></header><div className="invoice-row-modal-fields"><fieldset className="invoice-row-modal-wide invoice-note-targets"><legend>備考を設定する請求書</legend>{[...invoiceSummaryByKey].filter(([key, row]) => !row.billedByAssetId).map(([key, row]) => <label key={key}><input type="checkbox" checked={selectedNoteInvoices.has(key)} disabled={invoiceStatuses[key]?.state === 'issued'} onChange={(event) => setSelectedNoteInvoices((current) => { const next = new Set(current); if (event.target.checked) next.add(key); else next.delete(key); return next; })} /><span>{row.values[0]}　{row.values[2]}（{row.values[1]}）{row.values[invoiceNoteColumn] && <>：{row.values[invoiceNoteColumn]}</>}</span></label>)}</fieldset><label className="invoice-row-modal-wide">選択した請求書に設定する備考<textarea rows={4} value={invoiceNoteDraft} onChange={(event) => setInvoiceNoteDraft(event.target.value)} /></label></div><footer><button type="button" className="secondary-button" onClick={() => setInvoiceNoteModalOpen(false)}>キャンセル</button><button type="button" className="primary-button" disabled={!selectedNoteInvoices.size} onClick={saveSelectedInvoiceNotes}>保存</button></footer></div></div>}
    {editingNoteRowId && <div className="invoice-row-modal-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget) setEditingNoteRowId(null); }}><div className="invoice-row-modal" role="dialog" aria-modal="true" aria-labelledby="invoice-line-note-title"><header><div><p className="section-kicker">INVOICE NOTE</p><h3 id="invoice-line-note-title">明細の備考を編集</h3></div><button type="button" aria-label="閉じる" onClick={() => setEditingNoteRowId(null)}>×</button></header><div className="invoice-row-modal-fields"><label className="invoice-row-modal-wide">備考<textarea autoFocus rows={5} value={noteDraft} onChange={(event) => setNoteDraft(event.target.value)} /></label><label className="invoice-row-modal-wide invoice-row-repeat"><input type="checkbox" checked={repeatNoteDraft} onChange={(event) => setRepeatNoteDraft(event.target.checked)} />次月以降も同じ備考を入力する</label></div><footer><button type="button" className="secondary-button" onClick={() => setEditingNoteRowId(null)}>キャンセル</button><button type="button" className="primary-button" onClick={saveLineNote}>保存</button></footer></div></div>}
    {confirmOpen && <div className="invoice-row-modal-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget && !saving) setConfirmOpen(false); }}><div className="invoice-row-modal" role="dialog" aria-modal="true" aria-labelledby="invoice-confirm-title"><header><div><p className="section-kicker">INVOICE APPROVAL</p><h3 id="invoice-confirm-title">請求書を承認申請</h3></div><button type="button" aria-label="閉じる" disabled={saving} onClick={() => setConfirmOpen(false)}>×</button></header><div className="invoice-row-modal-fields"><label className="invoice-row-modal-wide">請求書発行予定日<input type="date" value={plannedIssueDate} onChange={(event) => setPlannedIssueDate(event.target.value)} /></label><div className="invoice-row-modal-wide invoice-approval-flow"><strong>承認フロー</strong><ol><li><span className="invoice-approval-step">1</span><div><b>作成者</b><span>あなた・承認申請</span></div></li><li><span className="invoice-approval-step">2</span><div><b>ビル担当承認者</b><span>{firstReviewerName}</span></div></li><li><span className="invoice-approval-step">3</span><div><b>総務経理部上長</b><span>井上泰吾</span></div></li></ol>{approvalError && <p className="invoice-creation-notice invoice-creation-error" role="alert">{approvalError}</p>}<p className="invoice-approval-caution">この承認が完了した後、BtoBプラットフォームでも承認依頼を出してください。</p></div></div><footer><button type="button" className="secondary-button" disabled={saving} onClick={() => setConfirmOpen(false)}>キャンセル</button><button type="button" className="primary-button" disabled={saving || !plannedIssueDate || !invoiceSettingsReady} onClick={() => void submitApproval()}>{saving ? '申請中…' : '承認を申請'}</button></footer></div></div>}
    {addingRow && <div className="invoice-row-modal-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget) setAddingRow(false); }}><div className="invoice-row-modal" role="dialog" aria-modal="true" aria-labelledby="invoice-row-modal-title"><header><div><p className="section-kicker">INVOICE LINE</p><h3 id="invoice-row-modal-title">明細行を追加</h3></div><button type="button" aria-label="閉じる" onClick={() => setAddingRow(false)}>×</button></header><div className="invoice-row-modal-fields"><label className="invoice-row-modal-wide">追加先の請求書<select value={newRowInvoiceKey} onChange={(event) => setNewRowInvoiceKey(event.target.value)}>{[...invoiceSummaryByKey].filter(([key]) => invoiceStatuses[key]?.state !== 'issued').map(([key, row]) => <option key={key} value={key}>{row.values[0]}　{row.values[2]}（{row.values[1]}）</option>)}</select></label>{([10, 11, 12, 13, 14, 15, 18, 20] as const).map((column) => <label key={column} className={column === 10 || column === 11 || column === 20 ? 'invoice-row-modal-wide' : ''}>{screenHeaders[column]}{column === 10 ? <select value={newRowValues[10] ?? ''} onChange={(event) => setNewRowValues((current) => ({ ...current, 10: event.target.value }))}>{manualPeriodOptions.map((option) => <option key={option.label} value={option.offset ?? ''}>{option.label}</option>)}</select> : column === 11 ? <select value={newRowValues[11] ?? ''} onChange={(event) => setNewRowValues((current) => ({ ...current, 11: event.target.value }))}><option value=''>選択してください</option>{[...new Set([...availableLineItems, 'その他'])].map((item) => <option key={item} value={item}>{item}</option>)}</select> : column === 18 ? <select value={newRowValues[column] ?? '課税'} onChange={(event) => setNewRowValues((current) => ({ ...current, [column]: event.target.value }))}>{taxCategories.map((category) => <option key={category} value={category}>{category}</option>)}</select> : <input value={newRowValues[column] ?? ''} onChange={(event) => setNewRowValues((current) => ({ ...current, [column]: event.target.value }))} />}</label>)}<label className="invoice-row-modal-wide invoice-row-repeat"><input type="checkbox" checked={repeatNewRow} onChange={(event) => setRepeatNewRow(event.target.checked)} />次月以降も記載する</label></div><footer><button type="button" className="secondary-button" onClick={() => setAddingRow(false)}>キャンセル</button><button type="button" className="primary-button" onClick={addManualRow}>行を追加</button></footer></div></div>}
  </section>;
}
