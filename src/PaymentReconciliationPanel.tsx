import { useEffect, useMemo, useRef, useState } from 'react';
import { supabase } from './lib/supabase';
import type { BillingPeriod } from './TenantBillingControls';
import { resolveCrossAssetRows, statementRows, type InvoiceSheet, type StatementRow } from './utils/invoiceSheet';
import { reconcilePayments, type CarryApproval, type PaymentObligation, type PaymentReceipt } from './utils/paymentReconciliation';
import { allocateCrossAssetReceipts } from './utils/crossAssetPaymentAllocation';
import { matchVendingPayments } from './utils/vendingPaymentMatch';

type StoredPayment = PaymentReceipt & { source_row: number; voucher_number: string; description: string };
type PaymentDisplay = Record<string, { unpaid: number; received: number; dates: string[] }>;
export type SupplementalPayment = { id: string; company: string; amount: number | null; paymentDate: string | null };
const yen = new Intl.NumberFormat('ja-JP');

export function PaymentReconciliationPanel({ propertyId, period, rows, invoiceSheet, canEdit, onChange, onSupplementalChange }: { propertyId: string; period: BillingPeriod; rows: StatementRow[]; invoiceSheet: InvoiceSheet | null; canEdit: boolean; onChange: (value: PaymentDisplay) => void; onSupplementalChange: (value: SupplementalPayment[]) => void }) {
  const year = period.fiscalYear + (period.month <= 3 ? 1 : 0);
  const month = `${year}-${String(period.month).padStart(2, '0')}-01`;
  const [payments, setPayments] = useState<StoredPayment[]>([]);
  const [previousInvoices, setPreviousInvoices] = useState<PaymentObligation[]>([]);
  const [annualPriorByTenantCode, setAnnualPriorByTenantCode] = useState<Record<string, string>>({});
  const [previousGuarantees, setPreviousGuarantees] = useState<Array<{ feeId: string; invoiceKey: string; code: string }>>([]);
  const [currentSpotGuarantees, setCurrentSpotGuarantees] = useState<Array<{ feeId: string; invoiceKey: string; code: string }>>([]);
  const [approvals, setApprovals] = useState<CarryApproval[]>([]);
  const [importedFile, setImportedFile] = useState('');
  const [carryDraft, setCarryDraft] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const syncedGuarantees = useRef(new Set<string>());
  const load = async () => {
    onSupplementalChange([]);
    if (!supabase || !propertyId) return;
    const client = supabase;
    const loadJournalEntries = async () => {
      const result: Array<{ id: string; asset_id: string; source_row: number; voucher_number: string; payment_date: string; tenant_code: string; amount: number; description: string }> = [];
      for (let offset = 0; ; offset += 1000) {
        const page = await client.from('tenant_payment_journal_entry').select('id,asset_id,source_row,voucher_number,payment_date,tenant_code,amount,description').lte('journal_month', month).order('payment_date').order('source_row').range(offset, offset + 999);
        if (page.error) throw page.error;
        result.push(...(page.data ?? []));
        if ((page.data ?? []).length < 1000) return result;
      }
    };
    const [entries, sheets, carries, existing, vendingEntries, vendingMachines, vendingFees] = await Promise.all([
      loadJournalEntries(),
      supabase.from('tenant_invoice_sheet').select('billing_month,sheet').eq('asset_id', propertyId).lt('billing_month', month).order('billing_month'),
      supabase.from('tenant_payment_carry_application').select('tenant_code,billing_month,amount').eq('asset_id', propertyId).lte('billing_month', month),
      supabase.from('tenant_payment_import').select('file_name').eq('asset_id', propertyId).eq('journal_month', month).maybeSingle(),
      supabase.from('vending_payment_journal_entry').select('source_row,payment_date,amount,description').eq('asset_id', propertyId).eq('journal_month', month),
      supabase.from('vending_machine').select('vending_machine_id,company_name').eq('asset_id', propertyId),
      supabase.from('vending_monthly_fee').select('vending_machine_id,expected_amount').eq('fee_month', month),
    ]);
    const failure = sheets.error || carries.error || existing.error || vendingEntries.error || vendingMachines.error || vendingFees.error;
    if (failure) throw failure;
    const vendingRows = vendingEntries.data ?? [];
    const vendingSourceRows = new Set(vendingRows.map((entry) => entry.source_row));
    const feeByMachine = new Map((vendingFees.data ?? []).map((fee) => [fee.vending_machine_id, Number(fee.expected_amount)]));
    const vendingMatches = matchVendingPayments((vendingMachines.data ?? []).filter((machine) => feeByMachine.has(machine.vending_machine_id)).map((machine) => ({ vending_machine_id: machine.vending_machine_id, company_name: machine.company_name, expected_amount: feeByMachine.get(machine.vending_machine_id)! })), vendingRows);
    const companyBySourceRow = new Map((vendingMachines.data ?? []).flatMap((machine) => {
      const receipt = vendingMatches.get(machine.vending_machine_id)?.receipt;
      return receipt ? [[receipt.source_row, machine.company_name] as const] : [];
    }));
    const billingCodes = new Set(rows.map((row) => row.code).filter(Boolean));
    const extraTenantEntries = entries.filter((entry) => entry.asset_id === propertyId && entry.payment_date.slice(0, 7) === month.slice(0, 7) && !vendingSourceRows.has(entry.source_row) && (!entry.tenant_code || !billingCodes.has(entry.tenant_code)));
    const extraTenantIds = new Set(extraTenantEntries.map((entry) => entry.id));
    const matchedVendingRows = new Set(companyBySourceRow.keys());
    onSupplementalChange([
      ...vendingRows.map((entry) => ({ id: `vending:${entry.source_row}`, company: companyBySourceRow.get(entry.source_row) || entry.description || '自販機入金', amount: Number(entry.amount), paymentDate: entry.payment_date })),
      ...(vendingMachines.data ?? []).filter((machine) => !matchedVendingRows.has(vendingMatches.get(machine.vending_machine_id)?.receipt?.source_row ?? -1)).map((machine) => ({ id: `vending-machine:${machine.vending_machine_id}`, company: machine.company_name, amount: null, paymentDate: null })),
      ...extraTenantEntries.map((entry) => ({ id: entry.id, company: entry.description || entry.tenant_code || 'その他の入金', amount: Number(entry.amount), paymentDate: entry.payment_date })),
    ].sort((left, right) => (left.paymentDate ?? '').localeCompare(right.paymentDate ?? '')));
    const allPayments = entries.map((entry) => ({ id: entry.id, assetId: entry.asset_id, source_row: entry.source_row, voucher_number: entry.voucher_number, paymentDate: entry.payment_date, tenantCode: entry.tenant_code, amount: Number(entry.amount), description: entry.description }));
    const crossSheets: Array<{ asset_id: string; billing_month: string; sheet: InvoiceSheet }> = [];
    for (let offset = 0; ; offset += 1000) {
      const page = await supabase.from('tenant_invoice_sheet').select('asset_id,billing_month,sheet').lte('billing_month', month).order('billing_month').range(offset, offset + 999);
      if (page.error) throw page.error;
      crossSheets.push(...(page.data ?? []) as Array<{ asset_id: string; billing_month: string; sheet: InvoiceSheet }>);
      if ((page.data ?? []).length < 1000) break;
    }
    setCurrentSpotGuarantees(crossSheets.filter((record) => record.asset_id === propertyId)
      .flatMap((record) => (record.sheet.spotInvoices ?? []).filter((spot) => spot.state === 'issued' && spot.postingMonth === month)
        .flatMap((spot) => spot.rows.filter((row) => row.guaranteeFeeId).map((row) => ({ feeId: row.guaranteeFeeId!, invoiceKey: spot.id, code: spot.rows[0]?.values[1] ?? '' })))));
    const issuedCrossContracts = new Set<string>();
    const annualPrior: Record<string, string> = {};
    for (const record of crossSheets.filter((item) => item.asset_id === propertyId && item.billing_month < month).sort((left, right) => left.billing_month.localeCompare(right.billing_month))) {
      const codes = new Map(record.sheet.rows.filter((row) => row.values[1]).map((row) => [row.invoiceKey, row.values[1]]));
      for (const row of record.sheet.rows) if (row.annualBilling?.role === 'current_month' && record.sheet.invoiceStatuses?.[row.invoiceKey]?.state === 'issued') {
        annualPrior[`${row.tenantId}:${codes.get(row.invoiceKey) ?? ''}`] = `${record.billing_month}:${row.invoiceKey}`;
      }
    }
    setAnnualPriorByTenantCode(annualPrior);
    for (const record of crossSheets) for (const row of record.sheet.rows) {
      if (row.sourceAssetId && row.sourceAssetId !== record.asset_id && row.sourceContractId && (record.sheet as InvoiceSheet).invoiceStatuses?.[row.invoiceKey]?.state === 'issued') {
        issuedCrossContracts.add(`${record.billing_month}:${row.sourceAssetId}:${row.sourceContractId}`);
      }
    }
    const transferByMonth = new Map<string, Map<string, { sourceAssetId: string; sourceCode: string; amount: number }[]>>();
    for (const record of crossSheets) {
      const grouped = new Map<string, { sourceAssetId: string; sourceCode: string; amount: number; taxable: number }>();
      const invoiceCodes = new Map((record.sheet as InvoiceSheet).rows.filter((row) => row.values[1]).map((row) => [row.invoiceKey, row.values[1]]));
      for (const row of (record.sheet as InvoiceSheet).rows) {
        if (!row.sourceAssetId || row.sourceAssetId === record.asset_id || !row.sourceContractId) continue;
        const sourceCode = invoiceCodes.get(row.invoiceKey);
        if (!sourceCode) continue;
        const key = `${invoiceCodes.get(row.invoiceKey) ?? ''}:${row.sourceAssetId}:${sourceCode}:${row.sourceContractId}`;
        const item = grouped.get(key) ?? { sourceAssetId: row.sourceAssetId, sourceCode, amount: 0, taxable: 0 };
        const value = Number(row.values[15].replace(/,/g, '')) || 0;
        item.amount += value;
        if (row.values[18] === '課税') item.taxable += value;
        grouped.set(key, item);
      }
      const byCode = new Map<string, { sourceAssetId: string; sourceCode: string; amount: number }[]>();
      for (const [key, item] of grouped) {
        const code = key.split(':')[0];
        const claims = byCode.get(code) ?? [];
        const existingClaim = claims.find((claim) => claim.sourceAssetId === item.sourceAssetId && claim.sourceCode === item.sourceCode);
        if (existingClaim) existingClaim.amount += item.amount + Math.floor(item.taxable * 0.1);
        else claims.push({ sourceAssetId: item.sourceAssetId, sourceCode: item.sourceCode, amount: item.amount + Math.floor(item.taxable * 0.1) });
        byCode.set(code, claims);
      }
      transferByMonth.set(`${record.asset_id}:${record.billing_month.slice(0, 7)}`, byCode);
    }
    setPayments(allocateCrossAssetReceipts(allPayments.filter((payment) => !extraTenantIds.has(payment.id) && !(payment.assetId === propertyId && payment.paymentDate.slice(0, 7) === month.slice(0, 7) && vendingSourceRows.has(payment.source_row))), transferByMonth, propertyId));
    const priorSpots = new Map<string, PaymentObligation>();
    const priorGuarantees: Array<{ feeId: string; invoiceKey: string; code: string }> = [];
    for (const record of sheets.data ?? []) for (const spot of (record.sheet as InvoiceSheet).spotInvoices ?? []) {
      if (spot.state !== 'issued' || spot.postingMonth >= month) continue;
      for (const row of statementRows(spot.rows)) priorSpots.set(`${spot.id}:${row.key}`, { invoiceKey: `spot:${spot.id}:${row.key}`, tenantCode: row.code, billingMonth: spot.postingMonth, amount: row.total });
      for (const feeRow of spot.rows.filter((row) => row.guaranteeFeeId)) priorGuarantees.push({ feeId:feeRow.guaranteeFeeId!,invoiceKey:`spot:${spot.id}:${feeRow.invoiceKey}`,code:spot.rows[0]?.values[1] ?? '' });
    }
    const previousPhysical: PaymentObligation[] = [];
    for (const record of sheets.data ?? []) {
      const sheet = record.sheet as InvoiceSheet;
      const issuedRows = sheet.rows.filter((row) => (!row.sourceAssetId || row.sourceAssetId === propertyId) && (sheet.invoiceStatuses?.[row.invoiceKey]?.state === 'issued' || (row.billedByAssetId && row.sourceContractId && issuedCrossContracts.has(`${record.billing_month}:${propertyId}:${row.sourceContractId}`))));
      const [previousYear, previousMonth] = record.billing_month.split('-').map(Number);
      const physical = await resolveCrossAssetRows(supabase, propertyId, previousYear, previousMonth, issuedRows);
      previousPhysical.push(...statementRows(physical).map((row) => ({ invoiceKey: `${record.billing_month}:${row.key}`, tenantCode: row.code, billingMonth: record.billing_month, amount: row.total })));
      for (const feeRow of physical.filter((row) => row.guaranteeFeeId)) priorGuarantees.push({ feeId:feeRow.guaranteeFeeId!,invoiceKey:`${record.billing_month}:${feeRow.invoiceKey}`,code:physical.find((row) => row.invoiceKey===feeRow.invoiceKey)?.values[1] ?? '' });
    }
    setPreviousInvoices([...previousPhysical, ...priorSpots.values()]);
    setPreviousGuarantees(priorGuarantees);
    setApprovals((carries.data ?? []).map((item) => ({ tenantCode: item.tenant_code, billingMonth: item.billing_month, amount: Number(item.amount) })));
    setImportedFile(existing.data?.file_name ?? '');
  };
  useEffect(() => { let active = true; setError(''); void load().catch((reason) => { if (active) setError(reason instanceof Error ? reason.message : '入金データを読み込めませんでした。'); }); return () => { active = false; }; }, [propertyId, month]);
  const obligations = useMemo(() => [...previousInvoices, ...rows.filter((row) => row.annualRole !== 'advance' || row.annualBilled)
    .sort((left, right) => Number(left.annualRole === 'advance') - Number(right.annualRole === 'advance'))
    .map((row) => ({ invoiceKey: row.key, tenantCode: row.code, billingMonth: month, amount: row.total }))], [previousInvoices, rows, month]);
  const priorObligations = useMemo(() => {
    const previousMonth = new Date(Date.UTC(year, period.month - 2, 1)).toISOString().slice(0, 10);
    const known = new Set(previousInvoices.map((invoice) => invoice.tenantCode));
    return [...previousInvoices, ...rows.filter((row) => !known.has(row.code)).map((row) => ({ invoiceKey: `credit-seed:${row.key}`, tenantCode: row.code, billingMonth: previousMonth, amount: 0 }))];
  }, [previousInvoices, rows, year, period.month]);
  const calculation = useMemo(() => {
    try { return reconcilePayments(obligations, payments, approvals); }
    catch (reason) { return { error: reason instanceof Error ? reason.message : '入金照合に失敗しました。' } as const; }
  }, [obligations, payments, approvals]);
  const previousState = useMemo(() => {
    try { return reconcilePayments(priorObligations, payments.filter((payment) => payment.paymentDate.slice(0, 7) < month.slice(0, 7)), approvals.filter((approval) => approval.billingMonth < month)); }
    catch { return null; }
  }, [priorObligations, payments, approvals, month]);
  const previousCredit = previousState?.surplusByTenant ?? {};
  useEffect(() => {
    if (!supabase || !canEdit || !importedFile || 'error' in calculation) return;
    const balances = new Map(calculation.balances.map((balance) => [balance.invoiceKey,balance]));
    const currentGuarantees = (invoiceSheet?.rows ?? []).filter((row) => row.guaranteeFeeId && invoiceSheet?.invoiceStatuses?.[row.invoiceKey]?.state === 'issued')
      .map((row) => ({ feeId:row.guaranteeFeeId!,invoiceKey:row.invoiceKey,code:(invoiceSheet?.rows ?? []).find((candidate) => candidate.invoiceKey===row.invoiceKey)?.values[1] ?? '' }));
    for (const fee of [...previousGuarantees,...currentGuarantees,...currentSpotGuarantees]) {
      const balance = balances.get(fee.invoiceKey);
      if (!balance || balance.unpaid > 0 || balance.received <= 0 || syncedGuarantees.current.has(fee.feeId)) continue;
      const paymentDates = payments.filter((payment) => payment.tenantCode === fee.code).map((payment) => payment.paymentDate).sort();
      const lastPayment = paymentDates[paymentDates.length - 1];
      if (!lastPayment) continue;
      syncedGuarantees.current.add(fee.feeId);
      void supabase.from('initial_guarantee_fee_management').select('fee_amount,received_at').eq('initial_guarantee_fee_id',fee.feeId).single().then(async ({data,error:loadError}) => {
        if (loadError || !data || data.received_at) return;
        const {error:saveError} = await supabase!.from('initial_guarantee_fee_management').update({received_at:lastPayment,received_amount:Number(data.fee_amount)}).eq('initial_guarantee_fee_id',fee.feeId).is('received_at',null);
        if (saveError) setError(`保証委託料の入金済み更新に失敗しました: ${saveError.message}`);
      });
    }
  }, [calculation,canEdit,importedFile,invoiceSheet,month,payments,previousGuarantees,currentSpotGuarantees]);
  useEffect(() => {
    if ('error' in calculation) { onChange({}); return; }
    const balances = new Map(calculation.balances.map((balance) => [balance.invoiceKey, balance]));
    const firstKeyByCode = new Map<string, string>();
    for (const row of rows) if (row.code && row.annualRole !== 'advance' && !firstKeyByCode.has(row.code)) firstKeyByCode.set(row.code, row.key);
    const display: PaymentDisplay = {};
    for (const row of rows) {
      if (row.annualRole === 'advance' && !row.annualBilled) {
        const prior = balances.get(annualPriorByTenantCode[`${row.tenantId}:${row.code}`] ?? '');
        const paid = prior && prior.unpaid === 0 && prior.received > 0;
        const date = prior?.paidAt?.split('-').map(Number);
        display[row.key] = { unpaid: paid ? 0 : row.total, received: paid ? row.total : 0, dates: paid && date ? [`${date[1]}/${date[2]}前受`] : [] };
        continue;
      }
      const currentPayments = row.code && (firstKeyByCode.get(row.code) === row.key || row.annualRole === 'advance' && row.annualBilled) ? payments.filter((payment) => payment.tenantCode === row.code && payment.paymentDate.slice(0, 7) === month.slice(0, 7)) : [];
      const received = row.annualBilled ? balances.get(row.key)?.received ?? 0 : currentPayments.reduce((sum, payment) => sum + payment.amount, 0);
      display[row.key] = { unpaid: balances.get(row.key)?.unpaid ?? row.total, received, dates: received > 0 ? [...new Set(currentPayments.map((payment) => payment.paymentDate))] : [] };
    }
    onChange(display);
  }, [calculation, rows, payments, month, onChange, annualPriorByTenantCode]);
  const approveCarry = async (tenantCode: string) => {
    if (!supabase || busy) return;
    const amount = Number(carryDraft[tenantCode] || 0);
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount > (previousCredit[tenantCode] ?? 0)) { setError('充当額は前月までの過入金残高以下の正の整数で入力してください。'); return; }
    setBusy(true); setError('');
    try {
      const { error: saveError } = await supabase.from('tenant_payment_carry_application').upsert({ asset_id: propertyId, tenant_code: tenantCode, billing_month: month, amount }, { onConflict: 'asset_id,tenant_code,billing_month' });
      if (saveError) throw saveError;
      await load(); setNotice(`${tenantCode}の過入金${yen.format(amount)}円を今月の請求へ充当しました。`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : '過入金を充当できませんでした。'); }
    finally { setBusy(false); }
  };
  const cancelCarry = async (tenantCode: string) => {
    if (!supabase || busy || !window.confirm(`${tenantCode}の今月への過入金充当を取り消しますか？`)) return;
    setBusy(true); setError('');
    try {
      const { error: deleteError } = await supabase.from('tenant_payment_carry_application').delete().eq('asset_id', propertyId).eq('tenant_code', tenantCode).eq('billing_month', month);
      if (deleteError) throw deleteError;
      await load(); setNotice(`${tenantCode}の過入金充当を取り消しました。`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : '過入金の充当を取り消せませんでした。'); }
    finally { setBusy(false); }
  };
  const currentPayments = payments.filter((payment) => payment.paymentDate.slice(0, 7) === month.slice(0, 7));
  const knownCodes = new Set(obligations.map((row) => row.tenantCode));
  const unmatched = currentPayments.filter((payment) => !payment.tenantCode || !knownCodes.has(payment.tenantCode));
  return <section className="payment-reconciliation-panel">
    {importedFile && <p>取込済み：{importedFile}</p>}
    {error && <p role="alert" className="billing-statement-notice">{error}</p>}
    {'error' in calculation && <p role="alert" className="billing-statement-notice">{calculation.error}</p>}
    {notice && <p role="status">{notice}</p>}
    {previousState && previousState.balances.some((balance) => balance.unpaid > 0) && <details><summary>前月からの未入金：{yen.format(previousState.balances.reduce((sum, balance) => sum + balance.unpaid, 0))}円</summary><ul>{previousState.balances.filter((balance) => balance.unpaid > 0).map((balance) => <li key={balance.invoiceKey}>{balance.invoiceKey}・未入金 {yen.format(balance.unpaid)}円</li>)}</ul></details>}
    {!('error' in calculation) && Object.values(calculation.surplusByTenant).some((value) => value > 0) && <details><summary>翌月への過入金繰越候補：{yen.format(Object.values(calculation.surplusByTenant).reduce((sum, value) => sum + value, 0))}円</summary><ul>{Object.entries(calculation.surplusByTenant).filter(([, value]) => value > 0).map(([code, value]) => <li key={code}>{code}・{yen.format(value)}円（翌月に手動充当）</li>)}</ul></details>}
    {Object.entries(previousCredit).filter(([code, value]) => value > 0 && rows.some((row) => row.code === code)).map(([code, value]) => <div className="payment-carry-row" key={code}><span>{code}　前月までの過入金：{yen.format(value)}円</span><input type="number" min="1" max={value} value={carryDraft[code] ?? ''} placeholder="充当額" disabled={!canEdit || busy} onChange={(event) => setCarryDraft((current) => ({ ...current, [code]: event.target.value }))} /><button type="button" disabled={!canEdit || busy} onClick={() => void approveCarry(code)}>今月へ充当</button>{approvals.find((approval) => approval.tenantCode === code && approval.billingMonth === month) && <><span>充当済み：{yen.format(approvals.find((approval) => approval.tenantCode === code && approval.billingMonth === month)!.amount)}円</span><button type="button" disabled={!canEdit || busy} onClick={() => void cancelCarry(code)}>充当取消</button></>}</div>)}
    {unmatched.length > 0 && <details><summary>テナントに紐づかない入金（{unmatched.length}件・{yen.format(unmatched.reduce((sum, row) => sum + row.amount, 0))}円）</summary><ul>{unmatched.map((payment) => <li key={payment.id}>{payment.paymentDate}・{payment.tenantCode || 'コードなし'}・{yen.format(payment.amount)}円・{payment.description}</li>)}</ul></details>}
    {currentPayments.length > 0 && <details><summary>対象ビルの入金仕訳をすべて表示（{currentPayments.length}件）</summary><ul>{currentPayments.map((payment) => <li key={payment.id}>{payment.paymentDate}・コード {payment.tenantCode || 'なし'}・{yen.format(payment.amount)}円・{payment.description}</li>)}</ul></details>}
  </section>;
}
