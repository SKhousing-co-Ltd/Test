import { parseAmount, recalcInvoices, splitAnnualBillingTotals, type InvoiceRow, type InvoiceSheet } from './invoiceSheet.ts';
import { termsPeriod, type BillingTerms } from './billingDates.ts';

export type RevenueAccount = { charge_type_name: string; is_fixed_charge: boolean; revenue_account_code: string | null; revenue_subaccount_code: string | null };
export type JournalEntry = { postingMonth: string; immediate: boolean; cells: string[] };
export type PostingSource = { sourceKind: 'monthly' | 'spot'; sourceKey: string; rows: InvoiceRow[]; sheet: InvoiceSheet; billingMonth: string; issuedOn: string; propertyCode: string; propertyName: string; contractPeriod?: Pick<BillingTerms, 'period_month_offset' | 'is_annual_billing' | 'annual_billing_month' | 'annual_start_offset' | 'recognize_on_invoice'> };
export const mirokuHeaders = ['伝票日付','借方科目コード','借方科目別補助コード','借方部門コード','借方取引先コード','借方銀行コード','借方ｾｸﾞﾒﾝﾄ1コード','(コクヨ)借方消費税コード','(コクヨ)借方消費税率区分','(コクヨ)借方金額','(コクヨ)借方消費税額','期日','貸方科目コード','貸方科目別補助コード','貸方部門コード','貸方取引先コード','貸方銀行コード','貸方ｾｸﾞﾒﾝﾄ1コード','(コクヨ)貸方消費税コード','(コクヨ)貸方消費税率区分','(コクヨ)貸方金額','(コクヨ)貸方消費税額','摘要','ダミー項目','伝票NO','仕訳入力形式','(コクヨ)借方外税同時入力区分','(コクヨ)貸方外税同時入力区分','','','○'];
const isoDate = (value: string) => {
  const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(value);
  if (!match) throw new Error(`請求対象期間の日付が不正です: ${value}`);
  const year = Number(match[1]); const month = Number(match[2]); const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day) throw new Error(`請求対象期間の日付が不正です: ${value}`);
  return `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
};
const month = (date: string) => isoDate(date).slice(0, 7) + '-01';
const nextMonth = (date: string, offset: number) => { const [y, m] = date.split('-').map(Number); return new Date(Date.UTC(y, m - 1 + offset, 1)).toISOString().slice(0, 10); };
const lastDay = (date: string) => { const [y, m] = date.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
const displayDate = (date: string) => date.replace(/-/g, '/');
const quote = (value: string) => /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
export const renderRevenueCsv = (entries: JournalEntry[]) => [mirokuHeaders, ...entries.map((entry) => entry.cells)].map((row) => row.map(quote).join(',')).join('\r\n') + '\r\n';
export type RevenueStatementOrder = { code: string; tenantName: string };
const postingNote = (propertyName: string, tenantName: string) => `${propertyName} ${tenantName.replace(/株式会社|㈱|有限会社|㈲/g, '').replace(/\s+/g, ' ').trim()}`.trim();
export function consolidateRevenueRows(rows: string[][], propertyName: string, statementOrder: RevenueStatementOrder[]): string[][] {
  const tenantRank = new Map(statementOrder.map((row, index) => [row.code, index]));
  const tenantNames = new Map(statementOrder.map((row) => [row.code, row.tenantName]));
  const groups = new Map<string, { cells: string[]; firstIndex: number }>();
  rows.forEach((source, index) => {
    const cells = [...source];
    const tenantCode = cells[4];
    const tenantName = tenantNames.get(tenantCode);
    if (tenantName) cells[22] = postingNote(propertyName, tenantName);
    const key = JSON.stringify(cells.map((cell, cellIndex) => cellIndex === 9 || cellIndex === 20 ? '' : cell));
    const existing = groups.get(key);
    if (existing) {
      existing.cells[9] = String(Number(existing.cells[9]) + Number(cells[9]));
      existing.cells[20] = String(Number(existing.cells[20]) + Number(cells[20]));
    } else groups.set(key, { cells, firstIndex: index });
  });
  return [...groups.values()].sort((left, right) =>
    left.cells[0].localeCompare(right.cells[0]) ||
    (tenantRank.get(left.cells[4]) ?? Number.MAX_SAFE_INTEGER) - (tenantRank.get(right.cells[4]) ?? Number.MAX_SAFE_INTEGER) ||
    left.firstIndex - right.firstIndex,
  ).map((group) => group.cells);
}

function journal(date: string, debit: string, debitSub: string, credit: string, creditSub: string, amount: number, code: string, propertyCode: string, note: string, immediate: boolean): JournalEntry {
  const cells = Array.from({ length: mirokuHeaders.length }, () => '');
  cells[0] = displayDate(date); cells[1] = debit; cells[2] = debitSub; cells[4] = code; cells[6] = propertyCode;
  cells[9] = String(amount); cells[12] = credit; cells[13] = creditSub; cells[15] = code; cells[17] = propertyCode;
  cells[20] = String(amount); cells[22] = note; cells[30] = '○';
  return { postingMonth: month(date), immediate, cells };
}

function periodOf(row: InvoiceRow, sheet: InvoiceSheet, billingMonth: string): { start: string; end: string } {
  const editedDates = row.values[10]?.match(/(\d{4})\/(\d{1,2})\/(\d{1,2})～(\d{4})\/(\d{1,2})\/(\d{1,2})/);
  if (editedDates) return { start: `${editedDates[1]}-${editedDates[2].padStart(2, '0')}-${editedDates[3].padStart(2, '0')}`, end: `${editedDates[4]}-${editedDates[5].padStart(2, '0')}-${editedDates[6].padStart(2, '0')}` };
  const id = sheet.periodPatternByRow?.[row.id];
  const range = id ? sheet.periodRangeByPattern?.[id] : undefined;
  if (range?.start && range?.end) return { start: isoDate(range.start), end: isoDate(range.end) };
  const dates = row.values[10]?.match(/(\d{4})\/(\d{1,2})\/(\d{1,2})～(\d{4})\/(\d{1,2})\/(\d{1,2})/);
  if (dates) return { start: `${dates[1]}-${dates[2].padStart(2, '0')}-${dates[3].padStart(2, '0')}`, end: `${dates[4]}-${dates[5].padStart(2, '0')}-${dates[6].padStart(2, '0')}` };
  if (row.depositId || row.postingAccountCode) return { start: billingMonth, end: lastDay(billingMonth) };
  throw new Error(`${row.values[11] || row.chargeType}の請求対象期間が不明です。請求書明細を確認してください。`);
}

export function buildRevenueEntries(source: PostingSource, accounts: RevenueAccount[]): JournalEntry[] {
  if (!source.rows.length) throw new Error('請求明細がありません。');
  const calculated = recalcInvoices(source.rows);
  const invoice = calculated[0];
  const code = invoice.values[1]?.trim();
  if (!code || code === '未採番' || !/^\d+$/.test(code)) throw new Error('取引先コードが未登録です。');
  if (!/^\d+$/.test(source.propertyCode)) throw new Error('物件のアセットコードが未登録です。');
  const billMonth = source.billingMonth;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(source.issuedOn)) throw new Error('請求書の発行日を確認してください。');
  const issueDate = source.issuedOn.slice(0, 7) < billMonth.slice(0, 7) ? billMonth : source.issuedOn;
  const accountMap = new Map(accounts.map((account) => [account.charge_type_name, account]));
  const contractPeriod = source.contractPeriod ? termsPeriod(Number(billMonth.slice(5, 7)), source.contractPeriod) : null;
  if (contractPeriod && !contractPeriod.billed && calculated.some((row) => row.annualBilling && parseAmount(row.values[15]) !== 0)) throw new Error('契約の年払い請求月と請求書の月が一致しません。');
  const taxes = calculated.map((row) => {
    const net = parseAmount(row.values[15]);
    if (net === null || !Number.isInteger(net) || net < 0) throw new Error('明細金額を確認してください。');
    return row.values[18] === '課税' ? Math.floor(net * 0.1) : 0;
  });
  const invoiceTax = parseAmount(invoice.values[6]);
  if (invoiceTax === null) throw new Error('請求書の消費税額を確認してください。');
  const taxableIndex = calculated.findIndex((row) => row.values[18] === '課税' && !row.annualBilling);
  const fallbackTaxableIndex = calculated.findIndex((row) => row.values[18] === '課税');
  const difference = invoiceTax - taxes.reduce((sum, value) => sum + value, 0);
  if (taxableIndex >= 0 || fallbackTaxableIndex >= 0) taxes[taxableIndex >= 0 ? taxableIndex : fallbackTaxableIndex] += difference;
  else if (difference !== 0) throw new Error('消費税額と明細の税区分が一致しません。');
  const entries: JournalEntry[] = [];
  calculated.forEach((row, index) => {
    const net = parseAmount(row.values[15])!;
    const gross = net + taxes[index];
    if (!gross && row.annualBilling?.role === 'recognition' && !row.annualBilling.recognizeOnInvoice && !source.contractPeriod?.recognize_on_invoice && row.annualBilling.billedMonth && (billMonth < row.annualBilling.billedMonth || source.sourceKey.startsWith('annual-prior:'))) {
      const periodStart = row.annualBilling.periodStart;
      const first = periodStart ? month(periodStart) : '';
      const recognitionIndex = first ? (Number(billMonth.slice(0, 4)) - Number(first.slice(0, 4))) * 12 + Number(billMonth.slice(5, 7)) - Number(first.slice(5, 7)) : -1;
      if (recognitionIndex >= 0 && recognitionIndex < 12) {
        const account = accountMap.get(row.chargeType);
        if (!account?.revenue_account_code) throw new Error(`${row.values[11] || row.chargeType}の計上科目が未設定です。`);
        const allocation = splitAnnualBillingTotals(row.annualBilling.monthlyNetAmount * 12);
        const recognized = recognitionIndex === 0 ? allocation.currentMonth : allocation.monthlyRecognition;
        const note = postingNote(source.propertyName, invoice.values[2] || row.tenantName);
        entries.push(journal(billMonth, '1530', '', account.revenue_account_code, account.revenue_subaccount_code ?? '', recognized.total, code, source.propertyCode, note, true));
      }
    }
    if (!gross) return;
    const account = accountMap.get(row.chargeType);
    const credit = row.postingAccountCode || (row.depositId ? '3600' : account?.revenue_account_code);
    const creditSub = row.postingSubaccountCode ?? (row.depositId ? '' : account?.revenue_subaccount_code ?? '');
    if (!credit) throw new Error(`${row.values[11] || row.chargeType}の計上科目が未設定です。`);
    const range = contractPeriod && (!source.contractPeriod?.is_annual_billing || row.annualBilling) && !row.depositId && !row.postingAccountCode
      ? { start: nextMonth(billMonth, contractPeriod.startOffset), end: lastDay(nextMonth(billMonth, contractPeriod.endOffset)) }
      : periodOf(row, source.sheet, billMonth);
    const start = month(range.start);
    const span = (Number(range.end.slice(0, 4)) - Number(start.slice(0, 4))) * 12 + Number(range.end.slice(5, 7)) - Number(start.slice(5, 7)) + 1;
    const note = postingNote(source.propertyName, invoice.values[2] || row.tenantName);
    if (row.depositId) { entries.push(journal(issueDate, '1530', '', credit, creditSub, gross, code, source.propertyCode, note, true)); return; }
    if (row.annualBilling?.recognizeOnInvoice || (!row.annualBilling && !source.contractPeriod?.is_annual_billing && source.contractPeriod?.recognize_on_invoice)) {
      entries.push(journal(source.issuedOn, '1530', '', credit, creditSub, gross, code, source.propertyCode, note, true));
      return;
    }
    if (span < 1 || (span > 1 && (span !== 12 || start < billMonth && !row.annualBilling))) throw new Error(`${row.values[11] || row.chargeType}の対象期間は計上ルールを確認してください。`);
    if (span === 12) {
      const baseNet = Math.floor(net / 12); const baseTax = Math.floor(taxes[index] / 12);
      const currentIndex = (Number(billMonth.slice(0, 4)) - Number(start.slice(0, 4))) * 12 + Number(billMonth.slice(5, 7)) - Number(start.slice(5, 7));
      if (currentIndex >= 0 && currentIndex < 12 && row.annualBilling) {
        const currentAmount = currentIndex === 0 ? gross - (baseNet + baseTax) * 11 : baseNet + baseTax;
        entries.push(journal(issueDate, '1530', '', credit, creditSub, currentAmount, code, source.propertyCode, note, true));
      }
      const future = Array.from({ length: 12 }, (_, offset) => ({ postingMonth: nextMonth(start, offset), amount: offset === 0 ? gross - (baseNet + baseTax) * 11 : baseNet + baseTax }))
        .filter((part) => part.postingMonth > billMonth);
      const futureTotal = future.reduce((sum, part) => sum + part.amount, 0);
      if (futureTotal) entries.push(journal(issueDate, '1530', '', '3160', '', futureTotal, code, source.propertyCode, note, true));
      for (const part of future) entries.push(journal(part.postingMonth, '3160', '', credit, creditSub, part.amount, code, source.propertyCode, note, false));
    } else if (start > billMonth) {
      entries.push(journal(issueDate, '1530', '', '3160', '', gross, code, source.propertyCode, note, true));
      entries.push(journal(start, '3160', '', credit, creditSub, gross, code, source.propertyCode, note, true));
    } else {
      if (start < billMonth && account?.is_fixed_charge) {
        entries.push(journal(lastDay(start), '1530', '', credit, creditSub, gross, code, source.propertyCode, note, true));
        entries.push(journal(issueDate, credit, creditSub, '1530', '', gross, code, source.propertyCode, note, true));
      }
      entries.push(journal(issueDate, '1530', '', credit, creditSub, gross, code, source.propertyCode, note, true));
    }
  });
  const expected = parseAmount(invoice.values[7]);
  if (expected === null || calculated.reduce((sum, row, index) => sum + parseAmount(row.values[15])! + taxes[index], 0) !== expected) throw new Error('明細合計と請求金額が一致しません。');
  return entries;
}
