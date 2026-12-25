import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import Encoding from 'encoding-japanese';
import { supabase } from './lib/supabase';
import type { BillingPeriod } from './TenantBillingControls';
import { annualRecognitionRows, previousAnnualRecognitionRows, buildInvoiceSheet, loadSavedInvoiceSheet, resolveCrossAssetRows, saveInvoiceSheet, type InvoiceRow, type InvoiceSheet } from './utils/invoiceSheet';
import { buildRevenueEntries, consolidateRevenueRows, renderRevenueCsv, type JournalEntry, type PostingSource, type RevenueAccount, type RevenueStatementOrder } from './utils/revenuePostingCsv';
import type { BillingTerms } from './utils/billingDates';
import './RevenuePostingPanel.css';

type Candidate = PostingSource & { label: string };
type Confirmed = { id: string; source_kind: string; source_key: string; billing_month: string; confirmed_at: string; version: number; released_at: string | null; invoice_snapshot: { label?: string } | null };
type ContractPeriod = Pick<BillingTerms, 'period_month_offset' | 'is_annual_billing' | 'annual_billing_month' | 'annual_start_offset' | 'recognize_on_invoice'>;
type RentRollContract = { tenant_id: string | null; lease_contract_id: string | null };
const keyOf = (source: { sourceKind: string; sourceKey: string }) => `${source.sourceKind}:${source.sourceKey}`;
const issuedOn = (timestamp: string | undefined) => timestamp && !Number.isNaN(Date.parse(timestamp)) ? new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(timestamp)) : '';
const download = (bytes: number[], fileName: string) => {
  const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'text/csv;charset=shift_jis' }));
  const anchor = document.createElement('a'); anchor.href = url; anchor.download = fileName;
  document.body.appendChild(anchor); anchor.click(); anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
};
const encode = (csv: string) => Encoding.convert(Encoding.stringToCode(csv), { to: 'SJIS', from: 'UNICODE', type: 'array', fallback: 'error' }) as number[];
const errorMessage = (reason: unknown, fallback: string) => {
  if (reason && typeof reason === 'object' && 'message' in reason && typeof reason.message === 'string') return reason.message;
  return typeof reason === 'string' && reason ? reason : fallback;
};

export function RevenuePostingPanel({ propertyId, propertyName, period, statementOrder }: { propertyId: string; propertyName: string; period: BillingPeriod; statementOrder: RevenueStatementOrder[] }) {
  const year = period.fiscalYear + (period.month <= 3 ? 1 : 0);
  const billingMonth = `${year}-${String(period.month).padStart(2, '0')}-01`;
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [confirmed, setConfirmed] = useState<Confirmed[]>([]);
  const [accounts, setAccounts] = useState<RevenueAccount[]>([]);
  const [dueEntries, setDueEntries] = useState<JournalEntry[]>([]);
  const [zeroConfirmed, setZeroConfirmed] = useState(false);
  const [zeroEligible, setZeroEligible] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const load = async () => {
    if (!supabase || !propertyId) return;
    const client = supabase;
    setLoading(true); setError(''); setZeroEligible(false); setZeroConfirmed(false);
    try {
      const previousMonthEnd = new Date(Date.UTC(year, period.month - 1, 0)).toISOString().slice(0, 10);
      const nextMonthEnd = new Date(Date.UTC(year, period.month + 1, 0)).toISOString().slice(0, 10);
      const [saved, allSheets, asset, types, sources, dueResult, currentContracts, previousContracts, nextContracts, zeroResult] = await Promise.all([
        loadSavedInvoiceSheet(client, propertyId, year, period.month),
        client.from('tenant_invoice_sheet').select('sheet,billing_month').eq('asset_id', propertyId).order('billing_month', { ascending: false }),
        client.from('asset_master').select('asset_code').eq('asset_id', propertyId).single(),
        client.from('billing_charge_type').select('charge_type_name,is_fixed_charge,revenue_account_code,revenue_subaccount_code').eq('is_active', true),
        client.from('revenue_posting_source').select('id,source_kind,source_key,billing_month,confirmed_at,version,released_at,invoice_snapshot').eq('asset_id', propertyId).eq('billing_month', billingMonth).order('confirmed_at', { ascending: false }),
        client.rpc('list_due_revenue_posting_entries', { p_asset_id: propertyId, p_billing_month: billingMonth }),
        client.rpc('rent_roll_list_with_terms_at_date', { p_property_id: propertyId, p_as_of_date: billingMonth }),
        client.rpc('rent_roll_list_with_terms_at_date', { p_property_id: propertyId, p_as_of_date: previousMonthEnd }),
        client.rpc('rent_roll_list_with_terms_at_date', { p_property_id: propertyId, p_as_of_date: nextMonthEnd }),
        client.from('tenant_zero_amount_statement_confirmation').select('asset_id').eq('asset_id', propertyId).eq('billing_month', billingMonth).maybeSingle(),
      ]);
      if (allSheets.error || asset.error || types.error || sources.error || dueResult.error || currentContracts.error || previousContracts.error || nextContracts.error || zeroResult.error) throw new Error(allSheets.error?.message ?? asset.error?.message ?? types.error?.message ?? sources.error?.message ?? dueResult.error?.message ?? currentContracts.error?.message ?? previousContracts.error?.message ?? nextContracts.error?.message ?? zeroResult.error?.message ?? '読み込みに失敗しました。');
      setZeroConfirmed(Boolean(zeroResult.data));
      const contractIdsByTenant = new Map<string, Set<string>>();
      const currentContractRows = (currentContracts.data ?? []) as RentRollContract[];
      for (const row of [...currentContractRows, ...(previousContracts.data ?? []), ...(nextContracts.data ?? [])] as RentRollContract[]) {
        if (!row.tenant_id || !row.lease_contract_id) continue;
        if (contractIdsByTenant.has(row.tenant_id) && !currentContractRows.some((current) => current.tenant_id === row.tenant_id && current.lease_contract_id === row.lease_contract_id)) continue;
        const ids = contractIdsByTenant.get(row.tenant_id) ?? new Set<string>(); ids.add(row.lease_contract_id); contractIdsByTenant.set(row.tenant_id, ids);
      }
      const contractIds = [...new Set([...contractIdsByTenant.values()].flatMap((ids) => [...ids]))];
      const termsResult = contractIds.length ? await client.from('lease_contract').select('lease_contract_id,period_month_offset,is_annual_billing,annual_billing_month,annual_start_offset,recognize_on_invoice').in('lease_contract_id', contractIds) : { data: [], error: null };
      if (termsResult.error) throw new Error(`契約の請求期間を読み込めませんでした: ${termsResult.error.message}`);
      const termsById = new Map((termsResult.data as Array<ContractPeriod & { lease_contract_id: string }>).map((row) => [row.lease_contract_id, row]));
      const contractPeriodFor = (tenantId: string, invoiceRows: InvoiceRow[]): ContractPeriod | undefined => {
        const annual = invoiceRows.some((row) => row.annualBilling);
        const terms = [...(contractIdsByTenant.get(tenantId) ?? [])].map((id) => termsById.get(id)).filter((row): row is ContractPeriod & { lease_contract_id: string } => row !== undefined && row.is_annual_billing === annual);
        if (new Set(terms.map((row) => JSON.stringify([row.period_month_offset, row.is_annual_billing, row.annual_billing_month, row.annual_start_offset, row.recognize_on_invoice]))).size > 1) throw new Error('同じテナントの契約に異なる請求期間または売上計上設定があります。契約情報を確認してください。');
        return terms[0];
      };
      const active = ((sources.data ?? []) as Confirmed[]).filter((row) => !row.released_at);
      const activeKeys = new Set(active.map((row) => `${row.source_kind}:${row.source_key}`));
      const propertyCode = String(asset.data?.asset_code ?? '');
      const next: Candidate[] = [];
      {
        const sheet = saved?.sheet ?? (await buildInvoiceSheet(client, propertyId, propertyName, year, period.month)).sheet;
        setZeroEligible(sheet.rows.every((row) => Number(row.values[15].replace(/,/g, '')) === 0));
        const physicalRows = await resolveCrossAssetRows(client, propertyId, year, period.month, sheet.rows);
        let annualSourceSheet = sheet;
        if (saved) try { annualSourceSheet = (await buildInvoiceSheet(client, propertyId, propertyName, year, period.month)).sheet; } catch { /* 保存済み請求書は引き続き表示する。 */ }
        const annualMetadata = new Map(annualSourceSheet.rows.filter((row) => row.annualBilling?.billedMonth).map((row) => [`${row.invoiceKey}:${row.chargeType}`, row.annualBilling!]));
        for (const row of physicalRows) if (row.annualBilling) row.annualBilling = { ...row.annualBilling, ...annualMetadata.get(`${row.invoiceKey}:${row.chargeType}`) };
        const linkedAssetIds = [...new Set(sheet.rows.map((row) => row.billedByAssetId).filter((id): id is string => Boolean(id)))];
        const linkedSheets = await Promise.all(linkedAssetIds.map((id) => loadSavedInvoiceSheet(client, id, year, period.month)));
        const issuedCrossContracts = new Map<string, string>();
        for (const linked of linkedSheets) if (linked) for (const row of linked.sheet.rows) {
          if (row.sourceAssetId === propertyId && row.sourceContractId && linked.sheet.invoiceStatuses?.[row.invoiceKey]?.state === 'issued') issuedCrossContracts.set(row.sourceContractId, linked.sheet.invoiceIssueDate || issuedOn(linked.sheet.invoiceStatuses[row.invoiceKey].issuedAt) || '');
        }
        const grouped = new Map<string, InvoiceRow[]>();
        for (const row of physicalRows) if ((!row.sourceAssetId || row.sourceAssetId === propertyId) && (sheet.invoiceStatuses?.[row.invoiceKey]?.state === 'issued' || (row.billedByAssetId && row.sourceContractId && issuedCrossContracts.has(row.sourceContractId)))) grouped.set(row.invoiceKey, [...(grouped.get(row.invoiceKey) ?? []), row]);
        for (const [sourceKey, rows] of grouped) next.push({ sourceKind: 'monthly', sourceKey, rows, sheet, billingMonth, issuedOn: rows[0].sourceContractId ? issuedCrossContracts.get(rows[0].sourceContractId) || sheet.invoiceIssueDate || '' : sheet.invoiceIssueDate || issuedOn(sheet.invoiceStatuses?.[sourceKey]?.issuedAt) || '', propertyCode, propertyName, contractPeriod: contractPeriodFor(rows[0].tenantId, rows), label: `${rows[0].values[1]} ${rows[0].values[2] || rows[0].tenantName}` });
        for (const recognition of annualRecognitionRows(annualSourceSheet.rows, billingMonth)) {
          const invoiceKey = recognition.key.replace(/:recognition$/, '');
          if (grouped.has(invoiceKey)) continue;
          const invoiceRows = annualSourceSheet.rows.filter((row) => row.invoiceKey === invoiceKey);
          const annualLines = invoiceRows.filter((row) => row.annualBilling?.role === 'recognition' && row.annualBilling.billedMonth && row.annualBilling.billedMonth > billingMonth);
          if (!annualLines.length) continue;
          const header = invoiceRows[0]?.values ?? [];
          const rows = annualLines.map((row, index) => index ? row : { ...row, values: row.values.map((value, column) => [1, 2].includes(column) ? header[column] || value : value) });
          next.push({ sourceKind: 'monthly', sourceKey: `annual-accrual:${invoiceKey}`, rows, sheet: annualSourceSheet, billingMonth, issuedOn: billingMonth, propertyCode, propertyName, contractPeriod: contractPeriodFor(rows[0].tenantId, rows), label: `${header[1] || ''} ${header[2] || rows[0].tenantName} 年払い計上分` });
        }
        if (annualSourceSheet.rows.some((row) => row.annualBilling?.role === 'current_month' && !row.annualBilling.recognizeOnInvoice)) {
          const previousSheet = (await loadSavedInvoiceSheet(client, propertyId, year - 1, period.month))?.sheet
            ?? (await buildInvoiceSheet(client, propertyId, propertyName, year - 1, period.month)).sheet;
          const previousRecognition = previousAnnualRecognitionRows(annualSourceSheet.rows, previousSheet.rows, billingMonth);
          if (previousRecognition.length) {
            const previousBillingMonth = `${year - 1}-${String(period.month).padStart(2, '0')}-01`;
            const previousSources = await client.from('revenue_posting_source').select('source_key').eq('asset_id', propertyId).eq('billing_month', previousBillingMonth).eq('source_kind', 'monthly').is('released_at', null).not('confirmed_at', 'is', null);
            if (previousSources.error) throw previousSources.error;
            const confirmedKeys = new Set((previousSources.data ?? []).map((row) => row.source_key));
            for (const recognition of previousRecognition) {
              const invoiceKey = recognition.key.replace(/:recognition$/, '');
              if (confirmedKeys.has(invoiceKey)) continue;
              const invoiceRows = previousSheet.rows.filter((row) => row.invoiceKey === invoiceKey);
              const annualLines = invoiceRows.filter((row) => row.annualBilling && !row.annualBilling.recognizeOnInvoice && row.annualBilling.role !== 'prepaid');
              const header = invoiceRows[0]?.values ?? [];
              const rows = annualLines.map((row, index) => ({ ...row, values: row.values.map((value, column) => column === 15 ? '0' : index === 0 && [1, 2].includes(column) ? header[column] || value : value), annualBilling: { ...row.annualBilling!, role: 'recognition' as const } }));
              if (!rows.length) continue;
              next.push({ sourceKind: 'monthly', sourceKey: `annual-prior:${invoiceKey}`, rows, sheet: previousSheet, billingMonth, issuedOn: billingMonth, propertyCode, propertyName, contractPeriod: contractPeriodFor(rows[0].tenantId, rows), label: `${header[1] || ''} ${header[2] || rows[0].tenantName} 前回年払い計上分` });
            }
          }
        }
      }
      const seenSpots = new Set<string>();
      for (const record of allSheets.data ?? []) {
        const sheet = record.sheet as InvoiceSheet;
        for (const spot of sheet.spotInvoices ?? []) {
          if (spot.postingMonth !== billingMonth || spot.state !== 'issued' || seenSpots.has(spot.id)) continue;
          seenSpots.add(spot.id);
          next.push({ sourceKind: 'spot', sourceKey: spot.id, rows: spot.rows, sheet, billingMonth, issuedOn: issuedOn(spot.issuedAt), propertyCode, propertyName, contractPeriod: contractPeriodFor(spot.rows[0]?.tenantId ?? '', spot.rows), label: `${spot.rows[0]?.values[1] ?? ''} ${spot.rows[0]?.values[2] || spot.rows[0]?.tenantName || 'スポット'}` });
        }
      }
      const due = ((dueResult.data ?? []) as Array<{ postingMonth: string; cells: string[] }>).map((entry) => ({ ...entry, immediate: false }));
      setCandidates(next.filter((source) => !activeKeys.has(keyOf(source))));
      setConfirmed((sources.data ?? []) as Confirmed[]);
      setAccounts((types.data ?? []) as RevenueAccount[]);
      setDueEntries(due);
    } catch (reason) { setError(reason instanceof Error ? reason.message : '売上計上データを読み込めませんでした。'); }
    finally { setLoading(false); }
  };
  useEffect(() => { void load(); }, [propertyId, billingMonth]);
  const exportCsv = async () => {
    if (!supabase || busy) return;
    if (confirmed.some((source) => !source.released_at)) { setError('確定済みです。再確定するには先に確定取消してください。'); return; }
    if (!candidates.length && !dueEntries.length) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const exportSources = candidates;
      const missingContract = exportSources.find((source) => source.sourceKind === 'monthly' && !source.contractPeriod);
      if (missingContract) throw new Error(`${missingContract.label}の契約情報から請求期間を取得できませんでした。`);
      const payload = exportSources.map((source) => ({ sourceKind: source.sourceKind, sourceKey: source.sourceKey, snapshot: { label: source.label, rows: source.rows, billingMonth: source.billingMonth, issuedOn: source.issuedOn, propertyCode: source.propertyCode, accounts, contractPeriod: source.contractPeriod }, entries: buildRevenueEntries(source, accounts) }));
      // Confirm encoding before committing the export so an unsupported character cannot strand a confirmed batch.
      encode(renderRevenueCsv(consolidateRevenueRows([...dueEntries, ...payload.flatMap((source) => source.entries.filter((entry) => entry.immediate))].map((entry) => entry.cells), propertyName, statementOrder).map((cells) => ({ postingMonth: '', immediate: true, cells }))));
      if (candidates.some((source) => source.sourceKind === 'monthly' && source.rows.some((row) => row.billedByAssetId))) {
        const saved = await loadSavedInvoiceSheet(supabase, propertyId, year, period.month);
        if (!saved) await saveInvoiceSheet(supabase, propertyId, year, period.month, candidates.find((source) => source.sourceKind === 'monthly')!.sheet);
      }
      const { data, error: rpcError } = await supabase.rpc('confirm_revenue_posting_export', { p_asset_id: propertyId, p_billing_month: billingMonth, p_sources: payload });
      if (rpcError) throw rpcError;
      const result = data as { batchId: string; sourceCount: number; rows: string[][] };
      const outputRows = consolidateRevenueRows(result.rows, propertyName, statementOrder);
      const csv = renderRevenueCsv(outputRows.map((cells) => ({ postingMonth: '', immediate: true, cells })));
      download(encode(csv), `★売上計上_${propertyName.replace(/[\\/:*?"<>|]/g, '_')}_${year}${String(period.month).padStart(2, '0')}.csv`);
      setNotice(`${result.sourceCount}件の請求明細を確定し、${outputRows.length}行の仕訳を出力しました。会計へ連携してください。`);
      await load();
    } catch (reason) { setError(errorMessage(reason, 'CSVを出力できませんでした。')); }
    finally { setBusy(false); }
  };
  const release = async () => {
    if (!supabase || busy || !window.confirm('請求明細の確定を取り消しますか？ 既に出力した仕訳を会計側で取消・差替えしてください。再確定時には新しいCSVを出力します。')) return;
    setBusy(true); setError(''); setNotice('');
    let releaseErrorMessage = '';
    try {
      for (const source of confirmed.filter((row) => !row.released_at)) {
        const { data, error: releaseError } = await supabase.rpc('release_revenue_posting_source', { p_source_id: source.id });
        if (releaseError || !data) throw releaseError ?? new Error('確定を取り消せませんでした。');
      }
      setNotice('確定を取り消しました。会計側の仕訳を取消・差替えしてから再確定してください。');
    } catch (reason) { releaseErrorMessage = errorMessage(reason, '確定を取り消せませんでした。'); }
    await load();
    if (releaseErrorMessage) setError(releaseErrorMessage);
    setBusy(false);
  };
  const toggleZeroConfirmation = async () => {
    if (!supabase || busy || !window.confirm(zeroConfirmed ? '0円の請求明細確定を取り消しますか？' : 'このビルの当月請求額が0円であることを確認し、請求明細を確定しますか？')) return;
    setBusy(true); setError('');
    try {
      if (!zeroConfirmed) {
        const existing = await loadSavedInvoiceSheet(supabase, propertyId, year, period.month);
        if (!existing) {
          const built = await buildInvoiceSheet(supabase, propertyId, propertyName, year, period.month);
          if (built.sheet.rows.some((row) => Number(row.values[15].replace(/,/g, '')) !== 0)) throw new Error('請求額があるため0円として確定できません。');
          await saveInvoiceSheet(supabase, propertyId, year, period.month, built.sheet);
        }
      }
      const { error: saveError } = await supabase.rpc('set_zero_amount_statement_confirmation', { p_asset_id: propertyId, p_billing_month: billingMonth, p_confirm: !zeroConfirmed });
      if (saveError) throw saveError;
      setNotice(zeroConfirmed ? '0円の請求明細確定を取り消しました。' : '0円の請求明細を確定しました。');
      await load();
    } catch (reason) { setError(errorMessage(reason, '0円の請求明細を確定できませんでした。')); }
    finally { setBusy(false); }
  };
  const monthConfirmed = confirmed.filter((row) => row.billing_month === billingMonth && !row.released_at);
  const zeroMode = zeroConfirmed || (zeroEligible && !dueEntries.length && candidates.every((source) => !source.sourceKey.startsWith('annual-accrual:') && !source.sourceKey.startsWith('annual-prior:') && source.rows.every((row) => Number(row.values[15].replace(/,/g, '')) === 0)));
  const toolbar = document.getElementById('revenue-posting-toolbar');
  return <>{toolbar && createPortal(<button className="revenue-posting-export-button" type="button" disabled={loading || busy || (!monthConfirmed.length && !zeroMode && !candidates.length && !dueEntries.length)} onClick={() => void (zeroMode && !monthConfirmed.length ? toggleZeroConfirmation() : monthConfirmed.length ? release() : exportCsv())}>{monthConfirmed.length || zeroConfirmed ? '確定取消' : '確定'}</button>, toolbar)}<section className="revenue-posting-panel">
    {error && <p role="alert" className="revenue-posting-error">{error}</p>}{notice && <p role="status" className="revenue-posting-notice">{notice}</p>}
    {zeroConfirmed && <p>請求額0円として確定済みです。</p>}
  </section></>;
}
