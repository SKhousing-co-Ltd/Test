// 請求書作成の金額の出し直しと、入金明細・請求明細への集計を確かめます。
import test from 'node:test';
import assert from 'node:assert/strict';
import { alignStatementTenantFloors, billingFloorForTenant, emptyValues, includeUnbilledCodes, invalidAmountRows, parseAmount, recalcInvoices, sortInvoiceCardsByTenants, statementChargeRows, statementRows, taxRateOf, type InvoiceRow } from './invoiceSheet.ts';

const line = (invoiceKey: string, index: number, amount: string, category: string, chargeType: string, first: Partial<Record<number, string>> = {}): InvoiceRow => {
  const values = emptyValues();
  values[15] = amount; values[18] = category;
  for (const [column, value] of Object.entries(first)) values[Number(column)] = value ?? '';
  return { id: `${invoiceKey}:${index}`, invoiceKey, values, chargeType, tenantId: invoiceKey.split(':')[0], tenantName: `名前${invoiceKey}`, floor: '2F' };
};

test('消費税は請求書ごとに、課税の明細の合計の10%を切り捨てる', () => {
  const rows = recalcInvoices([
    line('T1:C1', 0, '100,005', '課税', '賃料', { 1: 'A001', 2: 'テナントA', 4: '2026/9/30' }),
    line('T1:C1', 1, '20,000', '非課税', '共益費'),
    line('T1:C1', 2, '1,239', '課税', '電気代'),
    line('T1:C1', 3, '500', '不課税', 'その他'),
    line('T2:C2', 0, '9', '課税', '賃料', { 1: 'B001' }),
  ]);
  // 課税 101,244 → 10,124.4 → 10,124円。税抜は全明細の合計 121,744円。
  assert.deepEqual([rows[0].values[5], rows[0].values[6], rows[0].values[7]], ['121,744', '10,124', '131,868']);
  // 金額は請求書の最初の行だけに入れます。
  assert.deepEqual([rows[1].values[5], rows[1].values[6]], ['', '']);
  assert.deepEqual([rows[4].values[5], rows[4].values[6], rows[4].values[7]], ['9', '0', '9']);
  // 税率は課税の明細だけ10%です。
  assert.deepEqual(rows.map((row) => row.values[19]), ['10%', '', '10%', '', '10%']);
});

test('税区分を変えると、消費税と税率が変わる', () => {
  const rows = recalcInvoices([line('T1:C1', 0, '1,000', '課税', '賃料'), line('T1:C1', 1, '1,000', '課税', '共益費')]);
  assert.equal(rows[0].values[6], '200');
  const changed = recalcInvoices(rows.map((row, index) => index === 1 ? { ...row, values: row.values.map((value, column) => column === 18 ? '非課税' : value) } : row));
  assert.deepEqual([changed[0].values[5], changed[0].values[6], changed[0].values[7], changed[1].values[19]], ['2,000', '100', '2,100', '']);
  assert.equal(taxRateOf('不課税'), '');
});

test('金額は全角数字・マイナス記号も読み、数値として読めない値は保存前に止める', () => {
  assert.equal(parseAmount('１２，０００'), 12000);
  assert.equal(parseAmount('－500'), -500);
  assert.equal(parseAmount('△1,000'), -1000);
  assert.equal(parseAmount('1,000円'), 1000);
  assert.equal(parseAmount(''), 0);
  assert.equal(parseAmount('1-2'), null);
  const rows = recalcInvoices([line('T1:C1', 0, '1-2', '課税', '賃料'), line('T1:C1', 1, '－500', '課税', '値引')]);
  // 読めない金額は0として計算し（NaN にはしない）、保存前のチェックで見つけます。
  assert.deepEqual([rows[0].values[5], rows[0].values[6], rows[0].values[7]], ['-500', '-50', '-550']);
  assert.deepEqual(invalidAmountRows(rows).map((row) => row.id), ['T1:C1:0']);
});

test('入金明細・請求明細は、請求書1通を1行にして請求種別ごとに合計する', () => {
  const rows = statementRows([
    line('T1:C1', 0, '100,000', '課税', '賃料', { 1: 'A001', 2: 'テナントA（表示名）', 4: '2026/9/30' }),
    line('T1:C1', 1, '1,000', '課税', '電気代'),
    line('T1:C1', 2, '2,000', '課税', '電気代'),
    line('T2:C2', 0, '5,000', '非課税', '共益費', { 1: 'B001', 2: 'テナントB' }),
  ]);
  assert.deepEqual(rows.map((row) => [row.code, row.tenantName, row.amounts, row.subtotal, row.tax, row.total, row.dueDate]), [
    ['A001', 'テナントA（表示名）', { 賃料: 100000, 電気代: 3000 }, 103000, 10300, 113300, '2026/9/30'],
    ['B001', 'テナントB', { 共益費: 5000 }, 5000, 0, 5000, ''],
  ]);
});

test('複数コードの請求がない側も明細に表示する', () => {
  const billed = statementRows([line('T1:C1', 0, '10,000', '課税', '駐車料', { 1: '4136', 2: '天翔物産（固定費）', 12: '1' })]);
  const codes = [
    { billing_code_id: 'C1', tenant_id: 'T1', issue_code: '4136', recipient_name: '天翔物産（固定費）', invoice_display_name: null },
    { billing_code_id: 'C2', tenant_id: 'T1', issue_code: '4135', recipient_name: '天翔物産（変動費）', invoice_display_name: null },
  ];
  const rows = includeUnbilledCodes(billed, codes);
  assert.deepEqual(rows.map((row) => [row.code, row.tenantName, row.total]), [['4136', '天翔物産（固定費）', 11000], ['4135', '天翔物産（変動費）', 0]]);
  assert.equal(rows[1].amounts['駐車料'] ?? 0, 0);
  assert.equal(includeUnbilledCodes(rows, codes).length, 2);
});

test('駐車・駐輪の台数を請求書行から集計する', () => {
  const rows = statementRows([
    line('T1:C1', 0, '20,000', '課税', '駐車料', { 12: '2' }),
    line('T1:C1', 1, '3,000', '課税', '駐輪料', { 12: '3' }),
  ]);
  assert.deepEqual(rows[0].counts, { 駐車料: 2, 駐輪料: 3 });
});

test('発行済み請求書もテナント順に並べ、請求書番号は維持する', () => {
  const first = line('T1:C1', 0, '1,000', '課税', '賃料', { 0: '18' });
  const second = line('T2:C2', 0, '2,000', '課税', '賃料', { 0: '19' });
  const ordered = sortInvoiceCardsByTenants([first, second], ['T2', 'T1']);
  assert.deepEqual(ordered.map((row) => [row.invoiceKey, row.values[0]]), [['T2:C2', '19'], ['T1:C1', '18']]);
});

test('同一テナントの複数請求コードは保存したコード順で並ぶ', () => {
  const fixed = line('T1:C1', 0, '20,000', '課税', '駐車料', { 1: '4136', 0: '1' });
  const variable = line('T1:C2', 0, '10,000', '課税', 'その他', { 1: '4135', 0: '18' });
  const codeRank = new Map([['4135', 0], ['4136', 1]]);
  assert.deepEqual(sortInvoiceCardsByTenants([fixed, variable], ['T1'], codeRank).map((row) => [row.values[1], row.values[0]]), [['4135', '18'], ['4136', '1']]);
});

test('明細設定にない車庫証明手数料はその他に集計する', () => {
  const garage = line('T1:C1', 0, '10,000', '課税', '車庫証明発行手数料', { 1: '4135' });
  assert.deepEqual(statementRows(statementChargeRows([garage], new Set(['駐車料'])))[0].amounts, { その他: 10000 });
});

test('同じテナントでも請求コードが異なれば階を混ぜない', () => {
  const billed = statementRows([line('T1:C1', 0, '20,000', '課税', '駐車料', { 1: '4136' })]);
  billed[0].floor = '駐車場';
  const rows = includeUnbilledCodes(billed, [
    { billing_code_id: 'C1', tenant_id: 'T1', issue_code: '4136', recipient_name: '天翔物産（固定費）', invoice_display_name: null },
    { billing_code_id: 'C2', tenant_id: 'T1', issue_code: '4135', recipient_name: '天翔物産（変動費）', invoice_display_name: null },
  ]);
  rows[1].floor = '';
  assert.deepEqual(alignStatementTenantFloors(rows).map((row) => row.floor), ['駐車場', '']);
});

test('同じ請求コードの複数階は合わせて表示する', () => {
  const rows = statementRows([line('T1:C1', 0, '20,000', '課税', '賃料', { 1: '4136' }), line('T1:C2', 0, '10,000', '課税', '賃料', { 1: '4136' })]);
  rows[0].floor = '3'; rows[1].floor = '4';
  assert.deepEqual(alignStatementTenantFloors(rows).map((row) => row.floor), ['3・4', '3・4']);
});

test('貸室がある場合は貸室の階だけを表示する', () => {
  assert.equal(billingFloorForTenant([{ floorLabel: '3F', unitType: 'office' }, { floorLabel: '4F', unitType: 'office' }, { floorLabel: '駐車場', unitType: 'parking' }]), '3・4');
  assert.equal(billingFloorForTenant([{ floorLabel: '駐車場', unitType: 'parking' }]), 'Ⓟ');
  assert.equal(billingFloorForTenant([{ floorLabel: null, unitType: 'bicycle_parking' }]), '駐輪場');
  assert.equal(billingFloorForTenant([{ floorLabel: null, unitType: 'antenna' }]), 'アンテナ');
  assert.equal(billingFloorForTenant([{ floorLabel: null, unitType: 'signage' }]), 'その他');
});
