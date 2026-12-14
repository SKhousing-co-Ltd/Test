import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Encoding from 'encoding-japanese';
import { supabase } from './lib/supabase';
import type { BillingPeriod } from './TenantBillingControls';
import { buildBtobInvoiceCsv } from './utils/btobInvoiceCsv';
import { buildInvoiceSheet, csvHeaders, emptyValues, loadSavedInvoiceSheet, recalcInvoices, saveInvoiceSheet, taxCategories, type DuePattern, type InvoiceRow, type InvoiceSheet, type SpotInvoice } from './utils/invoiceSheet';
import { beginSpotReissue, consolidateGarageCertificateRows, monthStart, selectedSpotRows, visibleSpotInvoices } from './utils/spotInvoices';
import { markDepositInvoicesIssued } from './utils/depositInvoice';
import { markGuaranteeInvoicesIssued } from './utils/guaranteeInvoice';
import { assertRevenuePostingReleased } from './utils/revenuePostingLock';
import { InvoiceCreationHeader } from './InvoiceCreationHeader';
import { adjustedInvoiceIssueDate, checkedInvoiceIssueDate } from './utils/invoiceIssueDate';
import { defaultInvoiceSubject } from './utils/invoiceSubject';
import { defaultBillingTerms, termsDueDate } from './utils/billingDates';
import { manualPeriodOptions, manualPeriodText } from './utils/manualInvoicePeriod';

type LineItem = { line_item_name: string; display_name: string | null; billing_charge_type_id: string | null };
const columns = [0, 1, 2, 4, 5, 6, 7, 10, 11, 12, 13, 14, 15, 18, 19, 20] as const;
const invoiceColumns = new Set([0, 1, 2, 4, 5, 6, 7]);
const calculatedColumns = new Set([0, 5, 6, 7, 19]);
const initialColumnWidths: Record<number, number> = { 0: 88, 1: 72, 2: 150, 4: 130, 5: 100, 6: 100, 7: 100, 9: 150, 10: 132, 11: 135, 12: 48, 13: 52, 14: 96, 15: 96, 18: 70, 19: 70, 20: 130 };
const columnWidthStorageKey = 'invoice-creation-column-widths-v2';
const amountColumnVisibilityKey = 'invoice-creation-amount-columns-v2';
const screenHeaders = csvHeaders.map((header, index) => index === 5 ? '請求金額（税抜）' : index === 6 ? '消費税額' : index === 7 ? '請求金額（税込）' : index === 9 ? '請求書備考' : header);
const headerLines: Record<number, [string, string]> = { 0: ['請求書', '番号'], 1: ['発行先', 'コード'], 5: ['請求金額', '（税抜）'], 7: ['請求金額', '（税込）'] };
const rightAlignedColumns = new Set([5, 6, 7, 12, 14, 15]);
const centerAlignedColumns = new Set([0, 1, 4, 18, 19]);
const cellClass = (column: number) => rightAlignedColumns.has(column) ? 'invoice-cell-right' : centerAlignedColumns.has(column) ? 'invoice-cell-center' : '';
const headerLabel = (column: number) => { const lines = headerLines[column]; return lines ? <span className="invoice-header-label">{lines[0]}<i>{lines[1]}</i></span> : screenHeaders[column]; };
const duePatternMark = (pattern: DuePattern) => `${pattern.month_offset ? '翌' : ''}${pattern.day_of_month === 0 ? '末日' : `${pattern.day_of_month}日`}${pattern.holiday_adjustment === 'next' ? '（休日は翌日）' : ''}`;
const duePatternLabel = (pattern: DuePattern) => `${'①②③④⑤⑥⑦⑧⑨⑩'.charAt(pattern.pattern_number - 1) || pattern.pattern_number} ${pattern.month_offset ? '翌月' : '当月'}${pattern.day_of_month === 0 ? '末日' : `${pattern.day_of_month}日`}（休日は${pattern.holiday_adjustment === 'previous' ? '前日' : '翌日'}）`;
const loadColumnWidths = () => { try { return { ...initialColumnWidths, ...JSON.parse(localStorage.getItem(columnWidthStorageKey) ?? '{}') }; } catch { return { ...initialColumnWidths }; } };
export function SpotInvoicePanel({ propertyId, propertyName, period, modeButtons }: { propertyId: string; propertyName: string; period: BillingPeriod; modeButtons: ReactNode }) {
  const calendarYear = period.fiscalYear + (period.month <= 3 ? 1 : 0);
  const issueMonth = monthStart(calendarYear, period.month);
  const [sourceMonthBySpotId, setSourceMonthBySpotId] = useState<Record<string, string>>({});
  const [spots, setSpots] = useState<SpotInvoice[]>([]);
  const [duePatternBySpotId, setDuePatternBySpotId] = useState<Record<string, string>>({});
  const [duePatterns, setDuePatterns] = useState<DuePattern[]>([]);
  const [selectedRowIds, setSelectedRowIds] = useState<Set<string>>(new Set());
  const [transferOpen, setTransferOpen] = useState(false);
  const [transferMonth, setTransferMonth] = useState(issueMonth.slice(0, 7));
  const [transferTargets, setTransferTargets] = useState<Record<string, string>>({});
  const [targetInvoices, setTargetInvoices] = useState<InvoiceRow[]>([]);
  const [transferLoading, setTransferLoading] = useState(false);
  const [columnWidths, setColumnWidths] = useState<Record<number, number>>(loadColumnWidths);
  const [amountColumnVisibility, setAmountColumnVisibility] = useState(() => localStorage.getItem(amountColumnVisibilityKey) !== 'false');
  const [items, setItems] = useState<LineItem[]>([]);
  const [chargeNames, setChargeNames] = useState<Record<string, string>>({});
  const [editingSubject, setEditingSubject] = useState('');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshToken, setRefreshToken] = useState(0);
  const totalRowRef = useRef<HTMLTableRowElement>(null);
  const [totalRowHeight, setTotalRowHeight] = useState(42);
  useEffect(() => {
    const row = totalRowRef.current;
    if (!row) return;
    const measure = () => setTotalRowHeight(row.getBoundingClientRect().height);
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    measure();
    return () => observer.disconnect();
  }, []);
  const [approvalRequest, setApprovalRequest] = useState<{ status: string; source_payload: { sources?: Array<{ spot_ids: string[] }> } } | null>(null);
  const [pendingOtherMonth, setPendingOtherMonth] = useState(false);
  const [approvalError, setApprovalError] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [plannedIssueDate, setPlannedIssueDate] = useState('');
  const [firstReviewerName, setFirstReviewerName] = useState('未設定');
  const [invoiceIssueDay, setInvoiceIssueDay] = useState(1);
  const [invoiceIssueMonthOffset, setInvoiceIssueMonthOffset] = useState<-1 | 0>(0);
  const [invoiceSettingsReady, setInvoiceSettingsReady] = useState(false);
  const [noteSpotId, setNoteSpotId] = useState('');
  const [noteDraft, setNoteDraft] = useState('');
  const [lineSpotId, setLineSpotId] = useState('');
  const [lineNoteTarget, setLineNoteTarget] = useState<{ spotId: string; rowId: string } | null>(null);
  const [lineNoteDraft, setLineNoteDraft] = useState('');
  const approvalPending = pendingOtherMonth || approvalRequest?.status === 'open' || approvalRequest?.status === 'in_review';

  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (!supabase || !propertyId) { setLoading(false); return; }
      setLoading(true); setDirty(false); setError('');
      try {
        const [saved, lineItems, chargeTypes, codeResult] = await Promise.all([
          supabase.from('tenant_invoice_sheet').select('billing_month,sheet').eq('asset_id', propertyId).order('billing_month'),
          supabase.from('asset_billing_line_item').select('line_item_name,display_name,billing_charge_type_id').eq('asset_id', propertyId).eq('is_active', true).order('sort_order'),
          supabase.from('billing_charge_type').select('billing_charge_type_id,charge_type_name'),
          supabase.from('billing_code').select('issue_code,invoice_subject').eq('property_id', propertyId),
        ]);
        if (saved.error || lineItems.error || chargeTypes.error || codeResult.error) throw new Error(saved.error?.message ?? lineItems.error?.message ?? chargeTypes.error?.message ?? codeResult.error?.message);
        if (cancelled) return;
        const subjects = new Map((codeResult.data ?? []).map((code) => [code.issue_code, code.invoice_subject]));
        const changedSubjectIds = new Set<string>();
        const sourceMonths: Record<string, string> = {};
        let lastFinalizedMonth = '';
        const allSpots = (saved.data ?? []).flatMap((record) => {
          const currentSheet = record.sheet as InvoiceSheet;
          if (Object.values(currentSheet.invoiceStatuses ?? {}).some((status) => status.state === 'issued'))
            lastFinalizedMonth = record.billing_month > lastFinalizedMonth ? record.billing_month : lastFinalizedMonth;
          return (currentSheet.spotInvoices ?? []).map((spot) => {
            sourceMonths[spot.id] = record.billing_month;
            if (spot.state === 'issued' && spot.postingMonth > lastFinalizedMonth) lastFinalizedMonth = spot.postingMonth;
            if (spot.state === 'issued') return spot;
            const first = spot.rows[0];
            if (!first) return spot;
            const configuredSubject = subjects.get(first.values[1]);
            if (first.values[3] && !(first.garageCertificateRecordId && first.values[3].includes('車庫証明発行手数料'))) return spot;
            const subject = configuredSubject || defaultInvoiceSubject(propertyName, first.garageCertificateRecordId
              ? [{ floorLabel: null, unitType: 'parking' }]
              : [{ floorLabel: first.floor || null, unitType: first.floor ? 'office' : null }]);
            if (first.values[3] === subject) return spot;
            changedSubjectIds.add(spot.id);
            return { ...spot, rows: spot.rows.map((row, index) => index === 0 ? { ...row, values: row.values.map((value, column) => column === 3 ? subject : value) } : row) };
          });
        });
        const garageRecordIds = [...new Set(allSpots.flatMap((spot) => spot.rows.map((row) => row.garageCertificateRecordId).filter((id): id is string => Boolean(id))))];
        const garageRecords = garageRecordIds.length ? await supabase.from('garage_certificate_records').select('id,lease_contract_id').in('id', garageRecordIds) : { data: [], error: null };
        if (garageRecords.error) throw garageRecords.error;
        const contractByRecord = new Map((garageRecords.data ?? []).map((record) => [record.id, record.lease_contract_id]));
        const contractIds = [...new Set(allSpots.flatMap((spot) => spot.rows.map((row) => row.sourceContractId || (row.garageCertificateRecordId ? contractByRecord.get(row.garageCertificateRecordId) : null)).filter((id): id is string => Boolean(id))))];
        const termsResult = contractIds.length ? await supabase.from('lease_contract').select('lease_contract_id,due_month_offset,due_day_of_month,due_holiday_adjustment').in('lease_contract_id', contractIds) : { data: [], error: null };
        if (termsResult.error) throw termsResult.error;
        const termsByContract = new Map((termsResult.data ?? []).map((terms) => [terms.lease_contract_id, terms]));
        const patterns = new Map<string, DuePattern>();
        const spotPatterns: Record<string, string> = {};
        const normalizedSpots = allSpots.map((spot) => {
          if (spot.state === 'issued' || !spot.rows[0]) return spot;
          const contractId = spot.rows[0].sourceContractId || (spot.rows[0].garageCertificateRecordId ? contractByRecord.get(spot.rows[0].garageCertificateRecordId) : null);
          if (!contractId) return spot;
          const terms = termsByContract.get(contractId) ?? defaultBillingTerms;
          const key = `terms:${terms.due_month_offset}:${terms.due_day_of_month}:${terms.due_holiday_adjustment}`;
          spotPatterns[spot.id] = key;
          if (!patterns.has(key)) patterns.set(key, { billing_due_date_pattern_id: key, pattern_number: 0, month_offset: terms.due_month_offset, day_of_month: terms.due_day_of_month, holiday_adjustment: terms.due_holiday_adjustment as 'previous' | 'next' });
          const dueDate = termsDueDate(calendarYear, period.month, terms);
          if (spot.rows[0].values[4] === dueDate) return spot;
          changedSubjectIds.add(spot.id);
          return { ...spot, rows: spot.rows.map((row, index) => index === 0 ? { ...row, sourceContractId: contractId, values: row.values.map((value, column) => column === 4 ? dueDate : value) } : row) };
        });
        setSourceMonthBySpotId(sourceMonths);
        const visible = visibleSpotInvoices(normalizedSpots, sourceMonths, issueMonth, lastFinalizedMonth);
        setSpots(visible);
        const visiblePatternKeys = new Set(visible.map((spot) => spotPatterns[spot.id]).filter(Boolean));
        const orderedPatterns = [...patterns.values()].filter((pattern) => visiblePatternKeys.has(pattern.billing_due_date_pattern_id)).sort((left, right) => Date.parse(termsDueDate(calendarYear, period.month, { due_month_offset: left.month_offset, due_day_of_month: left.day_of_month, due_holiday_adjustment: left.holiday_adjustment })) - Date.parse(termsDueDate(calendarYear, period.month, { due_month_offset: right.month_offset, due_day_of_month: right.day_of_month, due_holiday_adjustment: right.holiday_adjustment })));
        orderedPatterns.forEach((pattern, index) => { pattern.pattern_number = index + 1; });
        setDuePatterns(orderedPatterns); setDuePatternBySpotId(spotPatterns);
        setSelectedRowIds(new Set());
        if (visible.some((spot) => changedSubjectIds.has(spot.id))) setDirty(true);
        setItems((lineItems.data ?? []) as LineItem[]);
        setChargeNames(Object.fromEntries((chargeTypes.data ?? []).map((item) => [item.billing_charge_type_id, item.charge_type_name])));
      } catch (reason) { if (!cancelled) setError(reason instanceof Error ? reason.message : 'スポット請求書を読み込めませんでした。'); }
      finally { if (!cancelled) setLoading(false); }
    }
    void load(); return () => { cancelled = true; };
  }, [propertyId, calendarYear, period.month, issueMonth, refreshToken]);
  useEffect(() => {
    if (!supabase || !propertyId) return;
    const client = supabase;
    let cancelled = false;
    const refresh = async () => {
      const [currentRequest, pendingRequests] = await Promise.all([
        client.from('change_request').select('status,source_payload')
          .eq('request_type', 'invoice_approval').eq('source_record_key', `${propertyId}:${issueMonth}:spot`)
          .order('created_at', { ascending: false }).limit(1).maybeSingle(),
        client.from('change_request').select('source_record_key')
          .eq('request_type', 'invoice_approval').like('source_record_key', `${propertyId}:%:spot`)
          .in('status', ['open', 'in_review']).limit(1),
      ]);
      if (cancelled) return;
      if (currentRequest.error || pendingRequests.error) { setError(`承認状況を読み込めませんでした: ${currentRequest.error?.message ?? pendingRequests.error?.message}`); return; }
      const data = currentRequest.data;
      setPendingOtherMonth(Boolean(pendingRequests.data?.length));
      setApprovalRequest((previous) => {
        if (previous && (previous.status === 'open' || previous.status === 'in_review') && data?.status === 'applied')
          window.setTimeout(() => setRefreshToken((current) => current + 1), 0);
        return data as typeof approvalRequest;
      });
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 10000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [propertyId, issueMonth]);
  useEffect(() => {
    if (!supabase || !propertyId) return;
    let cancelled = false;
    setInvoiceSettingsReady(false);
    void (async () => {
      const { data, error: settingsError } = await supabase.from('asset_tenant_billing_settings')
        .select('invoice_issue_day,invoice_issue_month_offset,first_reviewer_user_id').eq('asset_id', propertyId).maybeSingle();
      if (cancelled) return;
      if (settingsError) { setError(`ビルの請求設定を読み込めませんでした: ${settingsError.message}`); return; }
      setInvoiceIssueDay(data?.invoice_issue_day ?? 1);
      setInvoiceIssueMonthOffset(data?.invoice_issue_month_offset === -1 ? -1 : 0);
      setInvoiceSettingsReady(true);
      if (!data?.first_reviewer_user_id) { setFirstReviewerName('未設定'); return; }
      const { data: reviewer } = await supabase.from('user_profiles').select('email,employee:employee_master(employee_name)')
        .eq('user_id', data.first_reviewer_user_id).maybeSingle();
      if (!cancelled) { const employee = reviewer?.employee as { employee_name: string } | { employee_name: string }[] | null; setFirstReviewerName((Array.isArray(employee) ? employee[0]?.employee_name : employee?.employee_name) || reviewer?.email || '未設定'); }
    })();
    return () => { cancelled = true; };
  }, [propertyId]);
  useEffect(() => {
    const closeSubject = (event: PointerEvent) => {
      if (!(event.target as Element).closest('.invoice-name-subject')) setEditingSubject('');
    };
    document.addEventListener('pointerdown', closeSubject);
    return () => document.removeEventListener('pointerdown', closeSubject);
  }, []);
  useEffect(() => { localStorage.setItem(amountColumnVisibilityKey, String(amountColumnVisibility)); }, [amountColumnVisibility]);
  useEffect(() => { const refresh = () => setColumnWidths(loadColumnWidths()); window.addEventListener('storage', refresh); return () => window.removeEventListener('storage', refresh); }, []);
  useEffect(() => {
    if (!transferOpen || !supabase || !/^\d{4}-\d{2}$/.test(transferMonth)) return;
    let cancelled = false;
    setTransferLoading(true);
    void (async () => {
      try {
        const year = Number(transferMonth.slice(0, 4)); const month = Number(transferMonth.slice(5, 7));
        const saved = await loadSavedInvoiceSheet(supabase, propertyId, year, month);
        const sheet = saved?.sheet ?? (await buildInvoiceSheet(supabase, propertyId, propertyName, year, month)).sheet;
        if (!cancelled) { setTargetInvoices(sheet.rows.filter((row, index) => sheet.rows.findIndex((item) => item.invoiceKey === row.invoiceKey) === index && sheet.invoiceStatuses?.[row.invoiceKey]?.state !== 'issued')); setError(''); }
      } catch (reason) { if (!cancelled) { setTargetInvoices([]); setError(reason instanceof Error ? reason.message : '移動先の請求書を読み込めませんでした。'); } }
      finally { if (!cancelled) setTransferLoading(false); }
    })();
    return () => { cancelled = true; };
  }, [transferOpen, transferMonth, propertyId, propertyName]);

  const displaySpots = useMemo(() => spots.map(consolidateGarageCertificateRows), [spots]);
  const totals = useMemo(() => ({
    subtotal: displaySpots.reduce((sum, spot) => sum + Number((spot.rows[0]?.values[5] ?? '').replace(/,/g, '')), 0),
    tax: displaySpots.reduce((sum, spot) => sum + Number((spot.rows[0]?.values[6] ?? '').replace(/,/g, '')), 0),
    total: displaySpots.reduce((sum, spot) => sum + Number((spot.rows[0]?.values[7] ?? '').replace(/,/g, '')), 0),
    quantity: displaySpots.flatMap((spot) => spot.rows).reduce((sum, row) => sum + Number((row.values[12] ?? '').replace(/,/g, '')), 0),
    amount: displaySpots.flatMap((spot) => spot.rows).reduce((sum, row) => sum + Number((row.values[15] ?? '').replace(/,/g, '')), 0),
  }), [displaySpots]);
  const updateSpot = (spotId: string, update: (spot: SpotInvoice) => SpotInvoice) => {
    if (approvalPending) return;
    setSpots((current) => current.map((spot) => spot.id === spotId && spot.state !== 'issued' ? update(spot) : spot)); setDirty(true);
  };
  const updateRow = (spotId: string, rowId: string, column: number, value: string) => updateSpot(spotId, (spot) => ({ ...spot, rows: recalcInvoices(spot.rows.map((row) => row.id === rowId ? { ...row, values: row.values.map((cell, index) => index === column ? value : cell) } : row)) }));
  const updateInvoiceValue = (spotId: string, column: number, value: string) => updateSpot(spotId, (spot) => ({ ...spot, rows: recalcInvoices(spot.rows.map((row, index) => index === 0 ? { ...row, values: row.values.map((cell, cellIndex) => cellIndex === column ? value : cell) } : row)) }));
  const persist = async (nextSpots: SpotInvoice[]) => {
    if (!supabase || !propertyId || busy) return false;
    setBusy(true); setError('');
    try {
      const byMonth = new Map<string, Map<string, SpotInvoice>>();
      for (const spot of nextSpots) {
        const sourceMonth = sourceMonthBySpotId[spot.id];
        if (!sourceMonth) throw new Error('スポット請求の保存元が見つかりません。再読み込みしてください。');
        if (!byMonth.has(sourceMonth)) byMonth.set(sourceMonth, new Map());
        byMonth.get(sourceMonth)!.set(spot.id, spot);
      }
      for (const [sourceMonth, updates] of byMonth) {
        const year = Number(sourceMonth.slice(0, 4));
        const month = Number(sourceMonth.slice(5, 7));
        const latest = (await loadSavedInvoiceSheet(supabase, propertyId, year, month))?.sheet;
        if (!latest || [...updates.keys()].some((id) => !(latest.spotInvoices ?? []).some((spot) => spot.id === id)))
          throw new Error('スポット請求が更新されています。再読み込みしてください。');
        const next = { ...latest, spotInvoices: (latest.spotInvoices ?? []).map((spot) => updates.get(spot.id) ?? spot) };
        await saveInvoiceSheet(supabase, propertyId, year, month, next);
      }
      setSpots(nextSpots); setDirty(false); return true;
    } catch (reason) { setError(reason instanceof Error ? reason.message : '保存できませんでした。'); return false; }
    finally { setBusy(false); }
  };
  useEffect(() => {
    if (!dirty || busy || loading) return;
    const timer = window.setTimeout(() => { void persist(spots); }, 500);
    return () => window.clearTimeout(timer);
  }, [dirty, busy, loading, spots]);
  const startReissue = async (spot: SpotInvoice) => {
    if (dirty || !supabase || approvalPending) return;
    try {
      await assertRevenuePostingReleased(supabase, propertyId, 'spot', spot.id);
      const next = spots.map((item) => item.id === spot.id ? beginSpotReissue(item) : item);
      if (await persist(next)) setNotice('再発行の編集を開始しました。');
    } catch (reason) { setError(reason instanceof Error ? reason.message : '再発行を開始できませんでした。'); }
  };
  const submitApproval = async () => {
    if (!supabase || busy || dirty || approvalPending) return;
    const drafts = spots.filter((spot) => spot.state !== 'issued' && spot.rows.some((row) => selectedRowIds.has(row.id)));
    if (!drafts.length) { setApprovalError('承認申請できる請求書がありません。'); return; }
    if (drafts.some((spot) => !spot.rows[0]?.values[1] || !spot.rows[0]?.values[4] || spot.rows.some((row) => selectedRowIds.has(row.id) && !row.values[11]?.trim()))) {
      setApprovalError('発行先コード・入金期限・明細項目を確認してください。'); return;
    }
    try {
      const issueDate = checkedInvoiceIssueDate(plannedIssueDate, calendarYear, period.month);
      const sourceIds = new Map<string, string[]>();
      const splits = new Map<string, { originalId: string; selected: SpotInvoice; remaining: SpotInvoice }[]>();
      for (const spot of drafts) {
        const sourceMonth = sourceMonthBySpotId[spot.id];
        if (!sourceMonth) throw new Error('スポット請求の保存元が見つかりません。再読み込みしてください。');
        const parts = selectedSpotRows(spot, selectedRowIds);
        if (!parts.selected) continue;
        if (parts.remaining) {
          const selected = { ...parts.selected, id: crypto.randomUUID(), rows: parts.selected.rows.map((row) => ({ ...row, invoiceKey: '' })) };
          selected.rows = selected.rows.map((row) => ({ ...row, invoiceKey: selected.id }));
          splits.set(sourceMonth, [...(splits.get(sourceMonth) ?? []), { originalId: spot.id, selected, remaining: parts.remaining }]);
          sourceIds.set(sourceMonth, [...(sourceIds.get(sourceMonth) ?? []), selected.id]);
        } else sourceIds.set(sourceMonth, [...(sourceIds.get(sourceMonth) ?? []), spot.id]);
      }
      setBusy(true); setApprovalError('');
      for (const [sourceMonth, changes] of splits) {
        const latest = (await loadSavedInvoiceSheet(supabase, propertyId, Number(sourceMonth.slice(0, 4)), Number(sourceMonth.slice(5, 7))))?.sheet;
        if (!latest) throw new Error('保存元が見つかりません。');
        const nextSpots = [...(latest.spotInvoices ?? [])];
        for (const change of changes) {
          const index = nextSpots.findIndex((spot) => spot.id === change.originalId && spot.state !== 'issued');
          if (index < 0) throw new Error('選択したスポット請求書が更新されています。');
          nextSpots.splice(index, 1, change.remaining, change.selected);
        }
        await saveInvoiceSheet(supabase, propertyId, Number(sourceMonth.slice(0, 4)), Number(sourceMonth.slice(5, 7)), { ...latest, spotInvoices: nextSpots });
      }
      const { error: submitError } = await supabase.rpc('submit_spot_invoice_approval', {
        p_asset_id: propertyId, p_billing_month: issueMonth, p_issue_date: issueDate.replace(/\//g, '-'),
        p_sources: [...sourceIds].map(([source_month, spot_ids]) => ({ source_month, spot_ids })),
      });
      if (submitError) throw submitError;
      setConfirmOpen(false); setNotice(`${drafts.length}件のスポット請求書を承認申請しました。`);
      setSelectedRowIds(new Set()); setRefreshToken((current) => current + 1);
      setApprovalRequest({ status: 'open', source_payload: { sources: [...sourceIds].map(([, spot_ids]) => ({ spot_ids })) } });
    } catch (reason) { setApprovalError(reason instanceof Error ? reason.message : '承認申請できませんでした。'); setRefreshToken((current) => current + 1); }
    finally { setBusy(false); }
  };
  const downloadApprovedCsv = async (selected?: SpotInvoice[]) => {
    if (!supabase || (!selected && approvalRequest?.status !== 'applied')) return;
    try {
      const approvedIds = new Set((approvalRequest?.source_payload.sources ?? []).flatMap((source) => source.spot_ids));
      const approved = selected ?? spots.filter((spot) => approvedIds.has(spot.id) && spot.state === 'issued' && spot.postingMonth === issueMonth);
      if (!approved.length) throw new Error('承認済みのスポット請求書を再読み込みしてください。');
      if (approved.some((spot) => spot.state !== 'issued' || spot.postingMonth !== issueMonth)) throw new Error('確定済みの請求書だけCSVに出力できます。');
      const rows = approved.map(consolidateGarageCertificateRows).flatMap((spot, index) => spot.rows.map((row, rowIndex) => rowIndex === 0 ? { ...row, values: row.values.map((value, column) => column === 0 ? String(index + 1) : value) } : row));
      const csv = buildBtobInvoiceCsv(rows);
      const encoded = Encoding.convert(Encoding.stringToCode(csv), { to: 'SJIS', from: 'UNICODE', type: 'array', fallback: 'error' });
      const issuedAt = approved[0].issuedAt ?? new Date().toISOString();
      await markDepositInvoicesIssued(supabase, approved.map((spot) => spot.id), issuedAt);
      await markGuaranteeInvoicesIssued(supabase, approved.map((spot) => spot.id), issuedAt);
      const url = URL.createObjectURL(new Blob([new Uint8Array(encoded)], { type: 'text/csv;charset=shift_jis' })); const link = document.createElement('a');
      link.href = url; link.download = `BtoB請求書_スポット_${propertyName.replace(/[\\/:*?"<>|]/g, '_')}_${issueMonth.slice(0, 7)}_${approved.length === 1 ? approved[0].id.slice(0, 8) : 'all'}.csv`;
      document.body.appendChild(link); link.click(); link.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice(`${approved.length}件の承認済みスポット請求書をCSVに出力しました。`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'CSVを出力できませんでした。'); }
  };
  const transferToMonthly = async () => {
    if (!supabase || busy || dirty || approvalPending || !/^\d{4}-\d{2}$/.test(transferMonth)) return;
    const selected = spots.filter((spot) => spot.state !== 'issued' && spot.rows.some((row) => selectedRowIds.has(row.id)));
    if (!selected.length) return;
    setBusy(true); setError('');
    try {
      const targetMonth = `${transferMonth}-01`;
      const months = [...new Set([targetMonth, ...selected.map((spot) => sourceMonthBySpotId[spot.id])])];
      if (months.some((month) => !month)) throw new Error('移動元の請求書が見つかりません。');
      const original = new Map<string, InvoiceSheet | null>();
      const working = new Map<string, InvoiceSheet>();
      for (const month of months) {
        const { data, error: readError } = await supabase.from('tenant_invoice_sheet').select('sheet').eq('asset_id', propertyId).eq('billing_month', month).maybeSingle();
        if (readError) throw readError;
        const sheet = data?.sheet as InvoiceSheet | undefined;
        original.set(month, sheet ?? null);
        if (sheet) working.set(month, structuredClone(sheet));
      }
      if (!working.has(targetMonth)) working.set(targetMonth, structuredClone((await buildInvoiceSheet(supabase, propertyId, propertyName, Number(transferMonth.slice(0, 4)), Number(transferMonth.slice(5, 7)))).sheet));
      const target = working.get(targetMonth)!;
      for (const spot of selected) {
        const sourceMonth = sourceMonthBySpotId[spot.id];
        if (targetMonth < sourceMonth) throw new Error('スポット請求を登録前の月へ移すことはできません。');
        const source = working.get(sourceMonth);
        const index = source?.spotInvoices?.findIndex((item) => item.id === spot.id && item.state !== 'issued') ?? -1;
        if (!source || index < 0) throw new Error('移動元のスポット請求が更新されています。再読み込みしてください。');
        const originalSpot = source.spotInvoices![index];
        const parts = selectedSpotRows(originalSpot, selectedRowIds);
        if (!parts.selected) continue;
        if (parts.remaining) source.spotInvoices!.splice(index, 1, parts.remaining);
        else source.spotInvoices!.splice(index, 1);
        const targetKey = transferTargets[spot.id] || '__new__';
        const existing = targetKey === '__new__' ? null : target.rows.find((row) => row.invoiceKey === targetKey);
        if (targetKey !== '__new__' && (!existing || existing.values[1] !== originalSpot.rows[0]?.values[1] || target.invoiceStatuses?.[targetKey]?.state === 'issued')) throw new Error('移動先の請求書を確認できません。再選択してください。');
        const invoiceKey = existing?.invoiceKey ?? crypto.randomUUID();
        const invoiceNumber = String(Math.max(0, ...target.rows.map((row) => Number(row.values[0]) || 0)) + 1);
        const duePattern = duePatterns.find((pattern) => pattern.billing_due_date_pattern_id === duePatternBySpotId[spot.id]);
        const targetDueDate = duePattern ? termsDueDate(Number(transferMonth.slice(0, 4)), Number(transferMonth.slice(5, 7)), { due_month_offset: duePattern.month_offset, due_day_of_month: duePattern.day_of_month, due_holiday_adjustment: duePattern.holiday_adjustment }) : parts.selected.rows[0]?.values[4] ?? '';
        const moved = parts.selected.rows.map((row, rowIndex) => ({ ...row, invoiceKey, sourceSpotId: spot.id,
          values: row.values.map((value, column) => existing && column <= 9 ? '' : !existing && rowIndex === 0 && column === 0 ? invoiceNumber : !existing && rowIndex === 0 && column === 4 ? targetDueDate : value) }));
        if (target.rows.some((row) => moved.some((item) => item.id === row.id))) throw new Error('選択した明細は既に月次発行に含まれています。');
        const lastIndex = existing ? target.rows.reduce((found, row, position) => row.invoiceKey === invoiceKey ? position : found, -1) : target.rows.length - 1;
        target.rows.splice(lastIndex + 1, 0, ...moved);
        target.rows = recalcInvoices(target.rows);
      }
      const updates = months.map((month) => ({ billing_month: month, previous_sheet: original.get(month), next_sheet: working.get(month) }));
      const { error: transferError } = await supabase.rpc('save_invoice_sheets_atomically', { p_asset_id: propertyId, p_updates: updates });
      if (transferError) throw transferError;
      setTransferOpen(false); setSelectedRowIds(new Set()); setRefreshToken((current) => current + 1);
      setNotice(`${selectedRowIds.size}行を${Number(transferMonth.slice(0, 4))}年${Number(transferMonth.slice(5, 7))}月分の月次発行に加えました。`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : '月次発行に加えられませんでした。'); }
    finally { setBusy(false); }
  };
  const addLine = (spotId: string) => updateSpot(spotId, (spot) => { const values = emptyValues(); values[18] = '課税'; values[15] = '0'; return { ...spot, rows: [...spot.rows, { ...spot.rows[0], id: `${spot.id}:manual:${crypto.randomUUID()}`, values, chargeType: '' }] }; });
  const deleteLine = (spotId: string, rowId: string) => updateSpot(spotId, (spot) => ({ ...spot, rows: recalcInvoices(spot.rows.filter((row) => row.id !== rowId)) }));
  const updateItem = (spotId: string, rowId: string, name: string) => updateSpot(spotId, (spot) => ({ ...spot, rows: recalcInvoices(spot.rows.map((row) => {
    if (row.id !== rowId) return row; const item = items.find((candidate) => (candidate.display_name || candidate.line_item_name) === name); const values = [...row.values]; values[11] = name;
    return { ...row, values, chargeType: item?.billing_charge_type_id ? chargeNames[item.billing_charge_type_id] ?? name : name };
  })) }));
  const cell = (spot: SpotInvoice, row: InvoiceRow, rowIndex: number, column: number) => {
    const issued = spot.state === 'issued' || approvalPending; const value = invoiceColumns.has(column) ? spot.rows[0]?.values[column] ?? '' : row.values[column];
    // 管理表由来の複数記録は表示だけを集約する。元の記録IDは承認・月次移動のため保持する。
    if (column >= 10 && row.garageCertificateRecordId && (spots.find((source) => source.id === spot.id)?.rows.filter((sourceRow) => sourceRow.garageCertificateRecordId).length ?? 0) > 1)
      return <span>{value}</span>;
    if (column === 2) return <div className="invoice-name-subject"><button type="button" className="invoice-company-name" disabled={issued} onClick={() => setEditingSubject((current) => current === spot.id ? '' : spot.id)}>{value}</button>{editingSubject === spot.id && !issued && <div className="invoice-subject-editor"><label>請求書の件名<input value={spot.rows[0]?.values[3] ?? ''} onChange={(event) => updateInvoiceValue(spot.id, 3, event.target.value)} /></label></div>}</div>;
    if (column === 10) return row.id.includes(':manual:') && !row.garageCertificateRecordId ? <select className="invoice-due-pattern" aria-label={`明細項目１ ${row.id}`} value={String(row.manualPeriodOffset ?? manualPeriodOptions.find((option) => option.label === row.values[10])?.offset ?? '')} disabled={issued} onChange={(event) => updateSpot(spot.id, (current) => ({ ...current, rows: current.rows.map((item) => item.id === row.id ? { ...item, manualPeriodOffset: event.target.value === '' ? null : Number(event.target.value), values: item.values.map((value, index) => index === 10 ? manualPeriodText(calendarYear, period.month, event.target.value === '' ? null : Number(event.target.value)) : value) } : item) }))}>{manualPeriodOptions.map((option) => <option key={option.label} value={option.offset ?? ''}>{manualPeriodText(calendarYear, period.month, option.offset)}</option>)}</select> : <input aria-label={`明細項目１ ${row.id}`} value={row.values[10]} disabled={issued} onChange={(event) => updateRow(spot.id, row.id, 10, event.target.value)} />;
    if (column === 11) return <div className="invoice-line-cell"><input aria-label={`明細項目２ ${row.id}`} value={row.values[11]} list={`spot-line-items-${spot.id}`} disabled={issued} onChange={(event) => updateItem(spot.id, row.id, event.target.value)} />{!row.depositId && !row.guaranteeFeeId && spot.rows.length > 1 && <button type="button" className="invoice-line-delete-button" disabled={issued} onClick={() => deleteLine(spot.id, row.id)}>削除</button>}</div>;
    if (column === 18) return <select className="invoice-due-pattern" aria-label={`税区分 ${row.id}`} value={row.values[18]} disabled={issued} onChange={(event) => updateRow(spot.id, row.id, column, event.target.value)}>{taxCategories.map((category) => <option key={category}>{category}</option>)}</select>;
    if (column === 20) return <button type="button" className="invoice-line-note-button" aria-label={`${row.values[11]}の備考を編集`} title="備考を編集" disabled={issued} onClick={() => { setLineNoteTarget({ spotId: spot.id, rowId: row.id }); setLineNoteDraft(row.values[20]); }}>{row.values[20]}</button>;
    const onChange = (next: string) => invoiceColumns.has(column) ? updateInvoiceValue(spot.id, column, next) : updateRow(spot.id, row.id, column, next);
    return <input value={value} readOnly={calculatedColumns.has(column)} disabled={issued} onChange={(event) => onChange(event.target.value)} aria-label={`${csvHeaders[column]} ${spot.id} ${rowIndex + 1}`} />;
  };

  const editableSpots = spots.filter((spot) => spot.state !== 'issued');
  const approvedSpots = spots.filter((spot) => spot.state === 'issued' && spot.postingMonth === issueMonth);
  const selectedDrafts = editableSpots.filter((spot) => spot.rows.some((row) => selectedRowIds.has(row.id)));
  const individualDueSpots = spots.filter((spot) => !duePatternBySpotId[spot.id]);
  const visibleColumns = columns.filter((column) => amountColumnVisibility || (column !== 5 && column !== 6 && column !== 7));
  const tableWidth = 36 + 124 + visibleColumns.reduce<number>((sum, column) => sum + columnWidths[column], 0);
  return <section className="invoice-creation-page spot-monthly-layout"><InvoiceCreationHeader modeButtons={modeButtons}
    dueDates={duePatterns.length || individualDueSpots.length ? <ul>{duePatterns.map((pattern) => { const group = spots.filter((spot) => duePatternBySpotId[spot.id] === pattern.billing_due_date_pattern_id); return <li key={pattern.billing_due_date_pattern_id}><span title={duePatternLabel(pattern)}>{duePatternMark(pattern)}</span><input value={group[0]?.rows[0]?.values[4] ?? ''} disabled={approvalPending || !group.some((spot) => spot.state !== 'issued')} placeholder="YYYY/M/D" aria-label={`入金期限 ${duePatternLabel(pattern)}`} onChange={(event) => group.filter((spot) => spot.state !== 'issued').forEach((spot) => updateInvoiceValue(spot.id, 4, event.target.value))} /></li>; })}{individualDueSpots.map((spot) => <li key={spot.id}><span title={spot.rows[0]?.values[2] ?? ''}>個別</span><input value={spot.rows[0]?.values[4] ?? ''} disabled={approvalPending || spot.state === 'issued'} placeholder="YYYY/M/D" aria-label={`入金期限 ${spot.rows[0]?.values[2] ?? spot.id}`} onChange={(event) => updateInvoiceValue(spot.id, 4, event.target.value)} /></li>)}</ul> : <p>契約情報の請求条件で設定してください</p>}
    actions={<><button type="button" className="secondary-button" disabled={!editableSpots.length || approvalPending} onClick={() => { setNoteSpotId(editableSpots[0].id); setNoteDraft(editableSpots[0].rows[0]?.values[9] ?? ''); }}>請求書備考</button><button type="button" className="secondary-button" disabled={!editableSpots.length || approvalPending} onClick={() => setLineSpotId(editableSpots[0].id)}>行を追加</button>{selectedDrafts.length > 0 && <><button type="button" className="secondary-button" disabled={loading || busy || dirty || approvalPending} onClick={() => { setTransferMonth(issueMonth.slice(0, 7)); setTransferTargets({}); setTransferOpen(true); }}>月次発行に加える</button><button type="button" className="primary-button" disabled={loading || busy || dirty || approvalPending || !invoiceSettingsReady} onClick={() => { setPlannedIssueDate(adjustedInvoiceIssueDate(calendarYear, period.month, invoiceIssueDay, invoiceIssueMonthOffset)); setConfirmOpen(true); setApprovalError(''); }}>承認申請</button></>}{!selectedDrafts.length && !editableSpots.length && approvedSpots.length > 0 && approvalRequest?.status === 'applied' && <button type="button" className="primary-button" disabled={busy} onClick={() => void downloadApprovedCsv()}>承認済みCSV出力</button>}</>} />
    {error && <p className="invoice-creation-notice invoice-creation-error">{error}</p>}{notice && <p className="invoice-creation-notice">{notice}</p>}
    {noteSpotId && <div className="invoice-row-modal-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget) setNoteSpotId(''); }}><div className="invoice-row-modal" role="dialog" aria-modal="true" aria-label="請求書備考"><header><h3>請求書備考</h3><button type="button" aria-label="閉じる" onClick={() => setNoteSpotId('')}>×</button></header><div className="invoice-row-modal-fields"><label className="invoice-row-modal-wide">対象請求書<select value={noteSpotId} onChange={(event) => { setNoteSpotId(event.target.value); setNoteDraft(spots.find((spot) => spot.id === event.target.value)?.rows[0]?.values[9] ?? ''); }}>{editableSpots.map((spot) => <option key={spot.id} value={spot.id}>{spot.rows[0]?.values[2]}（{spot.rows[0]?.values[1]}）</option>)}</select></label><label className="invoice-row-modal-wide">備考<textarea rows={4} value={noteDraft} onChange={(event) => setNoteDraft(event.target.value)} /></label></div><footer><button type="button" className="secondary-button" onClick={() => setNoteSpotId('')}>キャンセル</button><button type="button" className="primary-button" onClick={() => { updateInvoiceValue(noteSpotId, 9, noteDraft); setNoteSpotId(''); }}>保存</button></footer></div></div>}
    {lineSpotId && <div className="invoice-row-modal-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget) setLineSpotId(''); }}><div className="invoice-row-modal" role="dialog" aria-modal="true" aria-label="明細行を追加"><header><h3>明細行を追加</h3><button type="button" aria-label="閉じる" onClick={() => setLineSpotId('')}>×</button></header><div className="invoice-row-modal-fields"><label className="invoice-row-modal-wide">追加先の請求書<select value={lineSpotId} onChange={(event) => setLineSpotId(event.target.value)}>{editableSpots.map((spot) => <option key={spot.id} value={spot.id}>{spot.rows[0]?.values[2]}（{spot.rows[0]?.values[1]}）</option>)}</select></label></div><footer><button type="button" className="secondary-button" onClick={() => setLineSpotId('')}>キャンセル</button><button type="button" className="primary-button" onClick={() => { addLine(lineSpotId); setLineSpotId(''); }}>行を追加</button></footer></div></div>}
    {lineNoteTarget && <div className="invoice-row-modal-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget) setLineNoteTarget(null); }}><div className="invoice-row-modal" role="dialog" aria-modal="true" aria-label="明細の備考"><header><h3>明細の備考</h3><button type="button" aria-label="閉じる" onClick={() => setLineNoteTarget(null)}>×</button></header><div className="invoice-row-modal-fields"><label className="invoice-row-modal-wide">備考<textarea rows={4} value={lineNoteDraft} onChange={(event) => setLineNoteDraft(event.target.value)} /></label></div><footer><button type="button" className="secondary-button" onClick={() => setLineNoteTarget(null)}>キャンセル</button><button type="button" className="primary-button" onClick={() => { updateRow(lineNoteTarget.spotId, lineNoteTarget.rowId, 20, lineNoteDraft); setLineNoteTarget(null); }}>保存</button></footer></div></div>}
    {transferOpen && <div className="invoice-row-modal-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget && !busy) setTransferOpen(false); }}><div className="invoice-row-modal" role="dialog" aria-modal="true" aria-label="月次発行に加える"><header><h3>月次発行に加える</h3><button type="button" aria-label="閉じる" disabled={busy} onClick={() => setTransferOpen(false)}>×</button></header><div className="invoice-row-modal-fields"><label className="invoice-row-modal-wide">何月分に加えますか<input type="month" value={transferMonth} onChange={(event) => { setTransferMonth(event.target.value); setTransferTargets({}); }} /></label>{selectedDrafts.map((spot) => { const code = spot.rows[0]?.values[1] ?? ''; const matches = targetInvoices.filter((row) => row.values[1] === code); return <label key={spot.id} className="invoice-row-modal-wide">{spot.rows[0]?.values[2]}（{code}、選択{spot.rows.filter((row) => selectedRowIds.has(row.id)).length}行）の移動先<select value={transferTargets[spot.id] ?? '__new__'} disabled={transferLoading} onChange={(event) => setTransferTargets((current) => ({ ...current, [spot.id]: event.target.value }))}><option value="__new__">別の請求書として加える</option>{matches.map((row) => <option key={row.invoiceKey} value={row.invoiceKey}>既存の請求書 {row.values[0]}：{row.values[2]}（{row.values[3]}）</option>)}</select></label>; })}</div><footer><button type="button" className="secondary-button" disabled={busy} onClick={() => setTransferOpen(false)}>キャンセル</button><button type="button" className="primary-button" disabled={busy || transferLoading || !selectedDrafts.length || !transferMonth} onClick={() => void transferToMonthly()}>{busy ? '移動中…' : '月次発行に加える'}</button></footer></div></div>}
    {confirmOpen && <div className="invoice-row-modal-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget && !busy) setConfirmOpen(false); }}><div className="invoice-row-modal" role="dialog" aria-modal="true" aria-label="請求書を承認申請"><header><h3>請求書を承認申請</h3><button type="button" aria-label="閉じる" disabled={busy} onClick={() => setConfirmOpen(false)}>×</button></header><div className="invoice-row-modal-fields"><label className="invoice-row-modal-wide">請求書発行予定日<input type="date" value={plannedIssueDate} onChange={(event) => setPlannedIssueDate(event.target.value)} /></label><div className="invoice-row-modal-wide invoice-approval-flow"><strong>承認フロー</strong><ol><li><span className="invoice-approval-step">1</span><div><b>作成者</b><span>あなた・承認申請</span></div></li><li><span className="invoice-approval-step">2</span><div><b>ビル担当承認者</b><span>{firstReviewerName}</span></div></li><li><span className="invoice-approval-step">3</span><div><b>総務経理部上長</b><span>井上泰吾</span></div></li></ol>{approvalError && <p className="invoice-creation-notice invoice-creation-error" role="alert">{approvalError}</p>}<p className="invoice-approval-caution">この承認が完了した後、BtoBプラットフォームでも承認依頼を出してください。</p></div></div><footer><button type="button" className="secondary-button" disabled={busy} onClick={() => setConfirmOpen(false)}>キャンセル</button><button type="button" className="primary-button" disabled={busy || !plannedIssueDate || !invoiceSettingsReady} onClick={() => void submitApproval()}>{busy ? '申請中…' : '承認を申請'}</button></footer></div></div>}
    {spots.map((spot) => <datalist key={spot.id} id={`spot-line-items-${spot.id}`}>{items.map((item, index) => <option key={`${item.line_item_name}:${index}`} value={item.display_name || item.line_item_name} />)}</datalist>)}
    <div className="invoice-creation-table-wrap invoice-csv-table-wrap"><table className="invoice-csv-table" style={{ width: tableWidth }}><colgroup><col className="invoice-drag-column" />{visibleColumns.map((column) => <col key={column} style={{ width: columnWidths[column] }} />)}<col className="invoice-status-column" /></colgroup><thead><tr className="invoice-total-row" ref={totalRowRef}><th />{visibleColumns.map((column) => <th key={`total-${column}`} className={cellClass(column)}>{column === visibleColumns[0] ? <><span className="invoice-total-label">表示中合計</span><label className="invoice-total-visibility"><input type="checkbox" checked={amountColumnVisibility} onChange={(event) => setAmountColumnVisibility(event.target.checked)} />請求書ごとの合計を表示</label>{busy && <span className="invoice-total-saving">自動保存中…</span>}</> : column === 5 ? <strong>{totals.subtotal.toLocaleString('ja-JP')}</strong> : column === 6 ? <strong>{totals.tax.toLocaleString('ja-JP')}</strong> : column === 7 ? <strong>{totals.total.toLocaleString('ja-JP')}</strong> : column === 12 ? <strong>{totals.quantity.toLocaleString('ja-JP')}</strong> : column === 15 ? <strong>{totals.amount.toLocaleString('ja-JP')}</strong> : null}</th>)}<th className="invoice-status-heading" /></tr><tr><th style={{ top: totalRowHeight }} aria-label="並べ替え" />{visibleColumns.map((column) => <th key={column} style={{ top: totalRowHeight }}>{headerLabel(column)}<button type="button" className="invoice-column-resizer" aria-label={`${screenHeaders[column]}の列幅を変更`} onPointerDown={(event) => { const startX = event.clientX; const startWidth = columnWidths[column]; const move = (next: PointerEvent) => setColumnWidths((current) => ({ ...current, [column]: Math.max(44, startWidth + next.clientX - startX) })); const end = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', end); setColumnWidths((current) => { localStorage.setItem(columnWidthStorageKey, JSON.stringify(current)); return current; }); }; window.addEventListener('pointermove', move); window.addEventListener('pointerup', end); }} /></th>)}<th className="invoice-status-heading" style={{ top: totalRowHeight }}>発行状態</th></tr></thead><tbody>
      {loading ? <tr><td colSpan={visibleColumns.length + 2} className="invoice-creation-empty">読み込み中…</td></tr> : !spots.length ? <tr><td colSpan={visibleColumns.length + 2} className="invoice-creation-empty">スポット請求書はありません。</td></tr> : displaySpots.flatMap((spot) => spot.rows.map((row, rowIndex) => <tr key={row.id} className={`${rowIndex === 0 ? 'invoice-start-row' : 'invoice-continuation-row'} ${spot.state === 'issued' ? 'invoice-issued-row' : ''}`}><td className="invoice-drag-cell"><input type="checkbox" className="spot-row-checkbox" aria-label={`${row.values[11] || spot.rows[0]?.values[2]}を選択`} checked={(row.garageCertificateRecordId ? spots.find((source) => source.id === spot.id)?.rows.filter((sourceRow) => sourceRow.garageCertificateRecordId).every((sourceRow) => selectedRowIds.has(sourceRow.id)) : selectedRowIds.has(row.id)) ?? false} disabled={spot.state === 'issued' || approvalPending || busy} onChange={(event) => setSelectedRowIds((current) => { const next = new Set(current); const ids = row.garageCertificateRecordId ? (spots.find((source) => source.id === spot.id)?.rows.filter((sourceRow) => sourceRow.garageCertificateRecordId).map((sourceRow) => sourceRow.id) ?? [row.id]) : [row.id]; ids.forEach((id) => event.target.checked ? next.add(id) : next.delete(id)); return next; })} /></td>{visibleColumns.map((column) => <td key={`${row.id}:${column}`} className={cellClass(column)}>{invoiceColumns.has(column) && rowIndex > 0 ? null : cell(spot, row, rowIndex, column)}</td>)}{rowIndex === 0 && <td className="invoice-status-cell" rowSpan={spot.rows.length}><div className="invoice-issue-state"><span>{spot.state === 'issued' ? `${spot.postingMonth.slice(0, 7)} 請求済み` : spot.state === 'reissuing' ? '再発行編集中' : '未確定'}</span>{spot.state === 'issued' && <><button type="button" disabled={busy || dirty} onClick={() => void downloadApprovedCsv([spot])}>CSVを出力</button><button type="button" disabled={busy || dirty || approvalPending} onClick={() => void startReissue(spot)}>再発行</button></>}</div></td>}</tr>))}
    </tbody></table></div>
  </section>;
}
