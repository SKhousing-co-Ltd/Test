// 請求書作成の組み立てで、契約の請求条件（入金期日・請求期間・年払い）が反映されることを確かめます。
import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import { aggregateMeterLines, alignCrossBillingRows, annualRecognitionRows, previousAnnualRecognitionRows, applyCurrentBillingDisplayNames, billingFloorForTenant, buildInvoiceSheet, invoiceNumberForUnitAssignments, leaseContractUnitIdsForPhysicalUnits, mergeMissingZeroSurchargeRows, orderInvoiceCardsByTenants, reorderInvoiceCards, resolveCrossAssetRows, splitAnnualBillingTotals, statementRows, type InvoiceRow, type InvoiceSheet, type MeterLine } from './invoiceSheet.ts';

test('storage rent is billed as warehouse fee and a storage-only tenant has warehouse floor', async () => {
  const storage = { ...source('c1', 'A', 10000), unit_type: 'storage', monthly_common_charge_amount: 3000 };
  const { sheet } = await buildInvoiceSheet(fakeClient({ billing_code: [code('A', '1001')], lease_contract: [terms('c1')] }, [storage]), 'p', 'property', 2026, 10);
  assert.deepEqual(sheet.rows.map((row) => [row.values[11], row.values[15]]), [['倉庫料', '10,000'], ['倉庫料', '3,000']]);
  assert.equal(sheet.rows[0].floor, '倉庫');
  assert.equal(billingFloorForTenant([{ floorLabel: '1F', unitType: 'office' }, { floorLabel: 'B1F', unitType: 'storage' }]), '1');
});

test('office and storage held by one tenant keep office common charge separate from storage fee', async () => {
  const office = { ...source('office', 'A', 511212), monthly_common_charge_amount: 201188 };
  const storage = { ...source('storage', 'A', 77900), unit_type: 'storage', unit_code: '1F倉庫', monthly_common_charge_amount: 172980 };
  const { sheet } = await buildInvoiceSheet(fakeClient({ billing_code: [code('A', '2702')], lease_contract: [terms('office'), terms('storage')] }, [office, storage]), 'p', '神戸', 2026, 12);
  assert.deepEqual(sheet.rows.map((row) => [row.values[11], row.values[15]]), [
    ['賃料', '511,212'], ['共益費', '201,188'], ['倉庫料', '77,900'], ['倉庫料', '172,980'],
  ]);
});

const meterLine = (patch: Partial<MeterLine> = {}): MeterLine => ({ lineItemId: 'electricity', name: '電気代', chargeType: '電気代', invoiceNo: 1, usage: 0, unit: 'kWh', unitPrice: 30, amount: 0, periodPatternId: 'monthly', note: '', isMeterCalculated: true, ...patch });

test('同じ水道項目の9月分と10月分は別々の請求行にする', () => {
  const lines = aggregateMeterLines([
    meterLine({ lineItemId: 'water', name: '水道代', chargeType: '水道代', periodPatternId: 'kanameter-period:water:2026-09-01:2026-09-30', usage: 59, amount: 37406 }),
    meterLine({ lineItemId: 'water', name: '水道代', chargeType: '水道代', periodPatternId: 'kanameter-period:water:2026-10-01:2026-10-31', usage: 44, amount: 27896 }),
  ]);
  assert.deepEqual(lines.map((line) => [line.periodPatternId, line.amount]), [
    ['kanameter-period:water:2026-09-01:2026-09-30', 37406],
    ['kanameter-period:water:2026-10-01:2026-10-31', 27896],
  ]);
});

test('同じ請求明細項目の検針計算と定額を1行にまとめ、単価を非表示にする', () => {
  const result = aggregateMeterLines([
    meterLine({ usage: 100, unitPrice: 30, amount: 3000 }),
    meterLine({ usage: null, unit: '', unitPrice: null, amount: 1000, isMeterCalculated: false }),
  ]);
  assert.equal(result.length, 1);
  assert.deepEqual({ usage: result[0].usage, unitPrice: result[0].unitPrice, amount: result[0].amount }, { usage: 100, unitPrice: null, amount: 4000 });
});

test('同じ請求明細項目の検針計算が同一単価なら、合算後も単価を表示する', () => {
  const result = aggregateMeterLines([
    meterLine({ usage: 100, amount: 3000 }),
    meterLine({ usage: 50, amount: 1500 }),
  ]);
  assert.deepEqual({ usage: result[0].usage, unitPrice: result[0].unitPrice, amount: result[0].amount }, { usage: 150, unitPrice: 30, amount: 4500 });
});

test('分類で別行表示を指定した明細は小分類ごとに合算する', () => {
  const result = aggregateMeterLines([
    meterLine({ sourceId: 'light', separateInvoiceLine: true, usage: 100, amount: 3000 }),
    meterLine({ sourceId: 'air', separateInvoiceLine: true, usage: 50, amount: 1500 }),
    meterLine({ sourceId: 'light', separateInvoiceLine: true, usage: 10, amount: 300 }),
  ]);
  assert.deepEqual(result.map((line) => line.amount), [3300, 1500]);
});

test('タグ別に確定した明細は同じ請求項目でもタグごとにまとめる', () => {
  const result = aggregateMeterLines([
    meterLine({ invoiceTagId: 'light', invoiceTagName: '電灯', usage: 10, amount: 300 }),
    meterLine({ invoiceTagId: 'oa', invoiceTagName: 'Ｏ Ａ', usage: 20, amount: 600 }),
    meterLine({ invoiceTagId: 'light', invoiceTagName: '電灯', usage: 5, amount: 150 }),
  ]);
  assert.deepEqual(result.map((line) => [line.invoiceTagName, line.usage, line.amount]), [
    ['電灯', 15, 450], ['Ｏ Ａ', 20, 600],
  ]);
  assert.deepEqual(result.map((line) => line.name), ['電気代', '電気代']);
});

test('同じ請求明細項目でも通常分と前倒し分は別行にする', () => {
  const result = aggregateMeterLines([
    meterLine({ name: '電気代', usage: 100, amount: 3000 }),
    meterLine({ name: '電気代（前倒し）', usage: 20, amount: 600, isAdvance: true }),
  ]);
  assert.deepEqual(result.map((line) => [line.name, line.usage, line.amount]), [
    ['電気代', 100, 3000], ['電気代（前倒し）', 20, 600],
  ]);
});

test('同じ請求明細項目でも検針単価が異なる場合は単価を非表示にする', () => {
  const result = aggregateMeterLines([
    meterLine({ usage: 100, unitPrice: 30, amount: 3000 }),
    meterLine({ usage: 50, unitPrice: 35, amount: 1750 }),
  ]);
  assert.deepEqual({ usage: result[0].usage, unitPrice: result[0].unitPrice, amount: result[0].amount }, { usage: 150, unitPrice: null, amount: 4750 });
});

test('データ分割した変動費は同じ請求明細項目でも分割行ごとに表示する', () => {
  const result = aggregateMeterLines([
    meterLine({ splitRowNo: 1, usage: 1236, amount: 41990 }),
    meterLine({ splitRowNo: 2, usage: 1, amount: 37 }),
    meterLine({ splitRowNo: 1, usage: 329, amount: 10535 }),
  ]);
  assert.deepEqual(result.map((line) => ({ row: line.splitRowNo, usage: line.usage, amount: line.amount })), [
    { row: 1, usage: 1565, amount: 52525 },
    { row: 2, usage: 1, amount: 37 },
  ]);
});

const invoiceRow = (invoiceKey: string, tenantId: string, line: string, invoiceNumber = ''): InvoiceRow => {
  const values = Array.from({ length: 21 }, () => ''); values[0] = invoiceNumber; values[11] = line;
  return { id: `${invoiceKey}-${line}`, invoiceKey, values, chargeType: '', tenantId, tenantName: tenantId, floor: '' };
};

test('請求書カードを移動すると明細をまとめたまま請求書番号を上から振り直す', () => {
  const rows = [invoiceRow('a', 'A', '賃料', '1'), invoiceRow('a', 'A', '水道代'), invoiceRow('b', 'B', '賃料', '2')];
  const reordered = reorderInvoiceCards(rows, ['b', 'a']);
  assert.deepEqual(reordered.map((row) => [row.invoiceKey, row.values[0], row.values[11]]), [
    ['b', '1', '賃料'], ['a', '2', '賃料'], ['a', '', '水道代'],
  ]);
});

test('保存済みテナント順を請求書カードへ反映し、同じテナントの複数請求書は元の順を保つ', () => {
  const rows = [invoiceRow('a1', 'A', '賃料', '1'), invoiceRow('a2', 'A', '水道代', '2'), invoiceRow('b', 'B', '賃料', '3')];
  const reordered = orderInvoiceCardsByTenants(rows, ['B', 'A']);
  assert.deepEqual(reordered.map((row) => [row.invoiceKey, row.values[0]]), [['b', '1'], ['a1', '2'], ['a2', '3']]);
});

test('保存済み請求書へ、確定後に増えた0円の電気代増額分を追加する', () => {
  const savedRow = invoiceRow('a', 'A', '電気代', '1'); savedRow.values[15] = '1,000';
  const surcharge = invoiceRow('a', 'A', '電気代増額分'); surcharge.chargeType = '電気代増額分'; surcharge.values[12] = '100'; surcharge.values[13] = 'kWh'; surcharge.values[15] = '0';
  const sheet = (rows: InvoiceRow[]): InvoiceSheet => ({ rows, duePatternByInvoice: {}, dueDateByPattern: {}, periodPatternByRow: {}, periodRangeByPattern: {}, invoiceNote: '', showInvoiceNote: false });
  const merged = mergeMissingZeroSurchargeRows(sheet([savedRow]), sheet([savedRow, surcharge]));
  assert.deepEqual(merged.rows.map((row) => [row.values[11], row.values[15]]), [['電気代', '1,000'], ['電気代増額分', '0']]);
  assert.equal(mergeMissingZeroSurchargeRows(merged, sheet([savedRow, surcharge])).rows.length, 2);
});

test('データ分割した変動費は検針契約行の請求区画に設定した請求書へ載せる', () => {
  const assignments = [
    { lease_contract_unit_id: null, lease_contract_billing_unit_id: 'billing-a', invoice_number: 2 },
    { lease_contract_unit_id: null, lease_contract_billing_unit_id: 'billing-b', invoice_number: 3 },
  ];
  assert.equal(invoiceNumberForUnitAssignments(assignments, [], ['billing-a'], new Map()), 2);
  assert.equal(invoiceNumberForUnitAssignments(assignments, [], ['billing-b'], new Map()), 3);
  assert.equal(invoiceNumberForUnitAssignments(assignments, [], [], new Map()), 1);
});

test('変動費の物理区画IDを請求書分割の契約区画IDへ変換する', () => {
  const mapping = new Map([
    ['physical-a', ['lease-a-current', 'lease-a-past']],
    ['physical-b', ['lease-b']],
  ]);
  assert.deepEqual(
    leaseContractUnitIdsForPhysicalUnits(['physical-a', 'physical-b', 'physical-a'], mapping),
    ['lease-a-current', 'lease-a-past', 'lease-b'],
  );
});

// Supabase のクエリを真似た最小の偽クライアントです。テーブルごとに決めた行を返します。
function fakeClient(tables: Record<string, unknown[]>, rentRoll: unknown[]): SupabaseClient {
  const query = (data: unknown) => {
    const result = { data, error: null };
    const chain: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'in', 'order', 'gte', 'lte', 'lt', 'gt', 'is', 'neq', 'limit']) chain[method] = () => chain;
    chain.maybeSingle = async () => ({ data: Array.isArray(data) ? data[0] ?? null : data, error: null });
    chain.single = chain.maybeSingle;
    chain.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => Promise.resolve(result).then(resolve, reject);
    return chain;
  };
  return { from: (table: string) => query(tables[table] ?? []), rpc: (name: string) => query(name === 'rent_roll_list_with_terms_at_date' ? rentRoll : []) } as unknown as SupabaseClient;
}

test('保存済み請求書の件名はテナントコード一覧の設定を優先する', async () => {
  const row = invoiceRow('a', 'A', '賃料', '1'); row.values[1] = '1001'; row.values[2] = '旧表示名'; row.values[3] = '旧件名';
  const client = fakeClient({ billing_code: [{ issue_code: '1001', invoice_display_name: '新表示名', recipient_name: '元の名称', invoice_subject: '新件名' }] }, []);
  const [updated] = await applyCurrentBillingDisplayNames(client, 'property', [row]);
  assert.equal(updated.values[2], '新表示名');
  assert.equal(updated.values[3], '新件名');
});

test('発行先で修正した他ビル分の金額を元ビルの請求明細へ反映する', async () => {
  const physical = invoiceRow('south', 'A', '駐車料', '1');
  physical.values[1] = '2001'; physical.values[15] = '10,000'; physical.values[18] = '課税';
  physical.billedByAssetId = 'north'; physical.sourceAssetId = 'south';
  const issued = { ...physical, id: 'north:cross:south:south-駐車料', invoiceKey: 'north', sourceRowId: physical.id, values: [...physical.values] };
  issued.values[15] = '12,000';
  const sheet: InvoiceSheet = { rows: [issued], duePatternByInvoice: {}, dueDateByPattern: {}, periodPatternByRow: {}, periodRangeByPattern: {}, invoiceNote: '', showInvoiceNote: false };
  const client = fakeClient({ tenant_invoice_sheet: [{ sheet }] }, []);
  const [resolved] = await resolveCrossAssetRows(client, 'south', 2026, 11, [physical]);
  assert.equal(resolved.values[15], '12,000');
  assert.equal(statementRows([resolved])[0].total, 13200);
});

test('保存済みの他ビル請求行も主契約コードと元契約の期間へ更新する', () => {
  const old = invoiceRow('old', 'A', '郡山南 駐車料');
  old.sourceContractId = 'south-contract'; old.sourceAssetId = 'south'; old.sourceRowId = 'old-source';
  old.values[10] = '未設定';
  const latest = { ...old, id: 'new', values: [...old.values] };
  latest.values[11] = '駐車料'; latest.values[10] = '2026/11/1～2026/11/30分';
  const sheet = (rows: InvoiceRow[]): InvoiceSheet => ({ rows, duePatternByInvoice: {}, dueDateByPattern: {}, periodPatternByRow: {}, periodRangeByPattern: {}, invoiceNote: '', showInvoiceNote: false });
  const aligned = alignCrossBillingRows(sheet([old]), sheet([latest]));
  assert.equal(aligned.rows[0].values[11], '駐車料');
  assert.equal(aligned.rows[0].values[10], '2026/11/1～2026/11/30分');
  const source = { ...old, billedByAssetId: 'north', sourceRowId: undefined, values: [...old.values] };
  source.values[1] = '2001';
  const corrected = { ...source, values: [...source.values] }; corrected.values[1] = '1001';
  assert.equal(alignCrossBillingRows(sheet([source]), sheet([corrected])).rows[0].values[1], '1001');
});

test('南館の駐車料を北館の請求書へ別行で載せ、売上明細は南館へ残す', async () => {
  const tables: Record<string, Array<Record<string, unknown>>> = {
    billing_code: [
      { ...code('A', '1001'), property_id: 'north', is_active: true },
      { ...code('A', '2001'), billing_code_id: 'bc-south', property_id: 'south', is_active: true },
    ],
    lease_contract: [terms('cn'), terms('cs', { period_month_offset: 0 })],
    lease_contract_cross_asset_billing: [{ lease_contract_id: 'cs', main_lease_contract_id: 'cn' }],
    lease_contract_unit: [
      { lease_contract_unit_id: 'un', lease_contract_id: 'cn', unit: { unit_id: 'north-unit', property_id: 'north', unit_code: 'N1', unit_name: '貸室' } },
      { lease_contract_unit_id: 'us', lease_contract_id: 'cs', unit: { unit_id: 'south-unit', property_id: 'south', unit_code: 'S1', unit_name: '駐車場' } },
    ],
    asset_master: [{ asset_id: 'south', asset_name: '郡山南', short_name: '南館' }],
  };
  const rolls = {
    north: [{ ...source('cn', 'A', 100000), unit_id: 'north-unit', unit_code: 'N1' }],
    south: [{ ...source('cs', 'A', 0), unit_id: 'south-unit', unit_code: 'S1', unit_type: 'parking', monthly_parking_amount: 5000 }],
  };
  const query = (table: string) => {
    let rows = tables[table] ?? [];
    const chain: Record<string, unknown> = {};
    chain.select = () => chain;
    chain.eq = (key: string, value: unknown) => { rows = rows.filter((row) => key === 'unit.property_id' ? (row.unit as { property_id?: string } | undefined)?.property_id === value : row[key] === value); return chain; };
    chain.in = (key: string, values: unknown[]) => { rows = rows.filter((row) => values.includes(row[key])); return chain; };
    chain.order = () => chain;
    chain.maybeSingle = async () => ({ data: rows[0] ?? null, error: null });
    chain.single = chain.maybeSingle;
    chain.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(resolve, reject);
    return chain;
  };
  const client = { from: query, rpc: (name: string, args: { p_property_id?: string }) => ({ data: name === 'rent_roll_list_with_terms_at_date' ? rolls[args.p_property_id as keyof typeof rolls] ?? [] : [], error: null }) } as unknown as SupabaseClient;
  const south = (await buildInvoiceSheet(client, 'south', '南館', 2026, 11)).sheet.rows;
  const north = (await buildInvoiceSheet(client, 'north', '北館', 2026, 11)).sheet.rows;
  assert.equal(south.length, 1);
  assert.equal(south[0].billedByAssetId, 'north');
  assert.equal(south[0].values[1], '1001');
  assert.equal(south[0].values[10], '2026/11/1～2026/11/30分');
  assert.deepEqual(north.map((row) => [row.values[11], row.values[15], row.sourceAssetId]), [
    ['賃料', '100,000', 'north'], ['駐車料', '5,000', 'south'],
  ]);
  assert.equal(north[0].values[10], '2026/12/1～2026/12/31分');
  assert.equal(north[1].values[10], '2026/11/1～2026/11/30分');
  assert.equal(statementRows(north.filter((row) => row.sourceAssetId === 'north'))[0].total, 110000);
  assert.equal(statementRows(south)[0].total, 5500);
});

const source = (contractId: string, tenantId: string, rent: number) => ({ unit_id: `u-${contractId}`, unit_code: `10${contractId}`, unit_name: null, floor_label: '1F', unit_type: 'office', lease_contract_id: contractId, tenant_id: tenantId, tenant_name: `テナント${tenantId}`, monthly_rent_amount: rent, monthly_common_charge_amount: null, monthly_parking_amount: null, other_monthly_amount: null });
const terms = (contractId: string, overrides: Record<string, unknown> = {}) => ({ lease_contract_id: contractId, due_month_offset: 0, due_day_of_month: 0, due_holiday_adjustment: 'previous', period_month_offset: 1, is_annual_billing: false, annual_billing_month: null, annual_start_offset: null, ...overrides });
const code = (tenantId: string, issue: string) => ({ billing_code_id: `bc-${tenantId}`, tenant_id: tenantId, issue_code: issue, is_primary: true, invoice_display_name: null, invoice_subject: null });

test('請求先コードが1件だけならメイン未設定でも請求書に割り当てる', async () => {
  const onlyCode = { ...code('A', '4423'), is_primary: false };
  const row = (await buildInvoiceSheet(
    fakeClient({ billing_code: [onlyCode], lease_contract: [terms('c1')] }, [source('c1', 'A', 100000)]),
    'p', '物件', 2026, 10,
  )).sheet.rows[0];
  assert.equal(row.values[1], '4423');
  assert.match(row.invoiceKey, /:bc-A:single$/);
});

test('ビルの明細項目にない請求を「その他」のテナントコードへ割り当てる', async () => {
  const primary = code('A', '4135');
  const other = { ...code('A', '4136'), billing_code_id: 'bc-other', is_primary: false };
  const rows = (await buildInvoiceSheet(fakeClient({
    billing_code: [primary, other],
    billing_code_allocation_group: [{ tenant_id: 'A', allocation_mode: 'line_item', other_billing_code_id: 'bc-other', asset_id: 'p' }],
    billing_charge_type: [{ billing_charge_type_id: 'rent-type', charge_type_name: '賃料' }],
    asset_billing_line_item: [{ asset_billing_line_item_id: 'rent-item', billing_charge_type_id: 'rent-type', line_item_name: '賃料', display_name: '賃料' }],
    billing_code_line_item_allocation: [{ billing_code_id: 'bc-A', line_item: { asset_billing_line_item_id: 'rent-item', billing_charge_type_id: 'rent-type' }, group: { tenant_id: 'A' } }],
    lease_contract: [terms('c1')],
  }, [{ ...source('c1', 'A', 100000), other_monthly_amount: 1000 }]), 'p', '物件', 2026, 10)).sheet.rows;
  assert.deepEqual(rows.map((row) => [row.values[11], row.values[1]]), [['賃料', '4135'], ['その他', '4136']]);
});

test('既定の条件：当月末日（土日祝は前日）・翌月分', async () => {
  const client = fakeClient({ billing_code: [code('A', '1001')], lease_contract: [terms('c1')] }, [source('c1', 'A', 100000)]);
  const { sheet, termsNotice } = await buildInvoiceSheet(client, 'p', '物件', 2026, 10);
  const row = sheet.rows[0];
  assert.equal(row.values[4], '2026/10/30');
  assert.equal(row.values[10], '2026/11/1～2026/11/30分');
  assert.equal(row.values[15], '100,000');
  assert.equal(termsNotice, '');
});

test('看板契約のその他月額は請求書で看板料として表示する', async () => {
  const signage = { ...source('c1', 'A', 0), unit_type: 'signage', monthly_rent_amount: null, other_monthly_amount: 30000 };
  const client = fakeClient({ billing_code: [code('A', '1001')], lease_contract: [terms('c1')] }, [signage]);
  const { sheet } = await buildInvoiceSheet(client, 'p', '物件', 2026, 10);
  assert.equal(sheet.rows[0].values[11], '看板料');
  assert.equal(sheet.rows[0].values[15], '30,000');
  assert.equal(sheet.rows[0].chargeType, '看板料');
});

test('看板料のデータ分割を選ぶと2枚を別行にし、選ばなければ合算する', async () => {
  const signs = [
    { ...source('sign1', 'A', 0), unit_type: 'signage', monthly_rent_amount: null, other_monthly_amount: 15000 },
    { ...source('sign2', 'A', 0), unit_type: 'signage', monthly_rent_amount: null, other_monthly_amount: 22000 },
  ];
  const contracts = (split: boolean) => [
    { meter_reading_contract_id: 'm1', tenant_id: 'A', row_no: 1, split_items: split ? ['signage'] : [], units: [{ unit_id: 'u-sign1' }] },
    { meter_reading_contract_id: 'm2', tenant_id: 'A', row_no: 2, split_items: split ? ['signage'] : [], units: [{ unit_id: 'u-sign2' }] },
  ];
  const tables = { billing_code: [code('A', '1001')], lease_contract: [terms('sign1'), terms('sign2')] };
  const combined = (await buildInvoiceSheet(fakeClient({ ...tables, meter_reading_contract: contracts(false) }, signs), 'p', '物件', 2026, 12)).sheet;
  assert.deepEqual(combined.rows.map((row) => [row.values[11], row.values[15]]), [['看板料', '37,000']]);
  const separate = (await buildInvoiceSheet(fakeClient({ ...tables, meter_reading_contract: contracts(true) }, signs), 'p', '物件', 2026, 12)).sheet;
  assert.deepEqual(separate.rows.map((row) => [row.values[11], row.values[15]]), [['看板料', '15,000'], ['看板料', '22,000']]);
});

test('駐輪場の駐車料金額列は駐輪場利用料として請求する', async () => {
  const bicycle = { ...source('c1', 'A', 0), unit_type: 'bicycle_parking', monthly_rent_amount: null, monthly_parking_amount: 1000 };
  const client = fakeClient({ billing_code: [code('A', '1001')], lease_contract: [terms('c1')] }, [bicycle]);
  const { sheet } = await buildInvoiceSheet(client, 'p', '物件', 2026, 12);
  assert.equal(sheet.rows[0].values[11], '駐輪場利用料');
  assert.equal(sheet.rows[0].values[15], '1,000');
  assert.equal(sheet.rows[0].values[13], '台');
});

test('同じ請求書の賃料を看板料より先に表示する', async () => {
  const signage = { ...source('c2', 'A', 0), unit_type: 'signage', monthly_rent_amount: null, other_monthly_amount: 30000 };
  const client = fakeClient({ billing_code: [code('A', '1001')], lease_contract: [terms('c1'), terms('c2')] }, [signage, source('c1', 'A', 100000)]);
  const { sheet } = await buildInvoiceSheet(client, 'p', '物件', 2026, 10);
  assert.deepEqual(sheet.rows.map((row) => row.values[11]), ['賃料', '看板料']);
});

test('分割した固定費は明細項目順を優先し、同じ項目内は分割行順にする', async () => {
  const first = { ...source('c1', 'A', 90000), monthly_parking_amount: 1000 };
  const second = source('c2', 'A', 120000);
  const meterContracts = [
    { meter_reading_contract_id: 'm1', tenant_id: 'A', row_no: 1, split_items: ['rent'], invoice_note: '12.97坪', units: [{ unit_id: 'u-c2' }] },
    { meter_reading_contract_id: 'm2', tenant_id: 'A', row_no: 2, split_items: ['rent'], invoice_note: '9.08坪', units: [{ unit_id: 'u-c1' }] },
  ];
  const client = fakeClient({ billing_code: [code('A', '1001')], lease_contract: [terms('c1'), terms('c2')], meter_reading_contract: meterContracts }, [first, second]);
  const rows = (await buildInvoiceSheet(client, 'p', '物件', 2026, 10)).sheet.rows;
  assert.deepEqual(rows.map((row) => [row.values[11], row.values[15], row.values[20]]), [
    ['賃料', '120,000', '12.97坪'],
    ['賃料', '90,000', '9.08坪'],
    ['駐車料', '1,000', ''],
  ]);
});

test('明細項目で独立させた請求書を優先し、その他の明細は区画の請求書へ分ける', async () => {
  const first = { ...source('c1', 'A', 100000), other_monthly_amount: 1000 };
  const second = { ...source('c2', 'A', 200000), other_monthly_amount: 2000 };
  const tables = {
    billing_code: [code('A', '1001')],
    lease_contract: [terms('c1'), terms('c2')],
    lease_contract_unit: [
      { lease_contract_unit_id: 'lcu1', lease_contract_id: 'c1', unit: { unit_code: '10c1', unit_name: '区画A' } },
      { lease_contract_unit_id: 'lcu2', lease_contract_id: 'c2', unit: { unit_code: '10c2', unit_name: '区画B' } },
    ],
    billing_charge_type: [
      { billing_charge_type_id: 'rent-type', charge_type_name: '賃料', is_active: true },
      { billing_charge_type_id: 'other-type', charge_type_name: 'その他月額', is_active: true },
    ],
    asset_billing_line_item: [
      { asset_billing_line_item_id: 'rent-item', billing_charge_type_id: 'rent-type', line_item_name: '賃料', display_name: '賃料' },
      { asset_billing_line_item_id: 'other-item', billing_charge_type_id: 'other-type', line_item_name: 'その他月額', display_name: 'その他月額' },
    ],
    billing_invoice_split_setting: [{
      billing_code_id: 'bc-A', split_mode: 'line_item_unit', split_count: 3,
      assignments: [{ asset_billing_line_item_id: 'rent-item', lease_contract_unit_id: null, lease_contract_billing_unit_id: null, invoice_number: 1 }],
      unitAssignments: [
        { lease_contract_unit_id: 'lcu1', lease_contract_billing_unit_id: null, invoice_number: 2 },
        { lease_contract_unit_id: 'lcu2', lease_contract_billing_unit_id: null, invoice_number: 3 },
      ],
    }],
  };
  const rows = (await buildInvoiceSheet(fakeClient(tables, [first, second]), 'p', '物件', 2026, 10)).sheet.rows;
  const cards = [...new Set(rows.map((row) => row.invoiceKey))].map((key) => rows.filter((row) => row.invoiceKey === key).map((row) => [row.values[11], row.values[15]]));
  assert.deepEqual(cards, [
    [['賃料', '300,000']],
    [['その他', '1,000']],
    [['その他', '2,000']],
  ]);
});

test('年払いは請求月に12カ月分を1行、他の月に0円を1行表示する', async () => {
  const tables = { billing_code: [code('A', '1001')], lease_contract: [terms('c1', { is_annual_billing: true, annual_billing_month: 10, annual_start_offset: 1 })] };
  const octoberSheet = (await buildInvoiceSheet(fakeClient(tables, [source('c1', 'A', 100000)]), 'p', '物件', 2026, 10)).sheet;
  assert.equal(octoberSheet.rows.length, 1);
  assert.equal(octoberSheet.rows[0].values[10], '2026/11/1～2027/10/31分');
  assert.equal(octoberSheet.rows[0].values[11], '賃料');
  assert.equal(octoberSheet.rows[0].values[14], '100,000');
  assert.equal(octoberSheet.rows[0].values[15], '1,200,000');
  assert.equal(octoberSheet.rows[0].values[20], '2026/11/1～2027/10/31分（年払い）');
  assert.equal(octoberSheet.rows[0].values[5], '1,200,000');
  assert.equal(annualRecognitionRows(octoberSheet.rows, '2026-10-01').length, 0);
  assert.equal(statementRows(octoberSheet.rows)[0].total, 1320000);
  assert.deepEqual(octoberSheet.annualBillingAllocations?.[0], {
    invoiceKey: octoberSheet.rows[0].invoiceKey,
    currentMonth: { net: 100000, tax: 10000, total: 110000 },
    prepaid: { net: 1100000, tax: 110000, total: 1210000 },
    monthlyRecognition: { net: 100000, tax: 10000, total: 110000 },
  });
  const november = (await buildInvoiceSheet(fakeClient(tables, [source('c1', 'A', 100000)]), 'p', '物件', 2026, 11)).sheet.rows[0];
  assert.equal(november.values[10], '');
  assert.equal(november.values[11], '賃料');
  assert.equal(november.values[15], '0');
  assert.equal(november.values[14], '');
  assert.equal(november.values[20], '2026/11/1～2027/10/31分請求済');
  assert.deepEqual(november.annualBilling, { role: 'recognition', monthlyNetAmount: 100000, accountingNetAmount: 100000, periodStart: '2026/11/1', periodEnd: '2027/10/31', billedMonth: '2026-10-01' });
  const recognitionStatement = annualRecognitionRows([november], '2026-11-01');
  assert.deepEqual(recognitionStatement.map((row) => [row.subtotal, row.tax]), [[100000, 10000]]);
  assert.equal(recognitionStatement[0].tenantName, 'テナントA');
  assert.equal(recognitionStatement[0].annualBillingLabel, '※2026年10月請求分');
});

test('年払いの11カ月分は税抜・消費税・税込のすべてを11で割り切れ、最初の1カ月で端数を調整する', () => {
  const split = splitAnnualBillingTotals(1200013);
  assert.equal(split.prepaid.net % 11, 0);
  assert.equal(split.prepaid.tax % 11, 0);
  assert.equal(split.prepaid.total % 11, 0);
  assert.equal(split.currentMonth.net + split.prepaid.net, 1200013);
  assert.equal(split.currentMonth.tax + split.prepaid.tax, Math.floor(1200013 * 0.1));
  assert.equal(split.currentMonth.total + split.prepaid.total, 1200013 + Math.floor(1200013 * 0.1));
});

test('当月開始の年払いは請求月から年払い表に表示する', async () => {
  const tables = { billing_code: [code('A', '1001')], lease_contract: [terms('c1', { is_annual_billing: true, annual_billing_month: 10, annual_start_offset: 0 })] };
  const billed = (await buildInvoiceSheet(fakeClient(tables, [source('c1', 'A', 100003)]), 'p', '物件', 2026, 10)).sheet;
  assert.deepEqual(annualRecognitionRows(billed.rows, '2026-10-01').map((row) => [row.subtotal, row.tax]), [[100003, 10003]]);
  const next = (await buildInvoiceSheet(fakeClient(tables, [source('c1', 'A', 100003)]), 'p', '物件', 2026, 11)).sheet;
  assert.deepEqual(annualRecognitionRows(next.rows, '2026-11-01').map((row) => [row.subtotal, row.tax]), [[100003, 10000]]);
});

test('年払い請求は前年の12か月も翌年の12か月も選べる', async () => {
  const previous = { billing_code: [code('A', '1001')], lease_contract: [terms('c1', { is_annual_billing: true, annual_billing_month: 10, annual_start_offset: -21 })] };
  const past = (await buildInvoiceSheet(fakeClient(previous, [source('c1', 'A', 100000)]), 'p', '物件', 2026, 10)).sheet;
  assert.equal(past.rows[0].values[10], '2025/1/1～2025/12/31分');
  assert.equal(past.rows[0].values[15], '1,200,000');
  assert.deepEqual(annualRecognitionRows(past.rows, '2026-10-01'), []);
  const next = { billing_code: [code('A', '1001')], lease_contract: [terms('c1', { is_annual_billing: true, annual_billing_month: 10, annual_start_offset: 3 })] };
  const future = (await buildInvoiceSheet(fakeClient(next, [source('c1', 'A', 100000)]), 'p', '物件', 2026, 10)).sheet;
  assert.equal(future.rows[0].values[10], '2027/1/1～2027/12/31分');
});

test('請求月一括計上の年払いは月次計上表に載せない', async () => {
  const tables = { billing_code: [code('A', '1001')], lease_contract: [terms('c1', { is_annual_billing: true, annual_billing_month: 6, annual_start_offset: -11, recognize_on_invoice: true })] };
  const july = (await buildInvoiceSheet(fakeClient(tables, [source('c1', 'A', 100000)]), 'p', '物件', 2026, 7)).sheet.rows;
  assert.equal(july[0].annualBilling?.recognizeOnInvoice, true);
  assert.deepEqual(annualRecognitionRows(july, '2026-07-01'), []);
  const june = (await buildInvoiceSheet(fakeClient(tables, [source('c1', 'A', 100000)]), 'p', '物件', 2027, 6)).sheet.rows;
  assert.equal(june[0].annualBilling?.recognizeOnInvoice, true);
  assert.deepEqual(annualRecognitionRows(june, '2027-06-01'), []);
});

test('12月の次年度年払い請求と前年度年払いの12月計上を両立する', async () => {
  const tables = { billing_code: [code('A', '1001')], lease_contract: [terms('c1', { is_annual_billing: true, annual_billing_month: 12, annual_start_offset: 1 })] };
  const previous = (await buildInvoiceSheet(fakeClient(tables, [source('c1', 'A', 100000)]), 'p', '物件', 2025, 12)).sheet.rows;
  const current = (await buildInvoiceSheet(fakeClient(tables, [source('c1', 'A', 100000)]), 'p', '物件', 2026, 12)).sheet.rows;
  assert.deepEqual(annualRecognitionRows(current, '2026-12-01'), []);
  assert.deepEqual(previousAnnualRecognitionRows(current, previous, '2026-12-01').map((row) => [row.subtotal, row.tax, row.annualBillingLabel]), [[100000, 10000, '※2025年12月請求分']]);
});

test('翌年6月後払いの年払いは前年7月から毎月の計上表に載る', async () => {
  const tables = { billing_code: [code('A', '1001')], lease_contract: [terms('c1', { is_annual_billing: true, annual_billing_month: 6, annual_start_offset: -11 })] };
  const july = (await buildInvoiceSheet(fakeClient(tables, [source('c1', 'A', 100000)]), 'p', '物件', 2026, 7)).sheet.rows;
  assert.equal(july[0].annualBilling?.billedMonth, '2027-06-01');
  assert.equal(july[0].values[20], '2026/7/1～2027/6/30分請求予定');
  assert.deepEqual(annualRecognitionRows(july, '2026-07-01').map((row) => [row.subtotal, row.tax, row.annualBillingLabel]), [[100000, 10000, '※2027年6月請求分']]);
  const june = (await buildInvoiceSheet(fakeClient(tables, [source('c1', 'A', 100000)]), 'p', '物件', 2027, 6)).sheet.rows;
  assert.equal(june[0].values[15], '1,200,000');
  assert.deepEqual(annualRecognitionRows(june, '2027-06-01').map((row) => [row.subtotal, row.tax]), [[100000, 10000]]);
});

test('翌々月～1年分・前月分・翌月の入金期日', async () => {
  const annual = { billing_code: [code('A', '1001')], lease_contract: [terms('c1', { is_annual_billing: true, annual_billing_month: 10, annual_start_offset: 2 })] };
  const annualRows = (await buildInvoiceSheet(fakeClient(annual, [source('c1', 'A', 1)]), 'p', '物件', 2026, 10)).sheet.rows;
  assert.equal(annualRows[0].values[10], '2026/12/1～2027/11/30分');
  const previous = { billing_code: [code('A', '1001')], lease_contract: [terms('c1', { period_month_offset: -1, due_month_offset: 1, due_day_of_month: 5, due_holiday_adjustment: 'next' })] };
  const row = (await buildInvoiceSheet(fakeClient(previous, [source('c1', 'A', 1)]), 'p', '物件', 2026, 10)).sheet.rows[0];
  assert.equal(row.values[10], '2026/9/1～2026/9/30分');
  assert.equal(row.values[4], '2026/11/5');
});

test('1通の請求書に条件の違う契約が混ざると、一番早い入金期日にして警告する', async () => {
  const tables = { billing_code: [code('A', '1001')], lease_contract: [terms('c1', { due_month_offset: 1, due_day_of_month: 10 }), terms('c2')] };
  const { sheet, termsNotice } = await buildInvoiceSheet(fakeClient(tables, [source('c1', 'A', 1), source('c2', 'A', 1)]), 'p', '物件', 2026, 10);
  assert.equal(sheet.rows[0].values[4], '2026/10/30');
  assert.match(termsNotice, /1001/);
});

test('期日の違う契約が混在する物件では、入金期限が期日の早い順に並び、請求書ごとに対応する期日を使う', async () => {
  const tables = {
    billing_code: [code('A', '1001'), code('B', '1002'), code('C', '1003')],
    lease_contract: [terms('c1', { due_month_offset: 1, due_day_of_month: 5 }), terms('c2'), terms('c3', { due_day_of_month: 25 })],
  };
  const { sheet, duePatterns } = await buildInvoiceSheet(fakeClient(tables, [source('c1', 'A', 1), source('c2', 'B', 1), source('c3', 'C', 1)]), 'p', '物件', 2026, 10);
  assert.deepEqual(duePatterns.map((pattern) => sheet.dueDateByPattern[pattern.billing_due_date_pattern_id]), ['2026/10/23', '2026/10/30', '2026/11/5']);
  assert.deepEqual(sheet.rows.map((row) => row.values[4]), ['2026/11/5', '2026/10/30', '2026/10/23']);
  assert.deepEqual(sheet.rows.map((row) => sheet.dueDateByPattern[sheet.duePatternByInvoice[row.invoiceKey]]), ['2026/11/5', '2026/10/30', '2026/10/23']);
});

test('契約の請求期間が請求設定のパターンと同じ計算結果なら、そのパターンにまとめる', async () => {
  const assetNextMonth = { billing_period_pattern_id: 'asset-next', pattern_name: '翌月分', start_month_offset: 1, start_day_type: 'first', start_meter_day_offset: 0, end_month_offset: 1, end_day_type: 'last', end_meter_day_offset: 0 };
  const tables = { billing_code: [code('A', '1001'), code('B', '1002')], lease_contract: [terms('c1'), terms('c2', { period_month_offset: 0 })], asset_billing_period_pattern: [assetNextMonth] };
  const { sheet, periodPatterns } = await buildInvoiceSheet(fakeClient(tables, [source('c1', 'A', 1), source('c2', 'B', 1)]), 'p', '物件', 2026, 10);
  // 翌月分は請求設定のパターン1つにまとまり、当月分だけ契約の条件から行を作る
  assert.deepEqual(periodPatterns.map((pattern) => pattern.pattern_name), ['翌月分', '当月分']);
  assert.equal(sheet.periodPatternByRow[sheet.rows[0].id], 'asset-next');
  assert.equal(sheet.rows[0].values[10], '2026/11/1～2026/11/30分');
  assert.equal(sheet.rows[1].values[10], '2026/10/1～2026/10/31分');
});
