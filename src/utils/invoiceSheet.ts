// 請求書作成の内容（請求書の行）を組み立て・再計算・保存する処理です。
// 請求書作成画面と、入金明細・請求明細の両方で使います。
//   組み立て … レントロールの固定費と検針データの明細を、請求コード・請求書分割設定に従って請求書にまとめます。
//   再計算   … 請求書ごとに、明細の金額から税抜合計・消費税（課税の明細の合計×10%、切り捨て）・税込合計を出します。
//   保存     … 手で直した内容も含めて、物件・請求月ごとに tenant_invoice_sheet へ保存します。
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadSavedTenantOrder, orderTenants, tenantComparator } from './tenantOrder.ts';
import { annualBillingYearForMonth, defaultBillingTerms, periodRange, periodText, termsDueDate, termsPeriod, termsPeriodLabel, type BillingTerms } from './billingDates.ts';
import { loadMeterInvoiceData } from './meterReadingStore.ts';
import { defaultInvoiceSubject } from './invoiceSubject.ts';
import type { MeterInvoiceLine } from './meterReading';
import { fixedChargeServicePeriod, prorateFixedCharge } from './fixedChargeProration.ts';

type RentRollSource = { unit_id: string | null; lease_contract_unit_id: string | null; unit_code: string; unit_name: string | null; floor_label: string | null; unit_type: string | null; lease_contract_id: string | null; contract_start_date: string | null; contract_end_date: string | null; actual_end_date: string | null; lease_start_date: string | null; lease_end_date: string | null; prorate_on_move_out?: boolean; tenant_id: string | null; tenant_name: string | null; monthly_rent_amount: number | null; monthly_common_charge_amount: number | null; monthly_parking_amount: number | null; other_monthly_amount: number | null; };
type BillingCode = { billing_code_id: string; property_id?: string; tenant_id: string | null; issue_code: string; is_primary: boolean; invoice_display_name: string | null; invoice_subject: string | null };
export type DuePattern = { billing_due_date_pattern_id: string; pattern_number: number; month_offset: number; day_of_month: number; holiday_adjustment: 'previous' | 'next' };
type ContractAllocation = { lease_contract_unit_id: string; billing_code_id: string };
type ContractUnit = { lease_contract_unit_id: string; lease_contract_id: string; unit: { unit_id: string; unit_code: string; unit_name: string | null } | { unit_id: string; unit_code: string; unit_name: string | null }[] | null };
type BillingUnitMember = { lease_contract_billing_unit_id: string; lease_contract_unit_id: string };
type SplitItem = 'rent' | 'common' | 'storage' | 'signage' | 'variable';
type MeterContractSplit = { meter_reading_contract_id: string; tenant_id: string; row_no: number; split_items: SplitItem[] | null; invoice_note: string | null; units: Array<{ unit_id: string }> | { unit_id: string } | null; billingUnits: Array<{ lease_contract_billing_unit_id: string }> | { lease_contract_billing_unit_id: string } | null };
type LineItemAllocation = { billing_code_id: string; line_item: { asset_billing_line_item_id: string; billing_charge_type_id: string } | null; group: { tenant_id: string | null } | null };
type ChargeType = { billing_charge_type_id: string; charge_type_name: string };
type AssetLineItem = { asset_billing_line_item_id: string; billing_charge_type_id: string; line_item_name: string; display_name: string | null };
// 検針データから載せる明細です。数量に使用量、単位に kWh など、単価を出します。
export type MeterLine = { lineItemId: string | null; sourceId?: string; separateInvoiceLine?: boolean; invoiceTagId?: string | null; invoiceTagName?: string | null; name: string; chargeType: string; invoiceNo: number; usage: number | null; unit: string; unitPrice: number | null; amount: number; periodPatternId: string; note: string; isMeterCalculated: boolean; isAdvance?: boolean; splitRowNo?: number };

// 同じ請求明細項目を使う小分類は、請求書では1行にまとめます。
// 小分類ごとの計算結果は保持し、使用量と金額だけをここで合算します。
export function aggregateMeterLines(lines: MeterLine[]): MeterLine[] {
  const grouped = new Map<string, MeterLine[]>();
  const order: string[] = [];
  lines.forEach((line, index) => {
    // 請求明細項目が未設定の行まで小分類名だけでまとめないよう、未設定行は個別扱いにします。
    const key = line.lineItemId ? `line-item:${line.lineItemId}:source:${line.separateInvoiceLine ? line.sourceId ?? index : 'combined'}:tag:${line.invoiceTagName != null ? line.invoiceTagId ?? 'untagged' : 'combined'}:split-row:${line.splitRowNo ?? 'combined'}:period:${line.periodPatternId}:advance:${Boolean(line.isAdvance)}` : `unassigned:${index}`;
    if (!grouped.has(key)) order.push(key);
    grouped.set(key, [...(grouped.get(key) ?? []), line]);
  });
  return order.map((key) => {
    const members = grouped.get(key)!;
    if (members.length === 1) return members[0];
    const first = members[0];
    const usages = members.map((line) => line.usage).filter((usage): usage is number => usage !== null);
    const units = [...new Set(members.filter((line) => line.usage !== null).map((line) => line.unit))];
    const unitPrices = members.map((line) => line.unitPrice);
    const showsCommonUnitPrice = members.every((line) => line.isMeterCalculated && line.unitPrice !== null)
      && unitPrices.every((price) => price === unitPrices[0]);
    return {
      ...first,
      invoiceNo: Math.min(...members.map((line) => line.invoiceNo)),
      usage: usages.length ? usages.reduce((sum, usage) => sum + usage, 0) : null,
      unit: units.length === 1 ? units[0] : '',
      unitPrice: showsCommonUnitPrice ? unitPrices[0] : null,
      amount: members.reduce((sum, line) => sum + line.amount, 0),
      note: [...new Set(members.map((line) => line.note).filter(Boolean))].join(' / '),
    };
  });
}
type InvoiceSplitAssignment = { asset_billing_line_item_id: string; lease_contract_unit_id: string | null; lease_contract_billing_unit_id: string | null; invoice_number: number | null; billingUnit?: { billing_unit_name: string } | Array<{ billing_unit_name: string }> | null };
type InvoiceSplitUnitAssignment = { lease_contract_unit_id: string | null; lease_contract_billing_unit_id: string | null; invoice_number: number };
type InvoiceSplitSetting = { billing_code_id: string; split_mode: 'unit' | 'line_item' | 'line_item_unit'; split_count: number; other_invoice_number: number; assignments: InvoiceSplitAssignment[] | null; unitAssignments: InvoiceSplitUnitAssignment[] | null };
type InvoiceSplitSettingRow = InvoiceSplitSetting & { billing_invoice_split_setting_id: string };
type InvoiceSplitAssignmentRow = InvoiceSplitAssignment & { billing_invoice_split_setting_id: string };
type InvoiceSplitUnitAssignmentRow = InvoiceSplitUnitAssignment & { billing_invoice_split_setting_id: string };
export type PeriodPattern = { billing_period_pattern_id: string; pattern_name: string; start_month_offset: number; start_day_type: string; start_meter_day_offset: number; end_month_offset: number; end_day_type: string; end_meter_day_offset: number };

// 請求書の1行（明細1行）です。values はCSVの列順の値です。
// chargeType は入金明細・請求明細でどの請求種別の列に入れるか、tenantId・tenantName・floor は明細の行の見出しに使います。
export type AnnualBillingRow = {
  role: 'current_month' | 'prepaid' | 'recognition';
  monthlyNetAmount: number;
  accountingNetAmount: number;
  periodStart?: string;
  periodEnd?: string;
  billedMonth?: string;
  recognizeOnInvoice?: boolean;
};
export type InvoiceRow = { id: string; invoiceKey: string; values: string[]; chargeType: string; tenantId: string; tenantName: string; floor: string; lineNoteRepeat?: boolean; manualPeriodOffset?: number | null; settlementUnitId?: string; sourceAssetId?: string; sourceRowId?: string; sourceSpotId?: string; billedByAssetId?: string; sourceContractId?: string; depositId?: string; guaranteeFeeId?: string; garageCertificateRecordId?: string; postingAccountCode?: string; postingSubaccountCode?: string; recurring?: { id: string; startMonth: string }; annualBilling?: AnnualBillingRow };

export type AnnualBillingAllocation = {
  invoiceKey: string;
  currentMonth: { net: number; tax: number; total: number };
  prepaid: { net: number; tax: number; total: number };
  monthlyRecognition: { net: number; tax: number; total: number };
};

// 年払いの税抜・消費税・税込を、請求月の1カ月分と前受金の11カ月分に分けます。
// 11カ月分は各金額を11で割り切れるようにし、端数は請求月の1カ月分へ寄せます。
export function splitAnnualBillingTotals(annualNet: number): Omit<AnnualBillingAllocation, 'invoiceKey'> {
  const annualTax = Math.floor(Number((annualNet * taxRate).toFixed(6)));
  const prepaidNet = Math.floor(annualNet / 12) * 11;
  const prepaidTax = Math.floor(annualTax / 12) * 11;
  const currentNet = annualNet - prepaidNet;
  const currentTax = annualTax - prepaidTax;
  return {
    currentMonth: { net: currentNet, tax: currentTax, total: currentNet + currentTax },
    prepaid: { net: prepaidNet, tax: prepaidTax, total: prepaidNet + prepaidTax },
    monthlyRecognition: { net: prepaidNet / 11, tax: prepaidTax / 11, total: (prepaidNet + prepaidTax) / 11 },
  };
}

export function invoiceNumberForUnitAssignments(
  assignments: InvoiceSplitUnitAssignment[],
  unitIds: Array<string | undefined>,
  billingUnitIds: Array<string | undefined>,
  billingUnitsByUnit: ReadonlyMap<string, string[]>,
): number {
  for (const billingUnitId of billingUnitIds) {
    if (!billingUnitId) continue;
    const direct = assignments.find((assignment) => assignment.lease_contract_billing_unit_id === billingUnitId);
    if (direct) return direct.invoice_number;
  }
  for (const unitId of unitIds) {
    if (!unitId) continue;
    const direct = assignments.find((assignment) => assignment.lease_contract_unit_id === unitId);
    if (direct) return direct.invoice_number;
    const billingIds = billingUnitsByUnit.get(unitId) ?? [];
    const billing = assignments.find((assignment) => assignment.lease_contract_billing_unit_id && billingIds.includes(assignment.lease_contract_billing_unit_id));
    if (billing) return billing.invoice_number;
  }
  return 1;
}

export function leaseContractUnitIdsForPhysicalUnits(
  physicalUnitIds: Array<string | undefined>,
  leaseContractUnitIdsByPhysicalUnit: Map<string, string[]>,
) {
  return [...new Set(physicalUnitIds.flatMap((unitId) => unitId ? (leaseContractUnitIdsByPhysicalUnit.get(unitId) ?? []) : []))];
}

// 請求書を1つのカードとして並べ替えます。カード内の明細順は変えず、請求書番号は上から振り直します。
export function reorderInvoiceCards(rows: InvoiceRow[], invoiceKeys: string[]): InvoiceRow[] {
  const groups = new Map<string, InvoiceRow[]>();
  for (const row of rows) groups.set(row.invoiceKey, [...(groups.get(row.invoiceKey) ?? []), row]);
  const currentKeys = [...groups.keys()];
  const requested = [...new Set(invoiceKeys)].filter((key) => groups.has(key));
  const requestedSet = new Set(requested);
  const orderedKeys = [...requested, ...currentKeys.filter((key) => !requestedSet.has(key))];
  const ordered = orderedKeys.flatMap((key) => groups.get(key) ?? []);
  const written = new Set<string>();
  let invoiceNumber = 0;
  return ordered.map((row) => {
    const values = [...row.values];
    if (!written.has(row.invoiceKey)) { written.add(row.invoiceKey); invoiceNumber += 1; values[0] = String(invoiceNumber); }
    else values[0] = '';
    return { ...row, values };
  });
}

export function orderInvoiceCardsByTenants(rows: InvoiceRow[], tenantIds: string[], codeRank = new Map<string, number>()): InvoiceRow[] {
  const rank = new Map(tenantIds.map((tenantId, index) => [tenantId, index]));
  const cards = [...new Map(rows.map((row) => [row.invoiceKey, row])).values()];
  cards.sort((left, right) => (rank.get(left.tenantId) ?? Number.MAX_SAFE_INTEGER) - (rank.get(right.tenantId) ?? Number.MAX_SAFE_INTEGER) || (codeRank.get(left.values[1]) ?? Number.MAX_SAFE_INTEGER) - (codeRank.get(right.values[1]) ?? Number.MAX_SAFE_INTEGER));
  return reorderInvoiceCards(rows, cards.map((row) => row.invoiceKey));
}

// 発行済み請求書の番号を変えず、表示順だけを共通のテナント順に揃えます。
export function sortInvoiceCardsByTenants(rows: InvoiceRow[], tenantIds: string[], codeRank = new Map<string, number>()): InvoiceRow[] {
  const rank = new Map(tenantIds.map((tenantId, index) => [tenantId, index]));
  const groups = new Map<string, InvoiceRow[]>();
  for (const row of rows) groups.set(row.invoiceKey, [...(groups.get(row.invoiceKey) ?? []), row]);
  return [...groups.values()].sort((left, right) => (rank.get(left[0].tenantId) ?? Number.MAX_SAFE_INTEGER) - (rank.get(right[0].tenantId) ?? Number.MAX_SAFE_INTEGER) || (codeRank.get(left[0].values[1]) ?? Number.MAX_SAFE_INTEGER) - (codeRank.get(right[0].values[1]) ?? Number.MAX_SAFE_INTEGER)).flat();
}

// 保存済みの請求書に、確定後に追加された0円の電気代増額分だけを補います。
// 金額が変わらないため従来の合計比較では検知できませんが、請求対象なら0円でも明細行が必要です。
export function mergeMissingZeroSurchargeRows(saved: InvoiceSheet, latest: InvoiceSheet): InvoiceSheet {
  const merged = saved.rows.map((row) => ({ ...row, values: [...row.values] }));
  const signature = (row: InvoiceRow) => [row.invoiceKey, row.chargeType, row.values[11], row.values[12], row.values[13], row.values[14], row.values[15]].join('\u0000');
  const latestSeen = new Map<string, number>();
  let changed = false;
  for (const row of latest.rows.filter((item) => item.chargeType === '電気代増額分' && numberValue(item.values[15]) === 0)) {
    const key = signature(row);
    const required = (latestSeen.get(key) ?? 0) + 1;
    latestSeen.set(key, required);
    if (merged.filter((item) => signature(item) === key).length >= required) continue;
    const lastInvoiceRow = merged.reduce((found, item, index) => item.invoiceKey === row.invoiceKey ? index : found, -1);
    merged.splice(lastInvoiceRow + 1, 0, { ...row, values: [...row.values] });
    changed = true;
  }
  return changed ? { ...saved, rows: recalcInvoices(merged) } : saved;
}

// 以前に保存した他ビル請求行の表示・請求コードを、契約から再生成した内容へそろえる。
export function alignCrossBillingRows(saved: InvoiceSheet, latest: InvoiceSheet): InvoiceSheet {
  const used = new Set<number>();
  let changed = false;
  const rows = saved.rows.map((row) => {
    if (!row.sourceContractId) return row;
    const index = latest.rows.findIndex((candidate, position) => !used.has(position)
      && candidate.sourceContractId === row.sourceContractId
      && candidate.sourceAssetId === row.sourceAssetId
      && candidate.chargeType === row.chargeType);
    if (index < 0) return row;
    used.add(index);
    const generated = latest.rows[index];
    const values = [...row.values];
    if (row.billedByAssetId) values[1] = generated.values[1];
    if (row.sourceRowId) values[11] = generated.values[11];
    if (!values[10] || values[10] === '未設定') values[10] = generated.values[10];
    if (values.every((value, position) => value === row.values[position])) return row;
    changed = true;
    return { ...row, values };
  });
  return changed ? { ...saved, rows: recalcInvoices(rows) } : saved;
}

// CSV出力時の列順です。請求書番号は画面生成時に請求書単位で採番し、編集はできません。
export const csvHeaders = ['請求書番号', '発行先コード', '会社名', '件名', '入金期限', '今回請求金額（税抜）', '今回消費税額', '今回請求金額（税込）', '締日', '備考', '明細項目１', '明細項目２', '数量', '単位', '単価', '金額', '消費税額', '請求金額', '税区分', '税率', '備考'];
export const emptyValues = () => Array.from({ length: csvHeaders.length }, () => '');

// 税区分です。課税のときだけ税率10%を表示し、消費税の対象にします。
export const taxCategories = ['課税', '非課税', '不課税'] as const;
export const taxRateOf = (category: string) => category === '課税' ? '10%' : '';
const taxRate = 0.1;

const yen = new Intl.NumberFormat('ja-JP');
const usageText = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 3 });
const unitPriceText = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 4 });
// 金額の文字列を数値にします。全角数字・全角カンマ・マイナス記号（－ − △）・円記号も受け付けます。
// 数値として読めないとき（1-2 など）は null を返します。空欄は0です。
export const parseAmount = (value: string): number | null => {
  const text = String(value ?? '').normalize('NFKC').replace(/[−–—△▲]/g, '-').replace(/[,\s円¥￥]/g, '');
  if (!text) return 0;
  if (!/^-?\d+(\.\d+)?$/.test(text)) return null;
  return Number(text);
};
export const numberValue = (value: string) => parseAmount(value) ?? 0;
// 金額・数量・単価の列に、数値として読めない値が入っている明細です（保存の前に直してもらいます）。
export const invalidAmountRows = (rows: InvoiceRow[]) => rows.filter((row) => parseAmount(row.values[15]) === null);
const fixedItems: Array<{ name: string; field: keyof Pick<RentRollSource, 'monthly_rent_amount' | 'monthly_common_charge_amount' | 'monthly_parking_amount' | 'other_monthly_amount'> }> = [
  { name: '賃料', field: 'monthly_rent_amount' }, { name: '共益費', field: 'monthly_common_charge_amount' }, { name: '駐車料', field: 'monthly_parking_amount' }, { name: 'その他', field: 'other_monthly_amount' },
];
// 駐輪場・看板の区画はレントロール上「その他」に入るため、請求書では契約種別に合う名称へ分けます。
const lineItemName = (source: RentRollSource, item: (typeof fixedItems)[number]) => {
  if (['monthly_rent_amount', 'monthly_common_charge_amount'].includes(item.field) && ['warehouse', 'storage'].includes(source.unit_type ?? '')) return '倉庫料';
  if (item.field === 'monthly_parking_amount' && source.unit_type === 'bicycle_parking') return '駐輪場利用料';
  if (item.field !== 'other_monthly_amount') return item.name;
  if (source.unit_type === 'bicycle_parking') return '駐輪場利用料';
  if (source.unit_type === 'signage') return '看板料';
  if (source.unit_type === 'antenna') return '賃料';
  return item.name;
};
// 駐車場・駐輪場は区画ごとの契約なので、数量に台数、単位に「台」を出します。
const countedItems = new Set(['駐車料', '駐輪場利用料']);
export function billingFloorForTenant(units: Array<{ floorLabel: string | null; unitType: string | null }>): string {
  if (units.length > 0 && units.every((unit) => ['warehouse', 'storage'].includes(unit.unitType ?? ''))) return '倉庫';
  const rooms = units.filter((unit) => ['office', 'residential', 'warehouse'].includes(unit.unitType ?? ''));
  const labels = (rooms.length ? rooms : units).map((unit) => rooms.length
    ? (unit.floorLabel ?? '').replace(/[FＦ]$/i, '')
    : unit.unitType === 'parking' ? 'Ⓟ' : unit.unitType === 'bicycle_parking' ? '駐輪場' : unit.unitType === 'antenna' ? 'アンテナ' : 'その他');
  return [...new Set(labels.filter(Boolean))].join('・');
}
const firstOf = <T,>(value: T | T[] | null) => Array.isArray(value) ? value[0] ?? null : value;

// 請求書ごとの金額を明細から出し直します。
//   今回請求金額（税抜）＝明細の金額の合計
//   今回消費税額　　　　＝税区分が課税の明細の金額の合計×10%（切り捨て）
//   今回請求金額（税込）＝税抜＋消費税
// 税率の列は、課税の明細だけ10%にします。金額は請求書の最初の行に入れます。
export function recalcInvoices(rows: InvoiceRow[]): InvoiceRow[] {
  const sums = new Map<string, { subtotal: number; taxable: number }>();
  for (const row of rows) {
    const sum = sums.get(row.invoiceKey) ?? { subtotal: 0, taxable: 0 };
    const amount = numberValue(row.values[15]);
    sum.subtotal += amount;
    if (row.values[18] === '課税') sum.taxable += amount;
    sums.set(row.invoiceKey, sum);
  }
  const written = new Set<string>();
  return rows.map((row) => {
    const values = [...row.values];
    values[19] = taxRateOf(values[18]);
    if (row.id.includes(':manual:')) {
      const amount = numberValue(values[15]);
      const tax = values[18] === '課税' ? Math.floor(Number((amount * taxRate).toFixed(6))) : 0;
      values[16] = yen.format(tax);
      values[17] = yen.format(amount + tax);
    }
    if (!written.has(row.invoiceKey)) {
      written.add(row.invoiceKey);
      const sum = sums.get(row.invoiceKey)!;
      const tax = Math.floor(Number((sum.taxable * taxRate).toFixed(6)));
      values[5] = yen.format(sum.subtotal); values[6] = yen.format(tax); values[7] = yen.format(sum.subtotal + tax);
    }
    return values.every((value, index) => value === row.values[index]) ? row : { ...row, values };
  });
}

// 請求書作成画面の状態です。保存・読み込みはこの形で行います。
export type InvoiceSheet = {
  rows: InvoiceRow[];
  annualBillingAllocations?: AnnualBillingAllocation[];
  spotInvoices?: SpotInvoice[];
  invoiceStatuses?: Record<string, { state: 'issued' | 'reissuing'; issuedAt: string }>;
  invoiceIssueDate?: string;
  cancelledRecurringIds?: string[];
  duePatternByInvoice: Record<string, string>;
  dueDateByPattern: Record<string, string>;
  periodPatternByRow: Record<string, string>;
  periodRangeByPattern: Record<string, { start: string; end: string }>;
  invoiceNote: string;
  showInvoiceNote: boolean;
};
export type SpotInvoice = {
  id: string;
  postingMonth: string;
  createdAt: string;
  state: 'draft' | 'issued' | 'reissuing';
  issuedAt?: string;
  rows: InvoiceRow[];
};
export type BuiltInvoiceSheet = { sheet: InvoiceSheet; duePatterns: DuePattern[]; periodPatterns: PeriodPattern[]; meterNotice: string; termsNotice: string };
const termsColumns = 'lease_contract_id, due_month_offset, due_day_of_month, due_holiday_adjustment, period_month_offset, is_annual_billing, annual_billing_month, annual_start_offset, recognize_on_invoice, prorate_on_move_out';
const dueKey = (terms: BillingTerms) => `${terms.due_month_offset}:${terms.due_day_of_month}:${terms.due_holiday_adjustment}`;
const periodKey = (terms: BillingTerms) => `${terms.period_month_offset}:${terms.is_annual_billing}:${terms.annual_billing_month}:${terms.annual_start_offset}:${terms.recognize_on_invoice === true}`;

// レントロールの固定費と検針データから、請求書作成の内容を組み立てます（保存した内容は使いません）。
export async function buildInvoiceSheet(client: SupabaseClient, propertyId: string, propertyName: string, calendarYear: number, month: number): Promise<BuiltInvoiceSheet> {
  const referenceDate = `${calendarYear}-${String(month).padStart(2, '0')}-01`;
  const lastDate = new Date(Date.UTC(calendarYear, month, 0)).toISOString().slice(0, 10);
  const previousMonthEnd = new Date(Date.UTC(calendarYear, month - 1, 0)).toISOString().slice(0, 10);
  const nextMonthEnd = new Date(Date.UTC(calendarYear, month + 1, 0)).toISOString().slice(0, 10);
  // 検針データは確定済みの明細だけを取り込みます。入力途中の値は請求書へ反映しません。
  // 読み込めなくても固定費の請求書は作れるよう、失敗はお知らせだけにします。
  const meterPromise = loadMeterInvoiceData(client, propertyId, calendarYear, month)
    .then((data) => ({ data, error: '' }))
    .catch((meterError: unknown) => ({ data: null, error: meterError instanceof Error ? meterError.message : '検針データを読み込めませんでした' }));
  const [rentRollResult, monthEndRentRollResult, previousRentRollResult, nextRentRollResult, codeResult, allocationResult, unitResult, billingUnitMemberResult, meterContractResult, lineAllocationResult, typeResult, assetItemResult, splitResult, splitAssignmentResult, splitUnitAssignmentResult, periodResult, savedOrder, meterResult, otherAllocationResult] = await Promise.all([
    client.rpc('rent_roll_list_with_terms_at_date', { p_property_id: propertyId, p_as_of_date: referenceDate }),
    client.rpc('rent_roll_list_with_terms_at_date', { p_property_id: propertyId, p_as_of_date: lastDate }),
    client.rpc('rent_roll_list_with_terms_at_date', { p_property_id: propertyId, p_as_of_date: previousMonthEnd }),
    client.rpc('rent_roll_list_with_terms_at_date', { p_property_id: propertyId, p_as_of_date: nextMonthEnd }),
    client.from('billing_code').select('billing_code_id, tenant_id, issue_code, is_primary, invoice_display_name, invoice_subject').eq('property_id', propertyId).eq('is_active', true),
    client.from('billing_code_contract_allocation').select('lease_contract_unit_id, billing_code_id'),
    client.from('lease_contract_unit').select('lease_contract_unit_id, lease_contract_id, unit:unit_master!inner(unit_id, property_id, unit_code, unit_name)').eq('unit.property_id', propertyId),
    client.from('lease_contract_billing_unit_member').select('lease_contract_billing_unit_id, lease_contract_unit_id'),
    client.from('meter_reading_contract').select('meter_reading_contract_id, tenant_id, row_no, split_items, invoice_note, units:meter_reading_contract_unit(unit_id), billingUnits:meter_reading_contract_billing_unit(lease_contract_billing_unit_id)').eq('asset_id', propertyId).order('row_no'),
    client.from('billing_code_line_item_allocation').select('billing_code_id, line_item:asset_billing_line_item(asset_billing_line_item_id, billing_charge_type_id), group:billing_code_allocation_group(tenant_id)'),
    client.from('billing_charge_type').select('billing_charge_type_id, charge_type_name').eq('is_active', true),
    client.from('asset_billing_line_item').select('asset_billing_line_item_id, billing_charge_type_id, line_item_name, display_name').eq('asset_id', propertyId).eq('is_active', true),
    client.from('billing_invoice_split_setting').select('billing_invoice_split_setting_id, billing_code_id, split_mode, split_count, other_invoice_number').eq('asset_id', propertyId),
    client.from('billing_invoice_split_assignment').select('billing_invoice_split_setting_id, asset_billing_line_item_id, lease_contract_unit_id, lease_contract_billing_unit_id, invoice_number'),
    client.from('billing_invoice_split_unit_assignment').select('billing_invoice_split_setting_id, lease_contract_unit_id, lease_contract_billing_unit_id, invoice_number'),
    client.from('asset_billing_period_pattern').select('billing_period_pattern_id, pattern_name, start_month_offset, start_day_type, start_meter_day_offset, end_month_offset, end_day_type, end_meter_day_offset').eq('asset_id', propertyId).order('sort_order'),
    loadSavedTenantOrder(client, propertyId),
    meterPromise,
    client.from('billing_code_allocation_group').select('tenant_id, other_billing_code_id').eq('asset_id', propertyId).eq('allocation_mode', 'line_item'),
  ]);
  if (rentRollResult.error || codeResult.error) throw new Error(`請求データを読み込めませんでした: ${rentRollResult.error?.message ?? codeResult.error?.message}`);
  if (monthEndRentRollResult.error || previousRentRollResult.error || nextRentRollResult.error) throw new Error(`請求期間の契約を読み込めませんでした: ${monthEndRentRollResult.error?.message ?? previousRentRollResult.error?.message ?? nextRentRollResult.error?.message}`);
  const rentRollSources = new Map<string, RentRollSource>();
  const sourceKey = (source: RentRollSource) => source.lease_contract_unit_id ?? `${source.lease_contract_id}:${source.unit_id}`;
  const sourcesAt = (rows: RentRollSource[]) => new Map(rows.map((source) => [sourceKey(source), source]));
  const previousSources = sourcesAt((previousRentRollResult.data ?? []) as RentRollSource[]);
  const currentSources = sourcesAt((monthEndRentRollResult.data ?? []) as RentRollSource[]);
  const nextSources = sourcesAt((nextRentRollResult.data ?? []) as RentRollSource[]);
  const tenantUnits = new Map<string, Array<{ floorLabel: string | null; unitType: string | null }>>();
  for (const source of [...currentSources.values(), ...nextSources.values()]) if (source.tenant_id) {
    tenantUnits.set(source.tenant_id, [...(tenantUnits.get(source.tenant_id) ?? []), { floorLabel: source.floor_label, unitType: source.unit_type }]);
  }
  for (const source of [...(rentRollResult.data ?? []), ...(monthEndRentRollResult.data ?? []), ...(previousRentRollResult.data ?? []), ...(nextRentRollResult.data ?? [])] as RentRollSource[]) {
    const key = sourceKey(source);
    if (!rentRollSources.has(key)) rentRollSources.set(key, source);
  }
  if (splitResult.error || splitAssignmentResult.error || splitUnitAssignmentResult.error) throw new Error(`請求書分割設定を読み込めませんでした: ${splitResult.error?.message ?? splitAssignmentResult.error?.message ?? splitUnitAssignmentResult.error?.message}`);
  const codes = (codeResult.data ?? []) as BillingCode[]; const codeById = new Map(codes.map((code) => [code.billing_code_id, code])); const primaryCodeByTenant = new Map<string, BillingCode>();
  // 請求先コードが1件だけのテナントで is_primary が未設定でも、そのコードを使います。
  // ここで取れないと請求書キーが unassigned:single になり、分割設定自体が参照されません。
  for (const code of codes) if (code.tenant_id && !primaryCodeByTenant.has(code.tenant_id)) primaryCodeByTenant.set(code.tenant_id, code);
  for (const code of codes) if (code.tenant_id && code.is_primary) primaryCodeByTenant.set(code.tenant_id, code);
  if (otherAllocationResult.error) throw new Error(`その他の請求コード割り当てを読み込めませんでした: ${otherAllocationResult.error.message}`);
  const otherCodeByTenant = new Map<string, BillingCode>();
  for (const group of otherAllocationResult.data ?? []) {
    const code = codeById.get(group.other_billing_code_id ?? '');
    if (group.tenant_id && code && code.tenant_id === group.tenant_id) otherCodeByTenant.set(group.tenant_id, code);
  }
  // 入金期日・請求期間は契約の請求条件から決めます。契約に紐づかない明細（検針データなど）は既定値です。
  const contractIds = [...new Set([...rentRollSources.values()].map((source) => source.lease_contract_id).filter((id): id is string => Boolean(id)))];
  const [outgoingLinksResult, incomingLinksResult] = contractIds.length ? await Promise.all([
    client.from('lease_contract_cross_asset_billing').select('lease_contract_id,main_lease_contract_id').in('lease_contract_id', contractIds),
    client.from('lease_contract_cross_asset_billing').select('lease_contract_id,main_lease_contract_id').in('main_lease_contract_id', contractIds),
  ]) : [{ data: [], error: null }, { data: [], error: null }];
  if (outgoingLinksResult.error || incomingLinksResult.error) throw new Error(`他ビル請求の紐づけを読み込めませんでした: ${outgoingLinksResult.error?.message ?? incomingLinksResult.error?.message}`);
  const outgoingLinks = new Map((outgoingLinksResult.data ?? []).map((row) => [row.lease_contract_id, row.main_lease_contract_id]));
  const targetAssetByMainContract = new Map<string, string>();
  const incomingSourceContractIds = (incomingLinksResult.data ?? []).map((row) => row.lease_contract_id);
  const linkedContractIds = [...new Set([...outgoingLinks.values(), ...incomingSourceContractIds])];
  if (linkedContractIds.length) {
    const { data, error } = await client.from('lease_contract_unit').select('lease_contract_id,unit:unit_master(property_id)').in('lease_contract_id', linkedContractIds);
    if (error) throw new Error(`他ビル請求の物件を読み込めませんでした: ${error.message}`);
    for (const row of data ?? []) {
      const unit = row.unit as unknown as { property_id: string } | null;
      if (unit) targetAssetByMainContract.set(row.lease_contract_id, unit.property_id);
    }
  }
  const mainBillingCodeBySourceContract = new Map<string, BillingCode>();
  if (outgoingLinks.size) {
    const mainContractIds = [...new Set(outgoingLinks.values())];
    const mainAssetIds = [...new Set(mainContractIds.map((id) => targetAssetByMainContract.get(id)).filter((id): id is string => Boolean(id)))];
    const sourceTenantIds = [...new Set([...rentRollSources.values()].filter((row) => row.lease_contract_id && outgoingLinks.has(row.lease_contract_id)).map((row) => row.tenant_id).filter((id): id is string => Boolean(id)))];
    const [mainUnitsResult, mainCodesResult] = await Promise.all([
      client.from('lease_contract_unit').select('lease_contract_unit_id,lease_contract_id').in('lease_contract_id', mainContractIds),
      client.from('billing_code').select('billing_code_id,property_id,tenant_id,issue_code,is_primary,invoice_display_name,invoice_subject').in('property_id', mainAssetIds).in('tenant_id', sourceTenantIds).eq('is_active', true),
    ]);
    if (mainUnitsResult.error || mainCodesResult.error) throw new Error(`主契約の請求コードを読み込めませんでした: ${mainUnitsResult.error?.message ?? mainCodesResult.error?.message}`);
    const mainCodes = (mainCodesResult.data ?? []) as BillingCode[];
    const mainCodeById = new Map(mainCodes.map((code) => [code.billing_code_id, code]));
    const mainUnitIds = new Map((mainUnitsResult.data ?? []).map((unit) => [unit.lease_contract_unit_id, unit.lease_contract_id]));
    const mainAllocationResult = mainUnitIds.size ? await client.from('billing_code_contract_allocation').select('lease_contract_unit_id,billing_code_id').in('lease_contract_unit_id', [...mainUnitIds.keys()]) : { data: [], error: null };
    if (mainAllocationResult.error) throw new Error(`主契約の請求コード割当を読み込めませんでした: ${mainAllocationResult.error.message}`);
    const assigned = new Map<string, BillingCode>();
    for (const allocation of (mainAllocationResult.data ?? []) as ContractAllocation[]) {
      const mainContractId = mainUnitIds.get(allocation.lease_contract_unit_id);
      const code = mainCodeById.get(allocation.billing_code_id);
      if (mainContractId && code) assigned.set(mainContractId, code);
    }
    for (const [sourceContractId, mainContractId] of outgoingLinks) {
      const source = [...rentRollSources.values()].find((row) => row.lease_contract_id === sourceContractId);
      const assetId = targetAssetByMainContract.get(mainContractId);
      const candidates = mainCodes.filter((code) => code.property_id === assetId && code.tenant_id === source?.tenant_id);
      const code = assigned.get(mainContractId) ?? candidates.find((item) => item.is_primary) ?? candidates[0];
      if (!code) throw new Error(`他ビルの主契約に請求コードがありません: ${source?.tenant_name ?? sourceContractId}`);
      mainBillingCodeBySourceContract.set(sourceContractId, code);
    }
  }
  const termsResult = contractIds.length ? await client.from('lease_contract').select(termsColumns).in('lease_contract_id', contractIds) : { data: [], error: null };
  if (termsResult.error) throw new Error(`契約の請求条件を読み込めませんでした: ${termsResult.error.message}`);
  const termsByContract = new Map(((termsResult.data ?? []) as Array<BillingTerms & { lease_contract_id: string; prorate_on_move_out: boolean }>).map((row) => [row.lease_contract_id, row]));
  const termsOf = (contractId: string | null) => (contractId ? termsByContract.get(contractId) : undefined) ?? defaultBillingTerms;
  const rentUnitIds = [...new Set([...rentRollSources.values()].map((source) => source.lease_contract_unit_id).filter((id): id is string => Boolean(id)))];
  const rentTermResult = rentUnitIds.length ? await client.from('lease_contract_unit_term').select('lease_contract_unit_id,effective_from,monthly_rent_amount').in('lease_contract_unit_id', rentUnitIds) : null;
  if (rentTermResult?.error) throw new Error(`賃料改定履歴を読み込めませんでした: ${rentTermResult.error.message}`);
  const rentTermsByUnit = new Map<string, Array<{ effective_from: string; monthly_rent_amount: number | null }>>();
  for (const term of rentTermResult?.data ?? []) rentTermsByUnit.set(term.lease_contract_unit_id, [...(rentTermsByUnit.get(term.lease_contract_unit_id) ?? []), term]);
  const rentRevisionBySource = new Map<string, string>();
  for (const source of rentRollSources.values()) {
    if (!source.lease_contract_unit_id) continue;
    const offset = termsPeriod(month, termsOf(source.lease_contract_id)).startOffset;
    const serviceDate = new Date(Date.UTC(calendarYear, month - 1 + offset, 1)).toISOString().slice(0, 10);
    const previousDate = new Date(Date.UTC(calendarYear, month - 2 + offset, 1)).toISOString().slice(0, 10);
    const terms = rentTermsByUnit.get(source.lease_contract_unit_id) ?? [];
    const changed = terms.filter((term) => term.effective_from > previousDate && term.effective_from <= serviceDate).sort((a, b) => b.effective_from.localeCompare(a.effective_from))[0];
    if (changed) rentRevisionBySource.set(sourceKey(source), changed.effective_from);
  }
  // 同じ入金期日の条件の請求書は、同じ入金期日パターンにまとめます。同じ条件の請求書は同じ入金期日パターンにまとめます。
  const duePatterns: DuePattern[] = [];
  const duePatternIdOf = (terms: BillingTerms) => {
    const id = `terms:${terms.due_month_offset}:${terms.due_day_of_month}:${terms.due_holiday_adjustment}`;
    if (!duePatterns.some((pattern) => pattern.billing_due_date_pattern_id === id)) duePatterns.push({ billing_due_date_pattern_id: id, pattern_number: duePatterns.length + 1, month_offset: terms.due_month_offset, day_of_month: terms.due_day_of_month, holiday_adjustment: terms.due_holiday_adjustment });
    return id;
  };
  const periodPatterns = (periodResult.data ?? []) as PeriodPattern[];
  // 検針日から決まる請求期間もあるため、検針データの検針日を使って期間を求めます。
  const meterData = meterResult.data;
  const meterNotice = meterResult.error ? `検針データを読み込めませんでした（公共料金は載っていません）: ${meterResult.error}` : '';
  const hasAdvanceLines = meterData?.lines.some((line) => line.sourceName.startsWith('【前倒し】')) ?? false;
  const advanceResult = hasAdvanceLines
    ? await client.from('tenant_advance_billing').select('tenant_id,termination_date').eq('asset_id', propertyId).eq('billing_month', referenceDate)
    : null;
  if (advanceResult?.error) throw new Error(`前倒し対象期間を読み込めませんでした: ${advanceResult.error.message}`);
  const advanceEndByTenant = new Map((advanceResult?.data ?? []).map((row) => [row.tenant_id, row.termination_date]));
  const periodRangeByPattern = Object.fromEntries(periodPatterns.map((pattern) => [pattern.billing_period_pattern_id, periodRange(calendarYear, month, pattern)]));
  const meterPeriodPatternId = (patternId: string, category: 'electric' | 'water' | 'gas', sourceId = '', customDates?: { current: string; previous: string }) => {
    const pattern = periodPatterns.find((row) => row.billing_period_pattern_id === patternId);
    if (!pattern || (pattern.start_day_type !== 'meter' && pattern.end_day_type !== 'meter')) return patternId;
    const id = `${patternId}:meter:${category}${customDates ? `:${sourceId}` : ''}`;
    if (!periodPatterns.some((row) => row.billing_period_pattern_id === id)) periodPatterns.push({ ...pattern, billing_period_pattern_id: id, pattern_name: `${pattern.pattern_name}（${category === 'electric' ? '電気' : category === 'water' ? '水道' : 'ガス'}）` });
    periodRangeByPattern[id] = periodRange(calendarYear, month, pattern, customDates ?? meterData?.meterDates[category]);
    return id;
  };
  const contractUnits = (unitResult.data ?? []) as unknown as ContractUnit[]; const contractByUnit = new Map(contractUnits.map((unit) => [unit.lease_contract_unit_id, unit.lease_contract_id])); const unitIdBySource = new Map(contractUnits.map((unit) => [`${unit.lease_contract_id}:${firstOf(unit.unit)?.unit_code ?? ''}`, unit.lease_contract_unit_id])); const unitLabelById = new Map(contractUnits.map((unit) => [unit.lease_contract_unit_id, firstOf(unit.unit)?.unit_name || firstOf(unit.unit)?.unit_code || '区画名なし'])); const leaseContractUnitIdsByPhysicalUnit = new Map<string, string[]>(); for (const contractUnit of contractUnits) { const physicalUnitId = firstOf(contractUnit.unit)?.unit_id; if (physicalUnitId) leaseContractUnitIdsByPhysicalUnit.set(physicalUnitId, [...(leaseContractUnitIdsByPhysicalUnit.get(physicalUnitId) ?? []), contractUnit.lease_contract_unit_id]); } const billingUnitsByUnit = new Map<string, string[]>(); for (const member of (billingUnitMemberResult.data ?? []) as BillingUnitMember[]) billingUnitsByUnit.set(member.lease_contract_unit_id, [...(billingUnitsByUnit.get(member.lease_contract_unit_id) ?? []), member.lease_contract_billing_unit_id]); const codeByContract = new Map<string, BillingCode>(); for (const allocation of (allocationResult.data ?? []) as ContractAllocation[]) { const contractId = contractByUnit.get(allocation.lease_contract_unit_id); const code = codeById.get(allocation.billing_code_id); if (contractId && code) codeByContract.set(contractId, code); }
  const splitDefaults: SplitItem[] = ['rent', 'common', 'storage', 'variable'];
  const meterSplitByTenantUnit = new Map<string, { rowNo: number; splitItems: SplitItem[]; note: string }>();
  const meterSplitByContract = new Map<string, { rowNo: number; splitItems: SplitItem[]; note: string }>();
  const meterContractCountByTenant = new Map<string, number>();
  const meterContractById = new Map<string, MeterContractSplit>();
  for (const contract of (meterContractResult.data ?? []) as unknown as MeterContractSplit[]) {
    meterContractCountByTenant.set(contract.tenant_id, (meterContractCountByTenant.get(contract.tenant_id) ?? 0) + 1);
    meterContractById.set(contract.meter_reading_contract_id, contract);
    const metadata = { rowNo: contract.row_no, splitItems: contract.split_items ?? splitDefaults, note: contract.invoice_note?.trim() ?? '' };
    meterSplitByContract.set(contract.meter_reading_contract_id, metadata);
    const units = Array.isArray(contract.units) ? contract.units : contract.units ? [contract.units] : [];
    for (const unit of units) meterSplitByTenantUnit.set(`${contract.tenant_id}:${unit.unit_id}`, metadata);
  }
  const meterPeriodForTenant = (line: MeterInvoiceLine) => {
    if (line.periodStart && line.periodEnd) {
      const id = `kanameter-period:${line.sourceId ?? line.category}:${line.periodStart}:${line.periodEnd}`;
      if (!periodRangeByPattern[id]) {
        const sourcePattern = periodPatterns.find((row) => row.billing_period_pattern_id === line.periodPatternId);
        periodPatterns.push({ ...(sourcePattern ?? { start_month_offset: 0, start_day_type: 'first', start_meter_day_offset: 0, end_month_offset: 0, end_day_type: 'last', end_meter_day_offset: 0 }), billing_period_pattern_id: id, pattern_name: 'KANAMETER確定対象期間' });
        periodRangeByPattern[id] = { start: line.periodStart, end: line.periodEnd };
      }
      return id;
    }
    const baseId = meterPeriodPatternId(line.periodPatternId, line.category, line.sourceId ?? '', line.periodMeterDates);
    const base = periodRangeByPattern[baseId];
    if (!base) return baseId;
    const isoDate = (date: string) => date.includes('/') ? date.split('/').map((part, index) => index ? part.padStart(2, '0') : part).join('-') : date;
    const baseStart = isoDate(base.start);
    const baseEnd = isoDate(base.end);
    if (line.sourceName.startsWith('【前倒し】')) {
      const advanceEnd = advanceEndByTenant.get(line.tenantId);
      if (!advanceEnd) throw new Error(`${line.tenantName}の前倒し対象期間を確認できません。`);
      const advanceStart = new Date(Date.parse(`${baseEnd}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
      const id = `${baseId}:advance:${advanceStart}:${advanceEnd}`;
      if (!periodRangeByPattern[id]) {
        const pattern = periodPatterns.find((row) => row.billing_period_pattern_id === baseId)!;
        periodPatterns.push({ ...pattern, billing_period_pattern_id: id, pattern_name: `${pattern.pattern_name}（前倒し）` });
        periodRangeByPattern[id] = { start: advanceStart, end: advanceEnd };
      }
      return id;
    }
    const meterContract = line.meterReadingContractId ? meterContractById.get(line.meterReadingContractId) : undefined;
    const physicalUnits = meterContract?.units ? (Array.isArray(meterContract.units) ? meterContract.units : [meterContract.units]).map((unit) => unit.unit_id) : [];
    const sources = [...rentRollSources.values()].filter((source) => source.tenant_id === line.tenantId && (!line.settlementUnitId || source.lease_contract_unit_id === line.settlementUnitId) && (!physicalUnits.length || (source.unit_id && physicalUnits.includes(source.unit_id))));
    if (!sources.length) return baseId;
    const starts = sources.flatMap((source) => [source.contract_start_date, source.lease_start_date]).filter((date): date is string => Boolean(date));
    const ends = sources.flatMap((source) => [source.actual_end_date ?? source.contract_end_date, source.lease_end_date]).filter((date): date is string => Boolean(date));
    const start = starts.length ? [baseStart, ...starts].sort().pop()! : baseStart;
    const end = ends.length ? [baseEnd, ...ends].sort()[0] : baseEnd;
    if (start > end) return '';
    if (start === baseStart && end === baseEnd) return baseId;
    const id = `${baseId}:contract:${start}:${end}`;
    if (!periodRangeByPattern[id]) {
      const pattern = periodPatterns.find((row) => row.billing_period_pattern_id === baseId)!;
      periodPatterns.push({ ...pattern, billing_period_pattern_id: id, pattern_name: `${pattern.pattern_name}（${start}～${end}）` });
      periodRangeByPattern[id] = { start, end };
    }
    return id;
  };
  const typeNameById = new Map(((typeResult.data ?? []) as ChargeType[]).map((type) => [type.billing_charge_type_id, type.charge_type_name])); const assetItemById = new Map(((assetItemResult.data ?? []) as AssetLineItem[]).map((item) => [item.asset_billing_line_item_id, item])); const lineItemIdByChargeName = new Map<string, string>(); for (const item of (assetItemResult.data ?? []) as AssetLineItem[]) { const chargeName = typeNameById.get(item.billing_charge_type_id); if (chargeName && !lineItemIdByChargeName.has(chargeName)) lineItemIdByChargeName.set(chargeName, item.asset_billing_line_item_id); } const codeByTenantItem = new Map<string, BillingCode>(); for (const allocation of (lineAllocationResult.data ?? []) as unknown as LineItemAllocation[]) { const code = codeById.get(allocation.billing_code_id); const name = typeNameById.get(allocation.line_item?.billing_charge_type_id ?? ''); if (code && name && allocation.group?.tenant_id) codeByTenantItem.set(`${allocation.group.tenant_id}:${name}`, code); }
  const splitAssignments = (splitAssignmentResult.data ?? []) as InvoiceSplitAssignmentRow[];
  const splitUnitAssignments = (splitUnitAssignmentResult.data ?? []) as InvoiceSplitUnitAssignmentRow[];
  const splitByCode = new Map(((splitResult.data ?? []) as unknown as InvoiceSplitSettingRow[]).map((setting) => {
    const assignments = splitAssignments.filter((assignment) => assignment.billing_invoice_split_setting_id === setting.billing_invoice_split_setting_id);
    const unitAssignments = splitUnitAssignments.filter((assignment) => assignment.billing_invoice_split_setting_id === setting.billing_invoice_split_setting_id);
    return [setting.billing_code_id, {
      ...setting,
      assignments: assignments.length ? assignments : setting.assignments ?? [],
      unitAssignments: unitAssignments.length ? unitAssignments : setting.unitAssignments ?? [],
    }];
  }));
  // 区画で分ける設定は、区画ごとの請求書番号だけを保存します。未登録の区画は請求書①です。
  const unitInvoiceNumber = (split: InvoiceSplitSetting | undefined, unitIds: Array<string | undefined>, billingUnitIds: Array<string | undefined> = []) => {
    const assignments = split?.unitAssignments ?? [];
    if (!assignments.length) return 1;
    return invoiceNumberForUnitAssignments(assignments, unitIds, billingUnitIds, billingUnitsByUnit);
  };
  type Invoice = { contractTerms: BillingTerms[]; lineTerms: Map<string, BillingTerms>; lineNotes: Map<string, string>; linePeriods: Map<string, { start: string; end: string }>; code: string; tenantName: string; floor: string; displayName: string | null; subject: string | null; unitNames: Set<string>; subjectUnits: Array<{ floorLabel: string | null; unitType: string | null }>; lines: Map<string, number>; counts: Map<string, number>; meterLines: MeterLine[]; billedByAssetId?: string; sourceContractId?: string; settlementUnitId?: string };
  const invoices = new Map<string, Invoice>();
  for (const source of rentRollSources.values()) {
    if (!source.tenant_id || !source.tenant_name) continue;
    for (const item of fixedItems) {
      const billingPeriod = termsPeriod(month, termsOf(source.lease_contract_id));
      const effectiveSource = billingPeriod.startOffset === 1 ? nextSources.get(sourceKey(source)) : billingPeriod.startOffset === -1 ? previousSources.get(sourceKey(source)) : currentSources.get(sourceKey(source));
      const monthlyAmount = Number(effectiveSource?.[item.field] ?? source[item.field] ?? 0); if (!monthlyAmount) continue;
      const serviceDate = new Date(Date.UTC(calendarYear, month - 1 + billingPeriod.startOffset, 1)).toISOString().slice(0, 10);
      const prorateOnMoveOut = Boolean(source.lease_contract_id && termsByContract.get(source.lease_contract_id)?.prorate_on_move_out);
      const servicePeriod = billingPeriod.monthsCovered === 1 ? fixedChargeServicePeriod(serviceDate, source.contract_start_date, source.lease_start_date, source.actual_end_date ?? source.contract_end_date, source.lease_end_date, prorateOnMoveOut) : null;
      const amount = billingPeriod.monthsCovered === 1
        ? prorateFixedCharge(monthlyAmount, serviceDate, source.contract_start_date, source.lease_start_date, source.actual_end_date ?? source.contract_end_date, source.lease_end_date, prorateOnMoveOut)
        : monthlyAmount;
      if (!amount) continue;
      const itemName = lineItemName(source, item);
      const target = (source.lease_contract_id ? mainBillingCodeBySourceContract.get(source.lease_contract_id) : undefined) ?? codeByTenantItem.get(`${source.tenant_id}:${itemName}`) ?? (lineItemIdByChargeName.has(itemName) ? undefined : otherCodeByTenant.get(source.tenant_id)) ?? (source.lease_contract_id ? codeByContract.get(source.lease_contract_id) : undefined) ?? primaryCodeByTenant.get(source.tenant_id);
      const split = target ? splitByCode.get(target.billing_code_id) : undefined; const lineItemId = lineItemIdByChargeName.get(itemName); const splitAssignment = split?.assignments?.find((assignment) => assignment.asset_billing_line_item_id === lineItemId); const sourceUnitId = source.lease_contract_id ? unitIdBySource.get(`${source.lease_contract_id}:${source.unit_code}`) : undefined; const splitKey = split?.split_mode === 'unit' ? `invoice:${unitInvoiceNumber(split, [sourceUnitId])}` : split?.split_mode === 'line_item' ? `invoice:${splitAssignment?.invoice_number ?? (lineItemId ? 1 : split.other_invoice_number ?? 1)}` : split?.split_mode === 'line_item_unit' ? `invoice:${splitAssignment?.invoice_number ?? (lineItemId || split.other_invoice_number == null ? unitInvoiceNumber(split, [sourceUnitId]) : split.other_invoice_number)}` : 'single';
      const billedByAssetId = source.lease_contract_id ? targetAssetByMainContract.get(outgoingLinks.get(source.lease_contract_id) ?? '') : undefined;
      const key = `${source.tenant_id}:${target?.billing_code_id ?? 'unassigned'}:${splitKey}${billedByAssetId ? `:cross:${source.lease_contract_id}` : ''}`; const invoice = invoices.get(key) ?? { contractTerms: [], lineTerms: new Map<string, BillingTerms>(), lineNotes: new Map<string, string>(), linePeriods: new Map<string, { start: string; end: string }>(), code: target?.issue_code ?? '未採番', tenantName: source.tenant_name, floor: source.floor_label ?? '', displayName: target?.invoice_display_name ?? null, subject: target?.invoice_subject ?? null, unitNames: new Set<string>(), subjectUnits: [], lines: new Map<string, number>(), counts: new Map<string, number>(), meterLines: [], billedByAssetId, sourceContractId: billedByAssetId ? source.lease_contract_id ?? undefined : undefined };
      const assignedUnitLabel = split?.split_mode === 'unit' ? (sourceUnitId ? unitLabelById.get(sourceUnitId) : splitAssignment?.lease_contract_unit_id ? unitLabelById.get(splitAssignment.lease_contract_unit_id) : null) : null; invoice.unitNames.add(assignedUnitLabel ?? ([source.floor_label, source.unit_name ?? source.unit_code].filter(Boolean).join(' ') || source.unit_code)); invoice.subjectUnits.push({ floorLabel: source.floor_label, unitType: source.unit_type }); const sourceTerms = termsOf(source.lease_contract_id); invoice.contractTerms.push(sourceTerms); const meterSplit = source.unit_id ? meterSplitByTenantUnit.get(`${source.tenant_id}:${source.unit_id}`) : undefined; const splitItem: SplitItem | null = ['warehouse', 'storage'].includes(source.unit_type ?? '') ? 'storage' : itemName === '看板料' ? 'signage' : itemName === '賃料' ? 'rent' : item.field === 'monthly_common_charge_amount' ? 'common' : item.field === 'other_monthly_amount' ? 'storage' : null; const shouldSplit = Boolean(meterSplit && splitItem && meterSplit.splitItems.includes(splitItem)); const lineKeyName = itemName === '倉庫料' && item.field === 'monthly_common_charge_amount' ? `${itemName}::storage-common` : itemName; const baseLineKey = shouldSplit ? `${lineKeyName}::meter-split:${meterSplit!.rowNo}` : lineKeyName; const partialPeriod = servicePeriod && servicePeriod.chargedDays < servicePeriod.daysInMonth ? { start: servicePeriod.start, end: servicePeriod.end } : null; const fixedLineKey = partialPeriod ? `${baseLineKey}::service-period:${partialPeriod.start}:${partialPeriod.end}` : baseLineKey; if (!invoice.lineTerms.has(fixedLineKey)) invoice.lineTerms.set(fixedLineKey, sourceTerms); if (partialPeriod) invoice.linePeriods.set(fixedLineKey, partialPeriod); if (shouldSplit && meterSplit?.note) invoice.lineNotes.set(fixedLineKey, meterSplit.note); const revisedOn = item.field === 'monthly_rent_amount' ? rentRevisionBySource.get(sourceKey(source)) : undefined; if (revisedOn) { const note = invoice.lineNotes.get(fixedLineKey) ?? ''; const suffix = `※${Number(revisedOn.slice(0, 4))}/${Number(revisedOn.slice(5, 7))}/${Number(revisedOn.slice(8, 10))}～賃料改定`; if (!note.includes(suffix)) invoice.lineNotes.set(fixedLineKey, note ? `${note} ${suffix}` : suffix); } invoice.lines.set(fixedLineKey, (invoice.lines.get(fixedLineKey) ?? 0) + amount); if (countedItems.has(itemName)) invoice.counts.set(fixedLineKey, (invoice.counts.get(fixedLineKey) ?? 0) + 1); invoices.set(key, invoice);
    }
  }
  // 検針データの明細を、請求種別の割当と請求書分割設定に従って請求書へ振り分けます。
  const settlementCodeResult = (meterData?.lines ?? []).some((line) => line.settlementUnitId)
    ? await client.from('billing_code').select('issue_code,recipient_name').eq('property_id', propertyId).eq('recipient_name', '敷金精算用').limit(1).maybeSingle()
    : null;
  if (settlementCodeResult?.error) throw new Error(`敷金精算用コードを読み込めませんでした: ${settlementCodeResult.error.message}`);
  for (const line of (meterData?.lines ?? []) as MeterInvoiceLine[]) {
    const assetItem = line.lineItemId ? assetItemById.get(line.lineItemId) : undefined;
    const chargeName = assetItem ? typeNameById.get(assetItem.billing_charge_type_id) : undefined;
    const target = (chargeName ? codeByTenantItem.get(`${line.tenantId}:${chargeName}`) : undefined) ?? (!assetItem ? otherCodeByTenant.get(line.tenantId) : undefined) ?? primaryCodeByTenant.get(line.tenantId);
    const split = target ? splitByCode.get(target.billing_code_id) : undefined;
    const splitAssignment = split?.assignments?.find((assignment) => assignment.asset_billing_line_item_id === line.lineItemId);
    const prefix = line.settlementUnitId ? `${line.tenantId}:deposit:${line.settlementUnitId}:` : `${line.tenantId}:${target?.billing_code_id ?? 'unassigned'}:`;
    let splitKey = 'single';
    if (split?.split_mode === 'line_item') splitKey = `invoice:${splitAssignment?.invoice_number ?? (assetItem ? 1 : split.other_invoice_number ?? 1)}`;
    else if (split?.split_mode === 'line_item_unit' && (splitAssignment?.invoice_number || !assetItem && split.other_invoice_number != null)) splitKey = `invoice:${splitAssignment?.invoice_number ?? split.other_invoice_number ?? 1}`;
    else if (split?.split_mode === 'line_item_unit') {
      const contract = line.meterReadingContractId ? meterContractById.get(line.meterReadingContractId) : undefined;
      const physicalUnits = contract?.units ? (Array.isArray(contract.units) ? contract.units : [contract.units]).map((unit) => unit.unit_id) : [];
      const units = leaseContractUnitIdsForPhysicalUnits(physicalUnits, leaseContractUnitIdsByPhysicalUnit);
      const billingUnits = contract?.billingUnits ? (Array.isArray(contract.billingUnits) ? contract.billingUnits : [contract.billingUnits]).map((unit) => unit.lease_contract_billing_unit_id) : [];
      splitKey = `invoice:${unitInvoiceNumber(split, units, billingUnits)}`;
    }
    else if (split?.split_mode === 'unit') {
      const contract = line.meterReadingContractId ? meterContractById.get(line.meterReadingContractId) : undefined;
      const physicalUnits = contract?.units ? (Array.isArray(contract.units) ? contract.units : [contract.units]).map((unit) => unit.unit_id) : [];
      const units = leaseContractUnitIdsForPhysicalUnits(physicalUnits, leaseContractUnitIdsByPhysicalUnit);
      const billingUnits = contract?.billingUnits ? (Array.isArray(contract.billingUnits) ? contract.billingUnits : [contract.billingUnits]).map((unit) => unit.lease_contract_billing_unit_id) : [];
      splitKey = `invoice:${unitInvoiceNumber(split, units, billingUnits)}`;
    }
    const key = `${prefix}${splitKey}`;
    if (line.settlementUnitId && !settlementCodeResult?.data?.issue_code) throw new Error(`${line.tenantName}の敷金精算用コードがありません。`);
    const invoice: Invoice = invoices.get(key) ?? { contractTerms: [], lineTerms: new Map<string, BillingTerms>(), lineNotes: new Map<string, string>(), linePeriods: new Map<string, { start: string; end: string }>(), code: line.settlementUnitId ? settlementCodeResult!.data!.issue_code : target?.issue_code ?? '未採番', tenantName: line.tenantName, floor: '', displayName: line.settlementUnitId ? '敷金精算用' : target?.invoice_display_name ?? null, subject: line.settlementUnitId ? `${line.tenantName} ${propertyName} 敷金精算 御請求書` : target?.invoice_subject ?? null, unitNames: new Set<string>(), subjectUnits: [...rentRollSources.values()].filter((source) => source.tenant_id === line.tenantId).map((source) => ({ floorLabel: source.floor_label, unitType: source.unit_type })), lines: new Map<string, number>(), counts: new Map<string, number>(), meterLines: [], settlementUnitId: line.settlementUnitId ?? undefined };
    // 明細の名前は、請求設定の明細項目名を使います。明細項目が未設定の小分類は小分類名のまま載せます。
    const meterSplit = line.meterReadingContractId ? meterSplitByContract.get(line.meterReadingContractId) : undefined;
    const note = meterSplit?.splitItems.includes('variable') ? meterSplit.note : '';
    const splitRowNo = meterSplit?.splitItems.includes('variable') && (meterContractCountByTenant.get(line.tenantId) ?? 0) > 1 ? meterSplit.rowNo : undefined;
    const isAdvance = line.sourceName.startsWith('【前倒し】');
    const baseName = assetItem ? assetItem.display_name || assetItem.line_item_name : line.sourceName.replace(/^【前倒し】/, '');
    invoice.meterLines.push({ lineItemId: line.lineItemId, sourceId: line.sourceId, separateInvoiceLine: line.separateInvoiceLine, invoiceTagId: line.invoiceTagId, invoiceTagName: line.invoiceTagName, name: isAdvance ? `${baseName}（前倒し）` : baseName, chargeType: chargeName ?? '', invoiceNo: line.invoiceNo, usage: line.usage, unit: line.unit, unitPrice: line.unitPrice, amount: line.amount, periodPatternId: meterPeriodForTenant(line), note, isMeterCalculated: line.isMeterCalculated, isAdvance, splitRowNo });
    invoices.set(key, invoice);
  }
  const periodPatternByRow: Record<string, string> = {};
  const rows: InvoiceRow[] = [];
  const annualBillingAllocations: AnnualBillingAllocation[] = [];
  let invoiceNumber = 0;
  // 請求書は各明細画面で保存したテナント並び順で並べ、その順に請求書番号を振ります。同じテナントの請求書はレントロールの順のままです。
  const compareTenant = tenantComparator(orderTenants((rentRollResult.data ?? []) as RentRollSource[], savedOrder));
  const tenantOfKey = (key: string) => key.slice(0, key.indexOf(':'));
  const duePatternByInvoice: Record<string, string> = {};
  const mixedInvoices: string[] = [];
  const dueTime = (terms: BillingTerms) => { const [y, m, d] = termsDueDate(calendarYear, month, terms).split('/').map(Number); return new Date(y, m - 1, d).getTime(); };
  // 固定費の請求期間も請求条件から決めます（前月分・当月分・翌月分、年払いは請求月だけ1年分）。
  const assetPatternIds = periodPatterns.map((row) => row.billing_period_pattern_id);
  const termsPeriodIdOf = (terms: BillingTerms) => {
    const period = termsPeriod(month, terms);
    if (!period.billed) return null;
    const id = `terms-period:${period.startOffset}:${period.endOffset}`;
    const pattern = { billing_period_pattern_id: id, pattern_name: termsPeriodLabel(terms), start_month_offset: period.startOffset, start_day_type: 'first', start_meter_day_offset: 0, end_month_offset: period.endOffset, end_day_type: 'last', end_meter_day_offset: 0 };
    const range = periodRange(calendarYear, month, pattern);
    // 請求設定の請求期間パターンと計算結果が同じなら、そのパターンにまとめます（画面の請求期間の行も1つになります）。
    const sameAssetPattern = assetPatternIds.find((assetId) => periodRangeByPattern[assetId]?.start === range.start && periodRangeByPattern[assetId]?.end === range.end);
    if (sameAssetPattern) return { id: sameAssetPattern, monthsCovered: period.monthsCovered };
    if (!periodPatterns.some((row) => row.billing_period_pattern_id === id)) {
      periodPatterns.push(pattern);
      periodRangeByPattern[id] = range;
    }
    return { id, monthsCovered: period.monthsCovered };
  };
  const fixedPeriodIdOf = (terms: BillingTerms, partial: { start: string; end: string } | undefined) => {
    const base = termsPeriodIdOf(terms);
    if (!base || !partial) return base;
    const id = `${base.id}:service:${partial.start}:${partial.end}`;
    if (!periodRangeByPattern[id]) {
      const pattern = periodPatterns.find((row) => row.billing_period_pattern_id === base.id)!;
      periodPatterns.push({ ...pattern, billing_period_pattern_id: id, pattern_name: `${pattern.pattern_name}（${partial.start}～${partial.end}）` });
      periodRangeByPattern[id] = partial;
    }
    return { ...base, id };
  };
  for (const [invoiceKey, invoice] of [...invoices].sort(([left], [right]) => compareTenant(tenantOfKey(left), tenantOfKey(right)))) {
    invoiceNumber += 1;
    // 1通の請求書の契約は同じ条件の想定です。違う条件が混ざったときは、一番早い入金期日を使って警告を出します。
    const termsList = invoice.contractTerms.length ? invoice.contractTerms : [defaultBillingTerms];
    const dueTerms = termsList.reduce((earliest, terms) => dueTime(terms) < dueTime(earliest) ? terms : earliest);
    if (new Set(termsList.map(dueKey)).size > 1 || new Set(termsList.map(periodKey)).size > 1) mixedInvoices.push(`${invoice.code} ${invoice.displayName || invoice.tenantName}`);
    duePatternByInvoice[invoiceKey] = duePatternIdOf(dueTerms);
    // 固定費の明細のあとに、検針データの明細を続けます。金額はどちらも税抜です。
    const fixedLineEntries = [...invoice.lines.entries()].sort(([left], [right]) => {
      const rowOf = (key: string) => Number(key.match(/::meter-split:(\d+)/)?.[1] ?? 0);
      const nameOf = (key: string) => key.split(/::storage-common|::meter-split:|::service-period:/, 1)[0];
      const itemRank = (name: string) => {
        const fixedIndex = fixedItems.findIndex((item) => item.name === name);
        return fixedIndex >= 0 ? fixedIndex : name === '駐輪場利用料' || name === '看板料' ? fixedItems.length - 1 : fixedItems.length;
      };
      const itemDifference = itemRank(nameOf(left)) - itemRank(nameOf(right));
      return itemDifference || rowOf(left) - rowOf(right);
    });
    type LineSpec = { id: string; name: string; chargeType: string; amount: number; quantity: string; unit: string; unitPrice: string; periodPatternId: string; blankPeriod: boolean; note: string; annualBilling?: AnnualBillingRow };
    const fixedLineSpecs: LineSpec[] = fixedLineEntries.flatMap<LineSpec>(([key, amount]) => {
      const name = key.split(/::storage-common|::meter-split:|::service-period:/, 1)[0];
      const count = invoice.counts.get(key) ?? 0;
      const terms = invoice.lineTerms.get(key) ?? dueTerms;
      const fixedPeriod = fixedPeriodIdOf(terms, invoice.linePeriods.get(key));
      const common = { chargeType: name, quantity: count ? String(count) : '', unit: count ? '台' : '', unitPrice: '', note: invoice.lineNotes.get(key) ?? '' };
      if (!terms.is_annual_billing) return [{ id: key, name, ...common, amount: fixedPeriod ? amount : 0, periodPatternId: fixedPeriod?.id ?? '', blankPeriod: !fixedPeriod, annualBilling: undefined }];
      const annualNote = (start: string, end: string, suffix: string) => {
        const date = (value: string) => value.split(/[-/]/).map(Number).join('/');
        return `${date(start)}～${date(end)}分${suffix}`;
      };
      if (!fixedPeriod) {
        const billedMonth = terms.annual_billing_month ?? month;
        const startOffset = terms.annual_start_offset ?? 1;
        const billedYear = annualBillingYearForMonth(calendarYear, month, billedMonth, startOffset);
        const annualRange = periodRange(billedYear, billedMonth, { start_month_offset: startOffset, start_day_type: 'first', start_meter_day_offset: 0, end_month_offset: startOffset + 11, end_day_type: 'last', end_meter_day_offset: 0 });
        const noteSuffix = calendarYear * 12 + month < billedYear * 12 + billedMonth ? '請求予定' : '請求済';
        return [{ id: `${key}:annual-recognition`, name, ...common, unitPrice: '', note: annualNote(annualRange.start, annualRange.end, noteSuffix), amount: 0, periodPatternId: '', blankPeriod: true, annualBilling: { role: 'recognition' as const, monthlyNetAmount: amount, accountingNetAmount: amount, periodStart: annualRange.start, periodEnd: annualRange.end, billedMonth: `${billedYear}-${String(billedMonth).padStart(2, '0')}-01`, ...(terms.recognize_on_invoice ? { recognizeOnInvoice: true } : {}) } }];
      }

      const startOffset = terms.annual_start_offset ?? 1;
      const currentId = `terms-period:${startOffset}:${startOffset}`;
      const prepaidId = `terms-period:${startOffset + 1}:${startOffset + 11}`;
      const ensureAnnualPattern = (id: string, label: string, start: number, end: number) => {
        if (!periodPatterns.some((row) => row.billing_period_pattern_id === id)) {
          const pattern = { billing_period_pattern_id: id, pattern_name: label, start_month_offset: start, start_day_type: 'first', start_meter_day_offset: 0, end_month_offset: end, end_day_type: 'last', end_meter_day_offset: 0 };
          periodPatterns.push(pattern);
          periodRangeByPattern[id] = periodRange(calendarYear, month, pattern);
        }
      };
      ensureAnnualPattern(currentId, '年払い（請求月計上分）', startOffset, startOffset);
      ensureAnnualPattern(prepaidId, '年払い（前受金11カ月分）', startOffset + 1, startOffset + 11);
      const range = periodRangeByPattern[`terms-period:${startOffset}:${startOffset + 11}`] ?? periodRange(calendarYear, month, { start_month_offset: startOffset, start_day_type: 'first', start_meter_day_offset: 0, end_month_offset: startOffset + 11, end_day_type: 'last', end_meter_day_offset: 0 });
      ensureAnnualPattern(`terms-period:${startOffset}:${startOffset + 11}`, '年払い・12カ月分', startOffset, startOffset + 11);
      return [{ id: `${key}:annual-charge`, name, ...common, unitPrice: yen.format(amount), note: annualNote(range.start, range.end, '（年払い）'), amount: amount * 12, periodPatternId: `terms-period:${startOffset}:${startOffset + 11}`, blankPeriod: false, annualBilling: { role: 'current_month' as const, monthlyNetAmount: amount, accountingNetAmount: amount * 12, periodStart: range.start, periodEnd: range.end, billedMonth: `${calendarYear}-${String(month).padStart(2, '0')}-01`, ...(terms.recognize_on_invoice ? { recognizeOnInvoice: true } : {}) } }];
    });
    const annualNet = fixedLineSpecs.filter((line) => line.annualBilling?.role !== 'recognition' && line.annualBilling).reduce((sum, line) => sum + line.amount, 0);
    if (annualNet > 0) annualBillingAllocations.push({ invoiceKey, ...splitAnnualBillingTotals(annualNet) });
    else {
      const recognitionNet = fixedLineSpecs.filter((line) => line.annualBilling?.role === 'recognition').reduce((sum, line) => sum + (line.annualBilling?.accountingNetAmount ?? 0), 0);
      if (recognitionNet > 0) annualBillingAllocations.push({ invoiceKey, ...splitAnnualBillingTotals(recognitionNet * 12) });
    }
    const lineSpecs: LineSpec[] = [
      ...fixedLineSpecs,
      ...aggregateMeterLines(invoice.meterLines).map((line, index) => ({ line, index })).sort((left, right) => left.line.invoiceNo - right.line.invoiceNo || left.index - right.index).map(({ line, index }) => ({ id: `meter${index}:${line.name}`, name: line.name, chargeType: line.chargeType, amount: line.amount, quantity: line.usage === null ? '' : usageText.format(line.usage), unit: line.unit, unitPrice: line.unitPrice === null ? '' : unitPriceText.format(line.unitPrice), periodPatternId: line.periodPatternId, blankPeriod: false, note: line.note, annualBilling: undefined })),
    ];
    lineSpecs.forEach((line, index) => {
      const values = emptyValues();
      if (index === 0) { values[0] = String(invoiceNumber); values[1] = invoice.code; values[2] = invoice.displayName || invoice.tenantName; values[3] = invoice.subject || defaultInvoiceSubject(propertyName, invoice.subjectUnits); values[4] = termsDueDate(calendarYear, month, dueTerms); }
      const rowId = `${invoiceKey}:${index}:${line.id}`;
      // 検針データの明細は、小分類で設定した請求期間パターンを最初から選んでおきます。
      const range = line.periodPatternId ? periodRangeByPattern[line.periodPatternId] : undefined;
      if (range) periodPatternByRow[rowId] = line.periodPatternId;
      // 年払いの請求月以外は0円で、明細項目1（請求期間）は空白にします。
      values[10] = line.blankPeriod ? '' : range ? periodText(range.start, range.end) || '未設定' : '未設定'; values[11] = line.name; values[12] = line.quantity; values[13] = line.unit; values[14] = line.unitPrice; values[15] = yen.format(line.amount); values[18] = '課税'; values[20] = line.note;
      rows.push({ id: rowId, invoiceKey, values, chargeType: line.chargeType, tenantId: tenantOfKey(invoiceKey), tenantName: invoice.tenantName, floor: billingFloorForTenant(tenantUnits.get(tenantOfKey(invoiceKey)) ?? invoice.subjectUnits) || invoice.floor, settlementUnitId: invoice.settlementUnitId, billedByAssetId: invoice.billedByAssetId, sourceContractId: invoice.sourceContractId, sourceAssetId: propertyId, annualBilling: line.annualBilling });
    });
  }
  if (incomingSourceContractIds.length) {
    const sourceAssetIds = [...new Set(incomingSourceContractIds.map((id) => targetAssetByMainContract.get(id)).filter((id): id is string => Boolean(id)))];
    const { data: linkedAssets, error: linkedAssetsError } = await client.from('asset_master').select('asset_id,asset_name,short_name').in('asset_id', sourceAssetIds);
    if (linkedAssetsError) throw new Error(`他ビルの名称を読み込めませんでした: ${linkedAssetsError.message}`);
    for (const asset of linkedAssets ?? []) {
      const source = await buildInvoiceSheet(client, asset.asset_id, asset.short_name || asset.asset_name, calendarYear, month);
      const linked = source.sheet.rows.filter((row) => row.billedByAssetId === propertyId && row.sourceContractId && incomingSourceContractIds.includes(row.sourceContractId));
      for (const row of linked) {
        const destination = rows.find((item) => item.tenantId === row.tenantId && !item.billedByAssetId);
        if (!destination) throw new Error(`${asset.short_name || asset.asset_name}の${row.tenantName}に対応する主契約の請求書がありません。`);
        const values = [...row.values];
        for (let index = 0; index <= 7; index += 1) values[index] = '';
        // 発行先の行でも、明細項目名と請求期間は元の契約の内容をそのまま使う。
        const lastDestinationRow = rows.reduce((index, item, position) => item.invoiceKey === destination.invoiceKey ? position : index, -1);
        rows.splice(lastDestinationRow + 1, 0, { ...row, id: `${destination.invoiceKey}:cross:${asset.asset_id}:${row.id}`, invoiceKey: destination.invoiceKey, values, sourceAssetId: asset.asset_id, sourceRowId: row.id, billedByAssetId: undefined });
      }
    }
  }
  // 入金期限の欄は期日の早い順に並べます。
  duePatterns.sort((left, right) => dueTime({ due_month_offset: left.month_offset, due_day_of_month: left.day_of_month, due_holiday_adjustment: left.holiday_adjustment } as BillingTerms) - dueTime({ due_month_offset: right.month_offset, due_day_of_month: right.day_of_month, due_holiday_adjustment: right.holiday_adjustment } as BillingTerms));
  duePatterns.forEach((pattern, index) => { pattern.pattern_number = index + 1; });
  return {
    sheet: {
      rows: recalcInvoices(rows), annualBillingAllocations, duePatternByInvoice,
      dueDateByPattern: Object.fromEntries(duePatterns.map((pattern) => [pattern.billing_due_date_pattern_id, termsDueDate(calendarYear, month, { due_month_offset: pattern.month_offset, due_day_of_month: pattern.day_of_month, due_holiday_adjustment: pattern.holiday_adjustment })])), periodPatternByRow, periodRangeByPattern, invoiceNote: '', showInvoiceNote: false,
    },
    duePatterns, periodPatterns, meterNotice,
    termsNotice: mixedInvoices.length ? `入金期日・請求期間の条件が異なる契約が同じ請求書に含まれています（一番早い入金期日で作成しました。確認してください）: ${mixedInvoices.join('、')}` : '',
  };
}

// ---- 保存 ----
const monthStart = (calendarYear: number, month: number) => `${calendarYear}-${String(month).padStart(2, '0')}-01`;
export type SavedInvoiceSheet = { sheet: InvoiceSheet; savedAt: string };

// 保存済みの請求書でも、テナント請求画面の名称は現在のコード設定を使う。
export async function applyCurrentBillingDisplayNames(client: SupabaseClient, propertyId: string, rows: InvoiceRow[]): Promise<InvoiceRow[]> {
  const { data, error } = await client.from('billing_code')
    .select('issue_code, invoice_display_name, recipient_name, invoice_subject').eq('property_id', propertyId);
  if (error) throw new Error(`請求書表示名を読み込めませんでした: ${error.message}`);
  const codes = new Map((data ?? []).map((code) => [code.issue_code, code]));
  return rows.map((row) => {
    const code = codes.get(row.values[1]);
    if (!code) return row;
    const displayName = code.invoice_display_name?.trim() || code.recipient_name;
    const values = [...row.values];
    if (displayName) values[2] = displayName;
    if (code.invoice_subject !== null) values[3] = code.invoice_subject;
    return { ...row, values };
  });
}

export async function loadSavedInvoiceSheet(client: SupabaseClient, propertyId: string, calendarYear: number, month: number): Promise<SavedInvoiceSheet | null> {
  const { data, error } = await client.from('tenant_invoice_sheet').select('sheet, saved_at').eq('asset_id', propertyId).eq('billing_month', monthStart(calendarYear, month)).maybeSingle();
  if (error) throw new Error(`保存した請求書作成の内容を読み込めませんでした: ${error.message}`);
  if (!data) return null;
  const sheet = data.sheet as InvoiceSheet;
  // 保存した内容の金額は、明細から出し直してそろえます（保存時点の計算と同じ結果になります）。
  return { sheet: { ...sheet, rows: recalcInvoices(sheet.rows ?? []) }, savedAt: data.saved_at as string };
}

// 発行側で修正した明細額を、売上計上先の物理ビルの明細へ反映する。
export async function resolveCrossAssetRows(client: SupabaseClient, propertyId: string, calendarYear: number, month: number, rows: InvoiceRow[]): Promise<InvoiceRow[]> {
  const billingAssets = [...new Set(rows.map((row) => row.billedByAssetId).filter((id): id is string => Boolean(id)))];
  if (!billingAssets.length) return rows;
  const { data, error } = await client.from('tenant_invoice_sheet').select('sheet').eq('billing_month', monthStart(calendarYear, month)).in('asset_id', billingAssets);
  if (error) throw new Error(`他ビルの発行明細を読み込めませんでした: ${error.message}`);
  const bySourceRow = new Map<string, { row: InvoiceRow; code: string }>();
  for (const record of data ?? []) {
    const targetRows = (record.sheet as InvoiceSheet).rows;
    const codes = new Map(targetRows.filter((row) => row.values[1]).map((row) => [row.invoiceKey, row.values[1]]));
    for (const row of targetRows) if (row.sourceAssetId === propertyId && row.sourceRowId) bySourceRow.set(row.sourceRowId, { row, code: codes.get(row.invoiceKey) ?? '' });
  }
  return rows.map((row) => {
    const linked = bySourceRow.get(row.id);
    if (!linked) return row;
    const values = [...row.values];
    if (linked.code) values[1] = linked.code;
    if (linked.row.values[10] && linked.row.values[10] !== '未設定') values[10] = linked.row.values[10];
    for (const column of [12, 13, 14, 15, 18, 20]) values[column] = linked.row.values[column];
    return { ...row, values };
  });
}

export async function saveInvoiceSheet(client: SupabaseClient, propertyId: string, calendarYear: number, month: number, sheet: InvoiceSheet): Promise<string> {
  const savedAt = new Date().toISOString();
  const { error } = await client.from('tenant_invoice_sheet').upsert({
    asset_id: propertyId, billing_month: monthStart(calendarYear, month), sheet: { ...sheet, rows: recalcInvoices(sheet.rows) }, saved_at: savedAt,
  }, { onConflict: 'asset_id,billing_month' });
  if (error) throw new Error(`請求書作成の内容を保存できませんでした: ${error.message}`);
  return savedAt;
}

// ---- 入金明細・請求明細 ----
// 請求書1通を明細の1行にします。請求種別ごとの金額は明細の金額を請求種別で合計し、税抜・消費税・税込は請求書の金額を使います。
export type StatementRow = {
  key: string; tenantId: string; code: string; floor: string; tenantName: string;
  amounts: Record<string, number>; counts: Record<string, number>; subtotal: number; tax: number; total: number; dueDate: string;
  annualBillingLabel?: string;
};
export function statementRows(rows: InvoiceRow[]): StatementRow[] {
  const result = new Map<string, StatementRow>();
  for (const row of recalcInvoices(rows)) {
    let statement = result.get(row.invoiceKey);
    if (!statement) {
      statement = {
        key: row.invoiceKey, tenantId: row.tenantId, code: row.values[1], floor: row.floor, tenantName: row.settlementUnitId ? `敷金精算（${row.tenantName}）` : row.values[2] || row.tenantName,
        amounts: {}, counts: {}, subtotal: numberValue(row.values[5]), tax: numberValue(row.values[6]), total: numberValue(row.values[7]), dueDate: row.values[4],
      };
      result.set(row.invoiceKey, statement);
    }
    const chargeType = row.chargeType ?? '';
    statement.amounts[chargeType] = (statement.amounts[chargeType] ?? 0) + numberValue(row.values[15]);
    if (/駐車|駐輪/.test(chargeType)) statement.counts[chargeType] = (statement.counts[chargeType] ?? 0) + numberValue(row.values[12]);
  }
  return [...result.values()];
}

// 請求額とは別に、年払いの対象期間に属する当月の売上計上額を表示します。
export function annualRecognitionRows(rows: InvoiceRow[], billingMonth: string): StatementRow[] {
  const byInvoice = new Map(statementRows(rows).map((row) => [row.key, row]));
  const annualByInvoice = new Map<string, InvoiceRow[]>();
  for (const row of rows) if (row.annualBilling && row.annualBilling.role !== 'prepaid' && !row.annualBilling.recognizeOnInvoice) annualByInvoice.set(row.invoiceKey, [...(annualByInvoice.get(row.invoiceKey) ?? []), row]);
  const [year, month] = billingMonth.slice(0, 7).split('-').map(Number);
  return [...annualByInvoice].flatMap(([invoiceKey, lines]) => {
    const start = lines.map((line) => (line.annualBilling?.periodStart ?? line.values[20])?.match(/^(\d{4})[/-](\d{1,2})[/-]\d{1,2}/) ?? line.values[10]?.match(/^(\d{4})\/(\d{1,2})\/\d{1,2}～/)).find(Boolean);
    if (!start) return [];
    const index = (year - Number(start[1])) * 12 + month - Number(start[2]);
    if (index < 0 || index >= 12) return [];
    const statement = byInvoice.get(invoiceKey);
    if (!statement) return [];
    const monthly = lines.reduce((sum, line) => sum + (line.annualBilling?.monthlyNetAmount ?? 0), 0);
    const recognized = index === 0 ? splitAnnualBillingTotals(monthly * 12).currentMonth : splitAnnualBillingTotals(monthly * 12).monthlyRecognition;
    const amounts = Object.fromEntries([...new Set(lines.map((line) => line.chargeType))].map((type) => [type, lines.filter((line) => line.chargeType === type).reduce((sum, line) => sum + (line.annualBilling?.monthlyNetAmount ?? 0), 0)]));
    const firstType = lines[0]?.chargeType;
    if (index === 0 && firstType) amounts[firstType] = (amounts[firstType] ?? 0) + recognized.net - monthly;
    const billedMonth = lines.find((line) => line.annualBilling?.billedMonth)?.annualBilling?.billedMonth;
    const annualBillingLabel = billedMonth ? `※${Number(billedMonth.slice(0, 4))}年${Number(billedMonth.slice(5, 7))}月請求分` : undefined;
    return [{ ...statement, key: `${invoiceKey}:recognition`, annualBillingLabel, amounts, counts: {}, subtotal: recognized.net, tax: recognized.tax, total: recognized.total }];
  });
}

export function previousAnnualRecognitionRows(currentRows: InvoiceRow[], previousRows: InvoiceRow[], billingMonth: string): StatementRow[] {
  const current = billingMonth.match(/^(\d{4})-(\d{1,2})/);
  const currentIndex = current ? Number(current[1]) * 12 + Number(current[2]) : 0;
  const awaitingPreviousPeriod = new Set(currentRows.filter((row) => row.annualBilling?.role === 'current_month'
    && !row.annualBilling.recognizeOnInvoice
    && (() => { const start = row.annualBilling.periodStart?.match(/^(\d{4})[/-](\d{1,2})/); return start && Number(start[1]) * 12 + Number(start[2]) > currentIndex; })()).map((row) => row.invoiceKey));
  return annualRecognitionRows(previousRows, billingMonth).filter((row) => awaitingPreviousPeriod.has(row.key.replace(/:recognition$/, '')));
}

export type StatementBillingCode = { billing_code_id: string; tenant_id: string | null; issue_code: string; recipient_name: string; invoice_display_name: string | null; tenant?: { tenant_name: string } | { tenant_name: string }[] | null };

export function includeUnbilledCodes(rows: StatementRow[], codes: StatementBillingCode[]): StatementRow[] {
  const countsByTenant = new Map<string, number>();
  for (const code of codes) if (code.tenant_id) countsByTenant.set(code.tenant_id, (countsByTenant.get(code.tenant_id) ?? 0) + 1);
  const existing = new Set(rows.map((row) => row.code));
  const result = [...rows];
  for (const code of codes) {
    if (!code.tenant_id || (countsByTenant.get(code.tenant_id) ?? 0) < 2 || existing.has(code.issue_code)) continue;
    const tenant = Array.isArray(code.tenant) ? code.tenant[0] : code.tenant;
    const sibling = [...result].reverse().find((row) => row.tenantId === code.tenant_id);
    const index = sibling ? result.findIndex((row) => row.key === sibling.key) + 1 : result.length;
    result.splice(index, 0, { key: `unbilled:${code.billing_code_id}`, tenantId: code.tenant_id, code: code.issue_code, floor: sibling?.floor ?? '', tenantName: code.invoice_display_name || code.recipient_name || tenant?.tenant_name || '', amounts: {}, counts: {}, subtotal: 0, tax: 0, total: 0, dueDate: '' });
    existing.add(code.issue_code);
  }
  return result;
}

export function alignStatementTenantFloors(rows: StatementRow[]): StatementRow[] {
  const floorsByCode = new Map<string, string[]>();
  for (const row of rows) {
    const key = `${row.tenantId}:${row.code}`;
    const floors = floorsByCode.get(key) ?? [];
    for (const floor of row.floor.split('・').filter(Boolean)) if (!floors.includes(floor)) floors.push(floor);
    floorsByCode.set(key, floors);
  }
  return rows.map((row) => ({ ...row, floor: floorsByCode.get(`${row.tenantId}:${row.code}`)?.join('・') || row.floor }));
}

export function statementChargeRows(rows: InvoiceRow[], knownChargeTypes: Set<string>): InvoiceRow[] {
  return rows.map((row) => knownChargeTypes.has(row.chargeType) ? row : { ...row, chargeType: 'その他' });
}
