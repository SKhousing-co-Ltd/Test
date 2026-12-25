import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRevenueEntries, consolidateRevenueRows, mirokuHeaders, renderRevenueCsv, type PostingSource, type RevenueAccount } from './revenuePostingCsv.ts';
import { emptyValues, type InvoiceRow, type InvoiceSheet } from './invoiceSheet.ts';

const accounts: RevenueAccount[] = [{ charge_type_name: '賃料', is_fixed_charge: true, revenue_account_code: '4100', revenue_subaccount_code: '1' }];
function source(net: number, periodStart: string, periodEnd: string, tax = true): PostingSource {
  const values = emptyValues(); values[1] = '1401'; values[2] = 'テストテナント'; values[11] = '賃料'; values[15] = String(net); values[18] = tax ? '課税' : '非課税';
  const row: InvoiceRow = { id: 'row-1', invoiceKey: 'invoice-1', values, chargeType: '賃料', tenantId: 'tenant-1', tenantName: 'テストテナント', floor: '1F' };
  const sheet: InvoiceSheet = { rows: [row], duePatternByInvoice: {}, dueDateByPattern: {}, periodPatternByRow: { 'row-1': 'period-1' }, periodRangeByPattern: { 'period-1': { start: periodStart, end: periodEnd } }, invoiceNote: '', showInvoiceNote: false };
  return { sourceKind: 'monthly', sourceKey: 'invoice-1', rows: [row], sheet, billingMonth: '2026-11-01', issuedOn: '2026-11-01', propertyCode: '14', propertyName: '日本橋' };
}
const simplified = (entries: ReturnType<typeof buildRevenueEntries>) => entries.map((entry) => ({ date: entry.cells[0], debit: entry.cells[1], credit: entry.cells[12], sub: entry.cells[13], amount: Number(entry.cells[9]), immediate: entry.immediate }));

test('請求月に一括計上すると年払いも発行日に全額を売上計上する', () => {
  const input = source(1200000, '2026-12-01', '2027-11-30');
  input.issuedOn = '2026-11-15';
  input.rows[0].annualBilling = { role: 'current_month', monthlyNetAmount: 100000, accountingNetAmount: 1200000, recognizeOnInvoice: true };
  assert.deepEqual(simplified(buildRevenueEntries(input, accounts)).map((row) => [row.date, row.debit, row.credit, row.amount]), [['2026/11/15', '1530', '4100', 1320000]]);
});

test('前回年払いの最終月は新しい年払い請求と別に月次計上する', () => {
  const input = source(0, '2026-01-01', '2026-12-31');
  input.billingMonth = '2026-12-01';
  input.sourceKey = 'annual-prior:invoice-1';
  input.rows[0].annualBilling = { role: 'recognition', monthlyNetAmount: 100000, accountingNetAmount: 1200000, periodStart: '2026/1/1', periodEnd: '2026/12/31', billedMonth: '2025-12-01' };
  assert.deepEqual(simplified(buildRevenueEntries(input, accounts)).map((row) => [row.debit, row.credit, row.amount]), [['1530', '4100', 110000]]);
});

test('請求月に一括計上すると翌月分も発行日に売上計上する', () => {
  const input = source(10000, '2026-12-01', '2026-12-31');
  input.issuedOn = '2026-11-15';
  input.contractPeriod = { period_month_offset: 1, is_annual_billing: false, annual_billing_month: null, annual_start_offset: null, recognize_on_invoice: true };
  assert.deepEqual(simplified(buildRevenueEntries(input, accounts)).map((row) => [row.date, row.debit, row.credit, row.amount]), [['2026/11/15', '1530', '4100', 11000]]);
});

test('一括計上日は請求月より前でも請求書発行日を使う', () => {
  const input = source(10000, '2026-12-01', '2026-12-31');
  input.issuedOn = '2026-10-20';
  input.contractPeriod = { period_month_offset: 1, is_annual_billing: false, annual_billing_month: null, annual_start_offset: null, recognize_on_invoice: true };
  assert.equal(buildRevenueEntries(input, accounts)[0].cells[0], '2026/10/20');
});

test('ミロク CSV は見本と同じ31列で、取引先と物件コードを両側に出す', () => {
  const entries = buildRevenueEntries(source(10000, '2026-11-01', '2026-11-30'), accounts);
  assert.equal(mirokuHeaders.length, 31);
  assert.equal(entries[0].cells.length, 31);
  assert.equal(entries[0].cells[4], '1401'); assert.equal(entries[0].cells[15], '1401');
  assert.equal(entries[0].cells[6], '14'); assert.equal(entries[0].cells[17], '14');
  assert.equal(entries[0].cells[9], '11000'); assert.equal(entries[0].cells[20], '11000');
  assert.equal(entries[0].cells[24], ''); assert.equal(entries[0].cells[25], '');
  assert.equal(renderRevenueCsv(entries).split('\r\n').length, 3);
});
test('翌月分は請求時の前受金と翌月の売上振替を同時出力する', () => {
  assert.deepEqual(simplified(buildRevenueEntries(source(10000, '2026-12-01', '2026-12-31'), accounts)), [
    { date: '2026/11/01', debit: '1530', credit: '3160', sub: '', amount: 11000, immediate: true },
    { date: '2026/12/01', debit: '3160', credit: '4100', sub: '1', amount: 11000, immediate: true },
  ]);
});
test('保存済みの請求対象期間がスラッシュ区切りでも正しい計上月へ出力する', () => {
  const entries = buildRevenueEntries(source(10000, '2026/12/01', '2026/12/31'), accounts);
  assert.deepEqual(entries.map((entry) => entry.postingMonth), ['2026-11-01', '2026-12-01']);
  assert.equal(entries[1].cells[0], '2026/12/01');
});
test('請求日の仕訳には実際の発行日を使い、振替は対象月1日とする', () => {
  const input = source(10000, '2026-12-01', '2026-12-31'); input.issuedOn = '2026-11-15';
  const entries = buildRevenueEntries(input, accounts);
  assert.equal(entries[0].cells[0], '2026/11/15'); assert.equal(entries[1].cells[0], '2026/12/01');
});
test('前月発行の請求書は売上計上CSVで請求対象月1日を使う', () => {
  const input = source(10000, '2026-12-01', '2026-12-31'); input.issuedOn = '2026-10-20';
  const entries = buildRevenueEntries(input, accounts);
  assert.equal(entries[0].cells[0], '2026/11/01');
  assert.equal(entries[1].cells[0], '2026/12/01');
});
test('前月分の固定費は前月末に先行計上し、請求日に同額を戻す', () => {
  assert.deepEqual(simplified(buildRevenueEntries(source(10000, '2026-10-01', '2026-10-31'), accounts)), [
    { date: '2026/10/31', debit: '1530', credit: '4100', sub: '1', amount: 11000, immediate: true },
    { date: '2026/11/01', debit: '4100', credit: '1530', sub: '', amount: 11000, immediate: true },
    { date: '2026/11/01', debit: '1530', credit: '4100', sub: '1', amount: 11000, immediate: true },
  ]);
});
test('固定費ではない前月分は請求日の売上だけを出す', () => {
  const variable = [{ ...accounts[0], is_fixed_charge: false }];
  const entries = buildRevenueEntries(source(10000, '2026-10-01', '2026-10-31'), variable);
  assert.equal(entries.length, 1); assert.equal(entries[0].cells[0], '2026/11/01');
});
test('未定義の複数月期間は誤計上を避けて停止する', () => {
  assert.throws(() => buildRevenueEntries(source(10000, '2026-10-01', '2026-11-30'), accounts), /計上ルール/);
});
test('年払いの税抜・消費税・税込端数は初月で調整し、後続振替を別月に送る', () => {
  const entries = buildRevenueEntries(source(100001, '2026-12-01', '2027-11-30'), accounts);
  assert.equal(entries.length, 13); assert.equal(entries[0].immediate, true);
  assert.equal(entries[1].cells[0], '2026/12/01'); assert.equal(entries[1].cells[9], '9175'); assert.equal(entries[1].immediate, false);
  assert.equal(entries[2].cells[9], '9166'); assert.equal(entries[2].immediate, false); assert.equal(entries[12].cells[0], '2027/11/01');
  assert.equal(entries.slice(1).reduce((sum, row) => sum + Number(row.cells[9]), 0), 110001);
});
test('当月開始の年払いは請求月に1か月分を計上し翌月以降だけ前受金にする', () => {
  const input = source(1200036, '2026-11-01', '2027-10-31');
  input.rows[0].annualBilling = { role: 'current_month', monthlyNetAmount: 100003, accountingNetAmount: 1200036 };
  const entries = buildRevenueEntries(input, accounts);
  assert.equal(entries.length, 13);
  assert.deepEqual(simplified(entries).slice(0, 3).map((row) => [row.debit, row.credit, row.amount, row.immediate]), [['1530', '4100', 110006, true], ['1530', '3160', 1210033, true], ['3160', '4100', 110003, false]]);
  assert.equal(entries[12].cells[0], '2027/10/01');
});
test('年払いの請求月分を計上し翌月以降の分を振り替える', () => {
  const input = source(1200036, '2026-07-01', '2027-06-30');
  input.rows[0].annualBilling = { role: 'current_month', monthlyNetAmount: 100003, accountingNetAmount: 1200036 };
  const entries = buildRevenueEntries(input, accounts);
  assert.equal(entries.length, 9);
  assert.equal(entries[0].cells[9], '110003');
  assert.equal(entries[1].cells[9], '770021');
  assert.equal(entries[2].cells[0], '2026/12/01');
  assert.equal(entries[8].cells[0], '2027/06/01');
  const past = source(1200036, '2025-01-01', '2025-12-31');
  past.rows[0].annualBilling = input.rows[0].annualBilling;
  assert.deepEqual(buildRevenueEntries(past, accounts), []);
});
test('翌年6月後払いは前年7月から請求前の月も未収入金と売上を計上する', () => {
  const july = source(0, '2026-07-01', '2027-06-30');
  july.billingMonth = '2026-07-01'; july.issuedOn = '2026-07-01';
  july.rows[0].annualBilling = { role: 'recognition', monthlyNetAmount: 100003, accountingNetAmount: 100003, periodStart: '2026/7/1', periodEnd: '2027/6/30', billedMonth: '2027-06-01' };
  assert.deepEqual(simplified(buildRevenueEntries(july, accounts)).map((row) => [row.debit, row.credit, row.amount]), [['1530', '4100', 110006]]);
  const august = { ...july, billingMonth: '2026-08-01', issuedOn: '2026-08-01' };
  assert.equal(buildRevenueEntries(august, accounts)[0].cells[9], '110003');
  const june = source(1200036, '2026-07-01', '2027-06-30');
  june.billingMonth = '2027-06-01'; june.issuedOn = '2027-06-01';
  june.rows[0].annualBilling = { role: 'current_month', monthlyNetAmount: 100003, accountingNetAmount: 1200036 };
  assert.deepEqual(simplified(buildRevenueEntries(june, accounts)).map((row) => [row.debit, row.credit, row.amount]), [['1530', '4100', 110003]]);
});
test('年払いの請求書に含まれる光熱費は12か月に配分しない', () => {
  const input = source(1200000, '2026-12-01', '2027-11-30');
  input.rows[0].annualBilling = { role: 'current_month', monthlyNetAmount: 100000, accountingNetAmount: 1200000 };
  input.contractPeriod = { period_month_offset: 1, is_annual_billing: true, annual_billing_month: 11, annual_start_offset: 1 };
  const values = emptyValues(); values[11] = '水道代'; values[15] = '2000'; values[18] = '課税';
  input.rows.push({ id: 'water', invoiceKey: 'invoice-1', values, chargeType: '水道代', tenantId: 'tenant-1', tenantName: 'テストテナント', floor: '1F' });
  input.sheet.periodPatternByRow.water = 'water-period';
  input.sheet.periodRangeByPattern['water-period'] = { start: '2026-11-01', end: '2026-11-30' };
  const entries = buildRevenueEntries(input, [...accounts, { charge_type_name: '水道代', is_fixed_charge: false, revenue_account_code: '4200', revenue_subaccount_code: '' }]);
  assert.equal(entries.length, 14);
  assert.equal(entries.filter((entry) => entry.cells[12] === '4200').length, 1);
  assert.equal(entries.find((entry) => entry.cells[12] === '4200')?.cells[9], '2200');
});
test('敷金は管理表の貸方科目を使い前受金・賃貸売上にしない', () => {
  const input = source(75000, '2026-11-01', '2026-11-30', false);
  input.rows[0].depositId = 'deposit-1'; input.rows[0].postingAccountCode = '3600'; input.rows[0].postingSubaccountCode = '';
  const rows = buildRevenueEntries(input, accounts);
  assert.equal(rows.length, 1); assert.equal(rows[0].cells[12], '3600'); assert.equal(rows[0].cells[9], '75000');
});
test('仕訳を日付順・請求明細のテナント順に並べ、同じ科目は合算する', () => {
  const rent = buildRevenueEntries(source(10000, '2026-11-01', '2026-11-30'), accounts)[0].cells;
  const common = [...rent]; common[9] = '2200'; common[20] = '2200'; common[22] = '日本橋 テストテナント 共益費';
  const other = [...rent]; other[4] = '1402'; other[15] = '1402'; other[9] = '3300'; other[20] = '3300';
  const earlier = [...rent]; earlier[0] = '2026/10/31'; earlier[9] = '500'; earlier[20] = '500';
  const rows = consolidateRevenueRows([other, rent, common, earlier], '日本橋', [{ code: '1401', tenantName: 'テストテナント' }, { code: '1402', tenantName: '別テナント' }]);
  assert.deepEqual(rows.map((row) => [row[0], row[4], row[9], row[22]]), [
    ['2026/10/31', '1401', '500', '日本橋 テストテナント'],
    ['2026/11/01', '1401', '13200', '日本橋 テストテナント'],
    ['2026/11/01', '1402', '3300', '日本橋 別テナント'],
  ]);
});
test('契約が翌月分なら前月分の変動費も翌月分として計上する', () => {
  const input = source(10000, '2026-10-01', '2026-10-31');
  input.contractPeriod = { period_month_offset: 1, is_annual_billing: false, annual_billing_month: null, annual_start_offset: null };
  input.rows[0].values[2] = '株式会社テストテナント㈲';
  const variableValues = emptyValues(); variableValues[1] = '1401'; variableValues[2] = '株式会社テストテナント㈲'; variableValues[11] = '電気代'; variableValues[15] = '2000'; variableValues[18] = '課税';
  input.rows.push({ id: 'row-2', invoiceKey: 'invoice-1', values: variableValues, chargeType: '電気代', tenantId: 'tenant-1', tenantName: '株式会社テストテナント㈲', floor: '1F' });
  input.sheet.periodPatternByRow['row-2'] = 'period-2';
  input.sheet.periodRangeByPattern['period-2'] = { start: '2026-10-01', end: '2026-10-31' };
  const rows = buildRevenueEntries(input, [...accounts, { charge_type_name: '電気代', is_fixed_charge: false, revenue_account_code: '4100', revenue_subaccount_code: '1' }]);
  assert.deepEqual(rows.map((row) => [row.cells[0], row.cells[1], row.cells[12]]), [
    ['2026/11/01', '1530', '3160'], ['2026/12/01', '3160', '4100'],
    ['2026/11/01', '1530', '3160'], ['2026/12/01', '3160', '4100'],
  ]);
  assert.ok(rows.every((row) => row.cells[22] === '日本橋 テストテナント'));
  const consolidated = consolidateRevenueRows(rows.map((row) => row.cells), '日本橋', [{ code: '1401', tenantName: '株式会社テストテナント㈲' }]);
  assert.deepEqual(consolidated.map((row) => [row[0], row[9]]), [['2026/11/01', '13200'], ['2026/12/01', '13200']]);
});
