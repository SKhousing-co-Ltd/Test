// 検針データの画面とSupabaseの間の読み書きです。
// 画面が扱う形（BuildingConfig／TenantConfig／AssetMeter）と、テーブルの行を相互に変換します。
//
// 保存は明示的な「保存」ボタンでまとめて行うため、読み込んだ時点のスナップショットを
// 覚えておき、保存時に「消えた行」を削除し、残っている行をupsertします。
import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  BuildingConfig, Category, CategoryId, ContractRow, PriceMode, RoundingMode, SubItem, SumMode, Surcharge, TaxMode, TenantConfig, TenantResult,
  SurchargePurchase, VariablePriceInput, VariablePriceMethod,
} from './meterReading';
import { periodEdge, type BillingPeriodPattern } from './billingDates.ts';
import { basicRatioKey, calculateAll, contractPriceKey, emptySurchargePurchase, emptyVariablePrice, meterSourceOrder, subItemDefaults, type MeterInvoiceLine } from './meterReading.ts';
import type { AssetMeter, InputMode, MeterBreak, Occupancy, Period, UnitAssignment, UnitOption } from './meterAllocation';
import { allocateMeters, basicRatios, eachDay, meteredUnitIds, monthFirst, occupancyRange, occupantsIn, readingPeriod, rowIndexForUnit, totalUsage } from './meterAllocation.ts';
import { loadSavedTenantOrder, orderTenants } from './tenantOrder.ts';

export type MeterReadingSnapshot = {
  building: BuildingConfig;
  persistedSubItemIds?: string[];
  tenants: TenantConfig[];
  meters: AssetMeter[];
  // 当月と前月の検針日です。前月の検針日は、検針期間（前回検針日の翌日から）を決めるのに使います。
  meterDate: string;
  previousMeterDate: string;
  status: 'draft' | 'confirmed';
  // 物件の区画と、前月1日から翌月末日までの日ごとの入居状況です。
  units: UnitOption[];
  splitUnits?: UnitOption[];
  billingUnits?: Array<{ id: string; name: string; tenantId: string; memberUnitIds: string[] }>;
  occupancy: Occupancy;
  // 前月の当月指針（メーターごと）です。前月指針を手入力から自動に戻すときに使います。
  previousMonthReadings: Record<string, number>;
  // 保存済みの契約行です。中間検針で一覧に居ないテナントが出てきたとき、保存済みの設定で加えるために使います。
  savedContracts: Record<string, ContractRow[]>;
  invoiceSplitTenantIds: string[];
  // DBに保存済みの契約行のidです。未保存の契約行があるうちは確定できません（確定額が契約行を参照するため）。
  persistedContractIds: string[];
};

export const categoryIds: CategoryId[] = ['electric', 'water', 'gas'];
const categoryNames: Record<CategoryId, string> = { electric: '電気', water: '水道', gas: 'ガス' };
const defaultUnits: Record<CategoryId, string> = { electric: 'kWh', water: '㎥', gas: '㎥' };
// 消費税率です。税込単価を税抜へ戻すときに使います。
const taxRate = 0.1;

export const newId = () => crypto.randomUUID();
const monthStart = (year: number, month: number) => `${year}-${String(month).padStart(2, '0')}-01`;
export const previousMonthOf = (year: number, month: number) => {
  const date = new Date(year, month - 2, 1);
  return { year: date.getFullYear(), month: date.getMonth() + 1 };
};
const numberOrNull = (value: unknown) => value === null || value === undefined || value === '' ? null : Number(value);

type CategorySettingRow = { asset_id: string; category: CategoryId; usage_unit: string; is_billable: boolean; is_basic_billable: boolean; separate_invoice_lines: boolean };
type SubItemRow = {
  asset_meter_sub_item_id: string; asset_id: string; category: CategoryId; sub_item_name: string; sub_item_kind: 'basic' | 'custom';
  asset_billing_line_item_id: string | null; price_mode: PriceMode; default_unit_price: number | null; tax_mode: TaxMode;
  tax_rounding_mode: RoundingMode | 'none'; amount_calculation_scope: SubItem['amountCalculationScope']; usage_rounding_digits: number; usage_rounding_mode: RoundingMode; usage_display_digits: number;
  billing_period_pattern_id: string | null; sort_order: number;
  variable_price_method: VariablePriceMethod; unit_price_rounding_digits: number; unit_price_rounding_mode: RoundingMode;
  show_unit_price_on_invoice: boolean; input_mode: InputMode | null;
  invoice_by_meter_tag: boolean;
  is_monthly_fixed: boolean;
};
type MonthSubItemRow = {
  asset_meter_sub_item_id: string; unit_price: number | null;
  billed_inclusive: number | null; billed_tax: number | null; billed_exclusive: number | null; billed_usage: number | null;
};
type SurchargeRow = { asset_meter_surcharge_id: string; asset_id: string; category: CategoryId; surcharge_name: string; asset_billing_line_item_id: string | null; is_billable: boolean; billing_period_pattern_id: string | null; calculation_scope: 'tenant' | 'unit' };
type ContractRowRecord = {
  meter_reading_contract_id: string; asset_id: string; tenant_id: string; row_no: number; invoice_number: number;
  electric_billable: boolean; water_billable: boolean; gas_billable: boolean; surcharge_billable: Record<string, boolean> | null;
  electric_sum_mode: SumMode; water_sum_mode: SumMode; gas_sum_mode: SumMode;
  amount_rounding_mode: RoundingMode; note: string | null; split_label: string | null;
  split_items: Array<'rent' | 'common' | 'storage' | 'signage' | 'variable'> | null; invoice_note: string | null;
};
type ContractItemRow = { meter_reading_contract_id: string; asset_meter_sub_item_id: string; is_billable: boolean; unit_price: number | null; fixed_amount: number | null };

// 基本料を契約区画へ移す前のデータには、is_billable=false のまま固定額が
// 保存されていない行があります。現在は契約区画の基本料が請求の根拠なので、
// その旧形式だけは既定の「請求する」として読み込みます。
export const contractItemBillable = (subItem: Pick<SubItem, 'kind'>, item?: Pick<ContractItemRow, 'is_billable' | 'fixed_amount'>) =>
  item ? (subItem.kind === 'basic' && item.fixed_amount == null ? true : item.is_billable) : true;
type MonthlyFixedChargeRow = { billing_month: string; meter_reading_contract_id: string; lease_contract_unit_id: string | null; asset_meter_sub_item_id: string; amount: number };
type MeterRow = { asset_meter_id: string; asset_id: string; asset_meter_sub_item_id: string; asset_meter_tag_id: string | null; use_tag_billing_line_item: boolean; meter_code: string; meter_label: string | null; is_active: boolean };
type AssignmentRow = { asset_meter_unit_assignment_id: string; asset_meter_id: string; unit_id: string | null; lease_contract_billing_unit_id: string | null; effective_from: string; effective_to: string | null };
type BreakRow = { asset_meter_id: string; break_date: string; reading: number | null; usage_amount: number | null };
type OccupancyRow = { occupancy_date: string; unit_id: string; unit_type: string; tenant_id: string; tenant_name: string };
type UnitRow = { unit_id: string; unit_code: string; unit_name: string | null; floor_label: string | null; unit_type: string };
type MonthRow = { asset_id: string; billing_month: string; meter_date: string | null; status: 'draft' | 'confirmed' };
type MonthSurchargeRow = {
  asset_id: string; billing_month: string; asset_meter_surcharge_id: string; unit_price: number;
  purchase_period_start: string | null; purchase_period_end: string | null; purchase_amount_inclusive: number | null; purchase_usage: number | null;
};
type EntryRow = {
  asset_id: string; billing_month: string; asset_meter_id: string; usage_amount: number;
  previous_reading: number | null; current_reading: number | null; previous_reading_manual: boolean | null;
  exchange_removed_reading: number | null; exchange_installed_reading: number | null;
};
type RentRollRow = { tenant_id: string | null; tenant_name: string | null; unit_id: string | null; unit_type: string | null; floor_label: string | null; unit_name: string | null; unit_code: string | null };

// 検針の対象になる貸室の区画種別です。駐車場・駐輪場・アンテナなどだけを契約しているテナントは出しません。
const roomUnitTypes = new Set(['office', 'residential', 'warehouse', 'antenna', 'signage']);
// メーターを付けられる区画です。駐車場などの区画は選択肢に出しません。
const meterUnitExcluded = new Set(['parking', 'bicycle_parking', 'antenna', 'signage']);

const firstError = (...results: Array<{ error: { message: string } | null }>) => results.find((row) => row.error)?.error ?? null;

async function retryFailedFetch<T>(label: string, request: () => PromiseLike<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await request();
    } catch (error) {
      lastError = error;
      const failedFetch = error instanceof TypeError && /failed to fetch/i.test(error.message);
      if (!failedFetch || attempt === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`${label}の通信に失敗しました: ${detail}`);
}

// 物件のテナントを、請求設定のテナント並び順（未設定ならレントロールの階順）で取り出します。
// 同じテナントが複数区画を契約している場合は1件にまとめます。貸室の契約があるテナントだけを対象にします。
async function loadTenantList(client: SupabaseClient, assetId: string, asOfDate: string) {
  const { data, error } = await retryFailedFetch('対象テナント', () =>
    client.rpc('rent_roll_list_with_terms_at_date', { p_property_id: assetId, p_as_of_date: asOfDate }),
  );
  if (error) throw new Error(`テナントを読み込めませんでした: ${error.message}`);
  let saved: Awaited<ReturnType<typeof loadSavedTenantOrder>> = [];
  try {
    saved = await retryFailedFetch('テナント並び順', () => loadSavedTenantOrder(client, assetId));
  } catch (error) {
    console.warn(error);
  }
  const rows = (data ?? []) as RentRollRow[];
  const found = new Map<string, string>();
  for (const row of rows) {
    if (row.tenant_id && row.tenant_name && roomUnitTypes.has(row.unit_type ?? '') && !found.has(row.tenant_id)) found.set(row.tenant_id, row.tenant_name);
  }
  return orderTenants(rows, saved).filter((id) => found.has(id)).map((id) => ({ id, name: found.get(id)! }));
}

export async function loadMeterReading(client: SupabaseClient, assetId: string, year: number, month: number): Promise<MeterReadingSnapshot> {
  const billingMonth = monthStart(year, month);
  const previous = previousMonthOf(year, month);
  const previousMonth = monthStart(previous.year, previous.month);
  const tenantList = await loadTenantList(client, assetId, billingMonth);
  // 基本料の日割りは基本料の請求期間で数えるため、請求期間パターンが指す月まで入居状況を読みます。
  const patternResult = await retryFailedFetch('請求期間パターン', () => client.from('asset_billing_period_pattern').select('billing_period_pattern_id, start_month_offset, start_day_type, start_meter_day_offset, end_month_offset, end_day_type, end_meter_day_offset').eq('asset_id', assetId));
  if (patternResult.error) throw new Error(`請求期間パターンを読み込めませんでした: ${patternResult.error.message}`);
  const patternRows = (patternResult.data ?? []) as Array<BillingPeriodPattern & { billing_period_pattern_id: string }>;
  const offsets = patternRows.flatMap((row) => [row.start_month_offset, row.end_month_offset]);
  const range = occupancyRange(year, month, -Math.min(0, ...offsets), Math.max(0, ...offsets));
  // RPCの既定上限（1,000行）で入居履歴が途中で切れると、基本料を誤って日割りする。
  const loadAllOccupancy = async () => {
    const rows: OccupancyRow[] = [];
    const pageSize = 1000;
    for (let offset = 0; ; offset += pageSize) {
      const page = await client.rpc('meter_unit_occupancy', { p_property_id: assetId, p_from: range.start, p_to: range.end })
        .order('occupancy_date').order('unit_id').range(offset, offset + pageSize - 1);
      if (page.error) return { data: null, error: page.error };
      rows.push(...(page.data ?? []) as OccupancyRow[]);
      if ((page.data ?? []).length < pageSize) return { data: rows, error: null };
    }
  };

  // 旧検針設定は参照先が多いため、ブラウザーの同時接続上限で通信が切れないよう
  // 小さなグループに分けて読み込みます。
  const [settingResult, subItemResult, surchargeResult, contractResult, meterResult, monthResult] = await retryFailedFetch('検針基本設定', () => Promise.all([
    client.from('asset_meter_category_setting').select('asset_id, category, usage_unit, is_billable, is_basic_billable, separate_invoice_lines').eq('asset_id', assetId),
    client.from('asset_meter_sub_item').select('asset_meter_sub_item_id, asset_id, category, sub_item_name, sub_item_kind, asset_billing_line_item_id, price_mode, default_unit_price, tax_mode, tax_rounding_mode, amount_calculation_scope, usage_rounding_digits, usage_rounding_mode, usage_display_digits, billing_period_pattern_id, sort_order, variable_price_method, unit_price_rounding_digits, unit_price_rounding_mode, show_unit_price_on_invoice, invoice_by_meter_tag, input_mode, is_monthly_fixed').eq('asset_id', assetId).order('sort_order'),
    client.from('asset_meter_surcharge').select('asset_meter_surcharge_id, asset_id, category, surcharge_name, asset_billing_line_item_id, is_billable, billing_period_pattern_id, calculation_scope').eq('asset_id', assetId).order('surcharge_name'),
    client.from('meter_reading_contract').select('meter_reading_contract_id, asset_id, tenant_id, row_no, invoice_number, electric_billable, water_billable, gas_billable, surcharge_billable, electric_sum_mode, water_sum_mode, gas_sum_mode, amount_rounding_mode, note, split_label, split_items, invoice_note').eq('asset_id', assetId).order('row_no'),
    client.from('asset_meter').select('asset_meter_id, asset_id, asset_meter_sub_item_id, asset_meter_tag_id, use_tag_billing_line_item, meter_code, meter_label, is_active').eq('asset_id', assetId).order('sort_order').order('meter_code'),
    client.from('meter_reading_month').select('asset_id, billing_month, meter_date, status').eq('asset_id', assetId).in('billing_month', [billingMonth, previousMonth]),
  ]));
  const [monthSurchargeResult, entryResult, splitResult, monthSubItemResult, assignmentResult, breakResult] = await retryFailedFetch('月次検針データ', () => Promise.all([
    client.from('meter_reading_month_surcharge').select('asset_id, billing_month, asset_meter_surcharge_id, unit_price, purchase_period_start, purchase_period_end, purchase_amount_inclusive, purchase_usage').eq('asset_id', assetId).eq('billing_month', billingMonth),
    // 前月の当月指針を今月の前月指針として使うため、前月分もあわせて読みます。
    client.from('meter_reading_entry').select('asset_id, billing_month, asset_meter_id, usage_amount, previous_reading, current_reading, previous_reading_manual, exchange_removed_reading, exchange_installed_reading').eq('asset_id', assetId).in('billing_month', [billingMonth, previousMonth]),
    client.from('billing_invoice_split_setting').select('split_mode, code:billing_code!inner(tenant_id)').eq('asset_id', assetId).eq('split_mode', 'unit'),
    client.from('meter_reading_month_sub_item').select('asset_meter_sub_item_id, unit_price, billed_inclusive, billed_tax, billed_exclusive, billed_usage').eq('asset_id', assetId).eq('billing_month', billingMonth),
    client.from('asset_meter_unit_assignment').select('asset_meter_unit_assignment_id, asset_meter_id, unit_id, lease_contract_billing_unit_id, effective_from, effective_to, meter:asset_meter!asset_meter_unit_assignment_asset_meter_id_fkey!inner(asset_id)').eq('meter.asset_id', assetId).order('effective_from'),
    client.from('meter_reading_break').select('asset_meter_id, break_date, reading, usage_amount').eq('asset_id', assetId).eq('billing_month', billingMonth).order('break_date'),
  ]));
  const [occupancyResult, unitResult, billingUnitResult, lineItemResult, contractPriceResult, priceSettingResult] = await retryFailedFetch('契約・区画設定', () => Promise.all([
    loadAllOccupancy(),
    client.from('unit_master').select('unit_id, unit_code, unit_name, floor_label, unit_type').eq('property_id', assetId).eq('is_active', true).order('floor_label').order('unit_code'),
    client.from('lease_contract_billing_unit').select('lease_contract_billing_unit_id, billing_unit_name, contract:lease_contract!inner(tenant_id), members:lease_contract_billing_unit_member(contractUnit:lease_contract_unit!inner(unit_id, unit:unit_master!inner(property_id)))').eq('members.contractUnit.unit.property_id', assetId).order('sort_order'),
    // 公共料金の単価・基本料は契約区画で持ちます。明細項目の既定単価は、契約区画に単価が無いときに使います。
    client.from('asset_billing_line_item').select('asset_billing_line_item_id, default_unit_price, default_tax_mode').eq('asset_id', assetId),
    client.from('lease_contract_unit').select('unit_id, rounding:utility_amount_rounding_mode, unit:unit_master!inner(property_id), contract:lease_contract!inner(tenant_id), prices:lease_contract_unit_utility_price(asset_billing_line_item_id, unit_price, tax_mode, billing_month_prices), categoryPrices:lease_contract_unit_category_price(category, unit_price, tax_mode, billing_month_prices), basics:lease_contract_unit_basic_charge(category, amount, tax_mode)').eq('unit.property_id', assetId),
    client.from('asset_utility_price_setting').select('category, price_scope, default_unit_price, default_tax_mode, billing_frequency').eq('asset_id', assetId),
  ]));

  const failed = firstError(settingResult, subItemResult, surchargeResult, contractResult, meterResult, monthResult, monthSurchargeResult, entryResult, splitResult, monthSubItemResult, assignmentResult, breakResult, occupancyResult, unitResult, billingUnitResult, lineItemResult, contractPriceResult, priceSettingResult);
  if (failed) throw new Error(`検針データを読み込めませんでした: ${failed.message}`);

  const settingRows = (settingResult.data ?? []) as CategorySettingRow[];
  const subItemRows = (subItemResult.data ?? []) as SubItemRow[];
  const surchargeRows = (surchargeResult.data ?? []) as SurchargeRow[];
  const contractRows = (contractResult.data ?? []) as ContractRowRecord[];
  const meterRows = (meterResult.data ?? []) as MeterRow[];
  const monthRows = (monthResult.data ?? []) as MonthRow[];
  const monthSurchargeRows = (monthSurchargeResult.data ?? []) as MonthSurchargeRow[];
  const allEntryRows = (entryResult.data ?? []) as EntryRow[];
  const entryRows = allEntryRows.filter((row) => row.billing_month === billingMonth);
  const previousEntryRows = allEntryRows.filter((row) => row.billing_month === previousMonth);

  // 契約行の小分類設定・分割行の区画は、契約行が決まってからでないと引けません。
  const contractIds = contractRows.map((row) => row.meter_reading_contract_id);
  let contractItemRows: ContractItemRow[] = [];
  let monthlyFixedRows: MonthlyFixedChargeRow[] = [];
  const unitIdsByContract = new Map<string, string[]>();
  const billingUnitIdsByContract = new Map<string, string[]>();
  if (contractIds.length) {
    const [itemResult, contractUnitResult, contractBillingUnitResult, monthlyFixedResult] = await retryFailedFetch('データ分割設定', () => Promise.all([
      client.from('meter_reading_contract_item').select('meter_reading_contract_id, asset_meter_sub_item_id, is_billable, unit_price, fixed_amount').in('meter_reading_contract_id', contractIds),
      client.from('meter_reading_contract_unit').select('meter_reading_contract_id, unit_id').in('meter_reading_contract_id', contractIds),
      client.from('meter_reading_contract_billing_unit').select('meter_reading_contract_id, lease_contract_billing_unit_id').in('meter_reading_contract_id', contractIds),
      client.from('meter_reading_month_fixed_charge').select('billing_month, meter_reading_contract_id, lease_contract_unit_id, asset_meter_sub_item_id, amount').eq('asset_id', assetId).lte('billing_month', billingMonth).in('meter_reading_contract_id', contractIds).order('billing_month', { ascending: false }),
    ]));
    if (itemResult.error) throw new Error(`契約行の設定を読み込めませんでした: ${itemResult.error.message}`);
    if (contractUnitResult.error) throw new Error(`分割行の区画を読み込めませんでした: ${contractUnitResult.error.message}`);
    if (contractBillingUnitResult.error) throw new Error(`分割行の請求区画を読み込めませんでした: ${contractBillingUnitResult.error.message}`);
    if (monthlyFixedResult.error) throw new Error(`毎月定額を読み込めませんでした: ${monthlyFixedResult.error.message}`);
    contractItemRows = (itemResult.data ?? []) as ContractItemRow[];
    monthlyFixedRows = (monthlyFixedResult.data ?? []) as MonthlyFixedChargeRow[];
    for (const row of (contractUnitResult.data ?? []) as Array<{ meter_reading_contract_id: string; unit_id: string }>) {
      unitIdsByContract.set(row.meter_reading_contract_id, [...(unitIdsByContract.get(row.meter_reading_contract_id) ?? []), row.unit_id]);
    }
    for (const row of (contractBillingUnitResult.data ?? []) as Array<{ meter_reading_contract_id: string; lease_contract_billing_unit_id: string }>) {
      billingUnitIdsByContract.set(row.meter_reading_contract_id, [...(billingUnitIdsByContract.get(row.meter_reading_contract_id) ?? []), row.lease_contract_billing_unit_id]);
    }
  }

  // 分類・基本料・増額分は分類ごとに1つずつ必ず必要なので、未登録なら画面上で作ります。
  // 新しい行はここでidを採番しておき、保存時にそのままinsertできるようにします。
  const categories: Category[] = categoryIds.map((id) => {
    const found = settingRows.find((row) => row.category === id);
    return { id, name: categoryNames[id], unit: found?.usage_unit ?? defaultUnits[id], billable: found?.is_billable ?? true, fixedBillable: found?.is_basic_billable ?? false, separateInvoiceLines: found?.separate_invoice_lines ?? false };
  });

  const monthlyBySubItem = new Map(((monthSubItemResult.data ?? []) as MonthSubItemRow[]).map((row): [string, VariablePriceInput] => [row.asset_meter_sub_item_id, {
    unitPrice: numberOrNull(row.unit_price), billedInclusive: numberOrNull(row.billed_inclusive), billedTax: numberOrNull(row.billed_tax),
    billedExclusive: numberOrNull(row.billed_exclusive), billedUsage: numberOrNull(row.billed_usage),
  }]));
  const subItems: SubItem[] = [];
  for (const id of categoryIds) {
    const own = subItemRows.filter((row) => row.category === id);
    if (!own.some((row) => row.sub_item_kind === 'basic')) {
      subItems.push({ id: newId(), categoryId: id, name: '基本料', kind: 'basic', lineItemId: '', priceMode: 'fixed', defaultUnitPrice: null, taxMode: 'exclusive', taxRoundingMode: 'floor', amountCalculationScope: 'tenant', usageRoundingDigits: 1, usageDisplayDigits: 1, usageRoundingMode: 'round', periodPatternId: '', ...subItemDefaults() });
    }
    for (const row of own) {
      subItems.push({
        id: row.asset_meter_sub_item_id, categoryId: row.category, name: row.sub_item_name, kind: row.sub_item_kind,
        lineItemId: row.asset_billing_line_item_id ?? '', priceMode: row.price_mode, defaultUnitPrice: row.default_unit_price,
        taxMode: row.tax_mode, taxRoundingMode: row.tax_rounding_mode, amountCalculationScope: row.amount_calculation_scope,
        usageRoundingDigits: row.usage_rounding_digits, usageRoundingMode: row.usage_rounding_mode, usageDisplayDigits: row.usage_display_digits,
        periodPatternId: row.billing_period_pattern_id ?? '',
        variablePriceMethod: row.variable_price_method, unitPriceRoundingDigits: row.unit_price_rounding_digits, unitPriceRoundingMode: row.unit_price_rounding_mode,
        monthly: monthlyBySubItem.get(row.asset_meter_sub_item_id) ?? emptyVariablePrice(),
        showUnitPriceOnInvoice: row.show_unit_price_on_invoice,
        invoiceByMeterTag: row.invoice_by_meter_tag ?? false,
        isMonthlyFixed: row.is_monthly_fixed,
        // 検針値は使用量で入力します（指針入力は使いません。以前に指針入力へ切り替えた小分類も使用量に戻します）。
        inputMode: 'usage',
      });
    }
  }
  // 基本料が先、その後は登録順に並べます。
  subItems.sort((left, right) => categoryIds.indexOf(left.categoryId) - categoryIds.indexOf(right.categoryId) || (left.kind === right.kind ? 0 : left.kind === 'basic' ? -1 : 1));

  const monthBySurcharge = new Map(monthSurchargeRows.map((row) => [row.asset_meter_surcharge_id, row]));
  const purchaseOf = (row: MonthSurchargeRow | undefined): SurchargePurchase => row ? {
    periodStart: row.purchase_period_start ?? '', periodEnd: row.purchase_period_end ?? '',
    amountInclusive: numberOrNull(row.purchase_amount_inclusive), usage: numberOrNull(row.purchase_usage),
  } : emptySurchargePurchase();
  const surcharges: Surcharge[] = [];
  for (const id of categoryIds) {
    const own = surchargeRows.filter((row) => row.category === id);
    if (!own.length) {
      surcharges.push({ id: newId(), name: `${categoryNames[id]}増額分`, categoryId: id, unitPrice: 0, lineItemId: '', billable: false, purchase: emptySurchargePurchase(), periodPatternId: '' });
      continue;
    }
    for (const row of own) {
      const month = monthBySurcharge.get(row.asset_meter_surcharge_id);
      surcharges.push({ id: row.asset_meter_surcharge_id, name: row.surcharge_name, categoryId: row.category, unitPrice: month ? Number(month.unit_price) : 0, lineItemId: row.asset_billing_line_item_id ?? '', billable: row.is_billable, purchase: purchaseOf(month), periodPatternId: row.billing_period_pattern_id ?? '', calculationScope: row.calculation_scope ?? 'tenant' });
    }
  }

  const splitTenants = new Set<string>();
  for (const row of (splitResult.data ?? []) as Array<{ code: { tenant_id: string | null } | Array<{ tenant_id: string | null }> | null }>) {
    const code = Array.isArray(row.code) ? row.code[0] : row.code;
    if (code?.tenant_id) splitTenants.add(code.tenant_id);
  }

  const itemsByContract = new Map<string, ContractItemRow[]>();
  for (const row of contractItemRows) itemsByContract.set(row.meter_reading_contract_id, [...(itemsByContract.get(row.meter_reading_contract_id) ?? []), row]);
  const latestMonthlyFixedByUnit = new Map<string, MonthlyFixedChargeRow>();
  for (const row of monthlyFixedRows) {
    const key = `${row.meter_reading_contract_id}|${row.asset_meter_sub_item_id}|${row.lease_contract_unit_id ?? 'legacy'}`;
    if (!latestMonthlyFixedByUnit.has(key)) latestMonthlyFixedByUnit.set(key, row);
  }
  const latestMonthlyFixed = new Map<string, number>();
  for (const row of latestMonthlyFixedByUnit.values()) {
    const key = `${row.meter_reading_contract_id}|${row.asset_meter_sub_item_id}`;
    latestMonthlyFixed.set(key, (latestMonthlyFixed.get(key) ?? 0) + Number(row.amount));
  }

  const toContractRow = (record: ContractRowRecord): ContractRow => {
    const items = itemsByContract.get(record.meter_reading_contract_id) ?? [];
    const billable: Record<string, boolean> = {};
    const fixedCharges: Record<string, number> = {};
    for (const subItem of subItems) {
      const found = items.find((row) => row.asset_meter_sub_item_id === subItem.id);
      // 請求有無が未登録の既存テナントと、契約区画への移行前の基本料は
      // 現在の請求状態に合わせて「請求する」として読み込みます。
      billable[subItem.id] = contractItemBillable(subItem, found);
      if (found?.fixed_amount !== null && found?.fixed_amount !== undefined) fixedCharges[subItem.id] = Number(found.fixed_amount);
      if (subItem.isMonthlyFixed) {
        const inherited = latestMonthlyFixed.get(`${record.meter_reading_contract_id}|${subItem.id}`);
        if (inherited !== undefined) fixedCharges[subItem.id] = inherited;
      }
    }
    return {
      id: record.meter_reading_contract_id, invoiceNo: record.invoice_number,
      categoryBillable: { electric: record.electric_billable, water: record.water_billable, gas: record.gas_billable },
      billable: { ...billable, ...record.surcharge_billable }, fixedCharges,
      sumMode: { electric: record.electric_sum_mode, water: record.water_sum_mode, gas: record.gas_sum_mode },
      amountRoundingMode: record.amount_rounding_mode, note: record.note ?? '', splitLabel: record.split_label ?? '',
      splitItems: record.split_items ?? ['rent', 'common', 'storage', 'variable'], invoiceNote: record.invoice_note ?? '',
      unitIds: unitIdsByContract.get(record.meter_reading_contract_id) ?? [],
      billingUnitIds: billingUnitIdsByContract.get(record.meter_reading_contract_id) ?? [],
    };
  };

  // メーターです。設置区画の履歴と、対象月の検針値（指針・中間検針）をまとめます。
  const assignmentsByMeter = new Map<string, UnitAssignment[]>();
  for (const row of (assignmentResult.data ?? []) as unknown as AssignmentRow[]) {
    const targetId = row.unit_id ?? (row.lease_contract_billing_unit_id ? `billing:${row.lease_contract_billing_unit_id}` : '');
    assignmentsByMeter.set(row.asset_meter_id, [...(assignmentsByMeter.get(row.asset_meter_id) ?? []), { id: row.asset_meter_unit_assignment_id, unitId: targetId, from: row.effective_from, to: row.effective_to }]);
  }
  const breaksByMeter = new Map<string, MeterBreak[]>();
  for (const row of (breakResult.data ?? []) as BreakRow[]) {
    breaksByMeter.set(row.asset_meter_id, [...(breaksByMeter.get(row.asset_meter_id) ?? []), { date: row.break_date, reading: numberOrNull(row.reading), usage: numberOrNull(row.usage_amount) }]);
  }
  const entryByMeter = new Map(entryRows.map((row) => [row.asset_meter_id, row]));
  const previousReadingByMeter = new Map(previousEntryRows.filter((row) => row.current_reading !== null).map((row) => [row.asset_meter_id, Number(row.current_reading)]));
  const tagIds = [...new Set(meterRows.map((row) => row.asset_meter_tag_id).filter((id): id is string => Boolean(id)))];
  const tagResult = tagIds.length
    ? await client.from('asset_meter_tag').select('asset_meter_tag_id, tag_name, asset_billing_line_item_id').in('asset_meter_tag_id', tagIds)
    : { data: [], error: null };
  if (tagResult.error) throw tagResult.error;
  const tagNames = new Map((tagResult.data ?? []).map((tag) => [tag.asset_meter_tag_id, tag.tag_name]));
  const tagLineItemIds = new Map((tagResult.data ?? []).map((tag) => [tag.asset_meter_tag_id, tag.asset_billing_line_item_id]));
  const meters: AssetMeter[] = meterRows.filter((row) => row.is_active).map((row) => {
    const entry = entryByMeter.get(row.asset_meter_id);
    const manual = entry?.previous_reading_manual ?? false;
    const removed = numberOrNull(entry?.exchange_removed_reading);
    const installed = numberOrNull(entry?.exchange_installed_reading);
    return {
      id: row.asset_meter_id, subItemId: row.asset_meter_sub_item_id, code: row.meter_code, label: row.meter_label ?? '',
      tagId: row.asset_meter_tag_id, tagName: tagNames.get(row.asset_meter_tag_id ?? '') ?? null,
      invoiceLineItemId: row.use_tag_billing_line_item ? tagLineItemIds.get(row.asset_meter_tag_id ?? '') ?? null : null,
      assignments: assignmentsByMeter.get(row.asset_meter_id) ?? [],
      usage: entry ? Number(entry.usage_amount) : 0,
      // 前月指針は、手入力していなければ前月の当月指針を使います。
      previousReading: manual ? numberOrNull(entry?.previous_reading) : previousReadingByMeter.get(row.asset_meter_id) ?? numberOrNull(entry?.previous_reading),
      currentReading: numberOrNull(entry?.current_reading),
      previousReadingManual: manual,
      exchange: removed === null && installed === null ? null : { removedReading: removed, installedReading: installed },
      breaks: breaksByMeter.get(row.asset_meter_id) ?? [],
    };
  });

  const occupancy: Occupancy = new Map();
  for (const row of (occupancyResult.data ?? []) as OccupancyRow[]) {
    const day = occupancy.get(row.occupancy_date) ?? new Map();
    day.set(row.unit_id, { tenantId: row.tenant_id, tenantName: row.tenant_name, unitType: row.unit_type });
    occupancy.set(row.occupancy_date, day);
  }
  const units: UnitOption[] = ((unitResult.data ?? []) as UnitRow[]).filter((row) => !meterUnitExcluded.has(row.unit_type))
    .map((row) => ({ id: row.unit_id, code: row.unit_code, name: row.unit_name ?? '', floor: row.floor_label ?? '', type: row.unit_type }));
  const splitUnits: UnitOption[] = ((unitResult.data ?? []) as UnitRow[]).filter((row) => !meterUnitExcluded.has(row.unit_type) || row.unit_type === 'signage')
    .map((row) => ({ id: row.unit_id, code: row.unit_code, name: row.unit_name ?? '', floor: row.floor_label ?? '', type: row.unit_type }));
  const billingUnits = ((billingUnitResult.data ?? []) as unknown as Array<{ lease_contract_billing_unit_id: string; billing_unit_name: string; contract: { tenant_id: string } | Array<{ tenant_id: string }>; members: Array<{ contractUnit: { unit_id: string } | Array<{ unit_id: string }> }> }>).map((row) => ({
    id: row.lease_contract_billing_unit_id,
    name: row.billing_unit_name,
    tenantId: (Array.isArray(row.contract) ? row.contract[0] : row.contract)?.tenant_id ?? '',
    memberUnitIds: row.members.map((member) => (Array.isArray(member.contractUnit) ? member.contractUnit[0] : member.contractUnit)?.unit_id).filter(Boolean),
  }));

  const currentMonth = monthRows.find((row) => row.billing_month === billingMonth);
  const previousRow = monthRows.find((row) => row.billing_month === previousMonth);
  const meterDate = currentMonth?.meter_date ?? '';
  const previousMeterDate = previousRow?.meter_date ?? '';

  // テナントは、請求月の1日時点の入居テナントに、検針期間中に入居・退去したテナントを加えます。
  const period = readingPeriod(year, month, meterDate, previousMeterDate);
  const listed = new Set(tenantList.map((row) => row.id));
  const allTenants = [...tenantList, ...occupantsIn(occupancy, period, meteredUnitIds(meters)).filter((row) => !listed.has(row.id))];
  const savedContracts: Record<string, ContractRow[]> = {};
  for (const record of [...contractRows].sort((left, right) => left.row_no - right.row_no)) {
    savedContracts[record.tenant_id] = [...(savedContracts[record.tenant_id] ?? []), toContractRow(record)];
  }
  const tenants: TenantConfig[] = allTenants.map(({ id, name }) =>
    tenantConfig(id, name, savedContracts[id] ?? [emptyContractRow(subItems)], splitTenants.has(id)));

  return {
    building: { categories, subItems, surcharges, taxRate, categoryBillingActive: categoryBillingActive((priceSettingResult.data ?? []) as PriceSettingRow[], billingMonth.slice(0, 7)), periodPatterns: Object.fromEntries(patternRows.map(({ billing_period_pattern_id: id, ...pattern }) => [id, pattern])), ...contractUtilityTerms((lineItemResult.data ?? []) as LineItemPriceRow[], (contractPriceResult.data ?? []) as unknown as ContractUnitPriceRow[], billingMonth.slice(0, 7), (priceSettingResult.data ?? []) as PriceSettingRow[]) },
    tenants, meters, meterDate, previousMeterDate,
    status: currentMonth?.status ?? 'draft',
    units, splitUnits, billingUnits, occupancy,
    previousMonthReadings: Object.fromEntries(previousReadingByMeter),
    savedContracts, invoiceSplitTenantIds: [...splitTenants], persistedContractIds: contractIds,
    persistedSubItemIds: subItemRows.map((row) => row.asset_meter_sub_item_id),
  };
}

type LineItemPriceRow = { asset_billing_line_item_id: string; default_unit_price: number | null; default_tax_mode: TaxMode };
export type ContractUnitPriceRow = {
  unit_id: string; rounding?: RoundingMode | null; contract: { tenant_id: string } | { tenant_id: string }[] | null;
  prices: Array<{ asset_billing_line_item_id: string; unit_price: number; tax_mode: TaxMode; billing_month_prices: Array<{ start_month: number; end_month: number; unit_price: number }> | null }> | null;
  categoryPrices?: Array<{ category: CategoryId; unit_price: number; tax_mode: TaxMode; billing_month_prices: Array<{ start_month: number; end_month: number; unit_price: number }> | null }> | null;
  basics: Array<{ category: CategoryId; amount: number; tax_mode: TaxMode }> | null;
};
type PriceSettingRow = { category: CategoryId; price_scope: 'line_item' | 'category'; default_unit_price: number | null; default_tax_mode: TaxMode; billing_frequency?: 'monthly' | 'odd' | 'even' };
function categoryBillingActive(settings: PriceSettingRow[], billingMonth: string): Partial<Record<CategoryId, boolean>> {
  const month = Number(billingMonth.slice(5, 7));
  return Object.fromEntries(settings.map((setting) => [setting.category,
    setting.billing_frequency === 'odd' ? month % 2 === 1 : setting.billing_frequency === 'even' ? month % 2 === 0 : true,
  ]));
}
// 契約区画の単価（請求月に該当する期間単価があればそれ）・基本料と、明細項目の既定単価を計算用の形にします。
export function contractUtilityTerms(lineItems: LineItemPriceRow[], contractUnits: ContractUnitPriceRow[], billingMonth: string, settings: PriceSettingRow[] = []): Pick<BuildingConfig, 'contractPrices' | 'contractBasics' | 'lineItemDefaults' | 'categoryPriceScopes' | 'contractCategoryPrices' | 'categoryDefaults' | 'contractRoundings'> {
  const month = Number(billingMonth.slice(5, 7));
  const matchesMonth = (row: { start_month: number; end_month: number }) => row.start_month <= row.end_month
    ? row.start_month <= month && month <= row.end_month
    : month >= row.start_month || month <= row.end_month;
  const categoryPriceScopes: NonNullable<BuildingConfig['categoryPriceScopes']> = {};
  const categoryDefaults: NonNullable<BuildingConfig['categoryDefaults']> = {};
  for (const setting of settings) {
    categoryPriceScopes[setting.category] = setting.price_scope;
    if (setting.price_scope === 'category' && setting.default_unit_price !== null) categoryDefaults[setting.category] = { unitPrice: Number(setting.default_unit_price), taxMode: setting.default_tax_mode };
  }
  const contractCategoryPrices: NonNullable<BuildingConfig['contractCategoryPrices']> = {};
  const lineItemDefaults: NonNullable<BuildingConfig['lineItemDefaults']> = {};
  for (const item of lineItems) if (item.default_unit_price !== null) lineItemDefaults[item.asset_billing_line_item_id] = { unitPrice: Number(item.default_unit_price), taxMode: item.default_tax_mode };
  const contractPrices: NonNullable<BuildingConfig['contractPrices']> = {};
  const contractBasics: NonNullable<BuildingConfig['contractBasics']> = {};
  const contractRoundings: NonNullable<BuildingConfig['contractRoundings']> = {};
  for (const unit of contractUnits) {
    const tenantId = (Array.isArray(unit.contract) ? unit.contract[0] : unit.contract)?.tenant_id;
    if (!tenantId) continue;
    const key = contractPriceKey(unit.unit_id, tenantId);
    contractRoundings[key] = unit.rounding ?? 'floor';
    for (const price of unit.prices ?? []) {
      const period = price.billing_month_prices?.find(matchesMonth);
      (contractPrices[key] ??= {})[price.asset_billing_line_item_id] = { unitPrice: Number(period?.unit_price ?? price.unit_price), taxMode: price.tax_mode };
    }
    for (const price of unit.categoryPrices ?? []) {
      const period = price.billing_month_prices?.find(matchesMonth);
      (contractCategoryPrices[key] ??= {})[price.category] = { unitPrice: Number(period?.unit_price ?? price.unit_price), taxMode: price.tax_mode };
    }
    for (const basic of unit.basics ?? []) (contractBasics[key] ??= {})[basic.category] = { amount: Number(basic.amount), taxMode: basic.tax_mode };
  }
  return { contractPrices, contractBasics, lineItemDefaults, categoryPriceScopes, contractCategoryPrices, categoryDefaults, contractRoundings };
}

// 契約区画に基本料があるテナントは、契約行の基本料を契約区画の基本料（検針期間に入居している区画の合計・税抜）に置き換えます。
// 分割している場合は、区画を受け持つ契約行ごとに合計します。契約区画に基本料が無い分類は、契約行の基本料のままです。
// 金額の小数点以下の処理も、契約行が受け持つ区画（検針期間に入居している区画）の契約情報から決めます。
// 区画ごとに処理が違うときは区画IDの順で最初の区画のもの、契約情報が無い行は切り捨てです。
// 基本料は契約区画に基本料を入れており、かつテナント一覧で請求チェックがオンの契約行だけに請求します。
// 基本料の区画は、基本料の既定の請求期間（periodOf）に入居している区画です。
export function applyContractBasics(tenants: TenantConfig[], building: BuildingConfig, occupancy: Occupancy, period: Period, periodOf: (subItemId: string) => Period = () => period): TenantConfig[] {
  const basics = building.contractBasics ?? {};
  const roundings = building.contractRoundings ?? {};
  const occupiedIn = (target: Period) => {
    const keys = new Set<string>();
    for (const date of eachDay(target)) for (const [unitId, occupant] of occupancy.get(date) ?? []) keys.add(contractPriceKey(unitId, occupant.tenantId));
    return keys;
  };
  const occupied = occupiedIn(period);
  const occupiedByBasic = new Map(building.subItems.filter((item) => item.kind === 'basic').map((item) => [item.id, occupiedIn(periodOf(item.id))]));
  const roundingKeys = Object.keys(roundings).filter((key) => occupied.has(key)).sort();
  return tenants.map((tenant) => {
    const rows = tenant.rows.map((row, index) => {
      const roundingKey = roundingKeys.find((key) => { const [unitId, tenantId] = key.split(':'); return tenantId === tenant.id && rowIndexForUnit(tenant, unitId) === index; });
      const amountRoundingMode = roundingKey ? roundings[roundingKey] : 'floor';
      const fixedCharges = { ...row.fixedCharges };
      const billable = { ...row.billable };
      for (const category of categoryIds) {
        const basicItem = building.subItems.find((item) => item.categoryId === category && item.kind === 'basic');
        if (!basicItem) continue;
        const basicBillable = row.billable[basicItem.id] !== false;
        let found = false; let total = 0;
        for (const [key, charges] of Object.entries(basics)) {
          const [unitId, tenantId] = key.split(':');
          const charge = charges[category];
          if (!charge || tenantId !== tenant.id || !occupiedByBasic.get(basicItem.id)?.has(key) || rowIndexForUnit(tenant, unitId) !== index) continue;
          found = true;
          total += charge.taxMode === 'inclusive' ? Math.floor(Number((charge.amount / (1 + building.taxRate)).toFixed(6))) : charge.amount;
        }
        fixedCharges[basicItem.id] = found ? total : 0;
        billable[basicItem.id] = basicBillable && found;
      }
      return { ...row, fixedCharges, billable, amountRoundingMode };
    });
    return { ...tenant, rows };
  });
}

export const emptyContractRow = (subItems: SubItem[]): ContractRow => ({
  id: newId(), invoiceNo: 1,
  categoryBillable: { electric: true, water: true, gas: true },
  billable: Object.fromEntries(subItems.map((row) => [row.id, row.kind !== 'basic'])),
  fixedCharges: {},
  sumMode: { electric: 'aggregate', water: 'aggregate', gas: 'aggregate' },
  amountRoundingMode: 'floor', note: '', splitLabel: '', splitItems: ['rent', 'common', 'storage', 'variable'], invoiceNote: '', unitIds: [],
});
// 元表との突き合わせはサンプルデータのときだけ使う項目なので、実データでは0にしています。
const tenantConfig = (id: string, name: string, rows: ContractRow[], invoiceSplitByUnit: boolean): TenantConfig =>
  ({ id, name, splitEnabled: rows.length > 1, rows, invoiceSplitByUnit, expected: 0 });

// 対象月の計算です。メーターを区間ごとに入居テナントへ振り分け、基本料を日割りして金額を出します。
// 中間検針の区切りで、テナント一覧に居ないテナント（期間中に退去・入居したテナント）が出てきた場合は、
// 空の契約行で一覧に加えます（tenants として返すので、画面はそれを一覧に取り込みます）。
export type MonthInput = Pick<MeterReadingSnapshot, 'building' | 'tenants' | 'meters' | 'meterDate' | 'previousMeterDate' | 'occupancy'>
  & Partial<Pick<MeterReadingSnapshot, 'savedContracts' | 'invoiceSplitTenantIds'>>;
// 請求期間パターンを検針データの期間（YYYY-MM-DD）にします。決められないときは null です。
export function patternPeriod(pattern: BillingPeriodPattern | undefined, year: number, month: number, meterDate: string, previousMeterDate: string): Period | null {
  if (!pattern) return null;
  const meterDates = { current: meterDate || undefined, previous: previousMeterDate || undefined };
  const iso = (date: Date | null) => date ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}` : '';
  const start = iso(periodEdge(year, month, pattern.start_month_offset, pattern.start_day_type, meterDates, pattern.start_meter_day_offset ?? 0));
  const end = iso(periodEdge(year, month, pattern.end_month_offset, pattern.end_day_type, meterDates, pattern.end_meter_day_offset ?? 0));
  return start && end && start <= end ? { start, end } : null;
}

export function computeMonth(input: MonthInput, year: number, month: number) {
  const period: Period = readingPeriod(year, month, input.meterDate, input.previousMeterDate);
  const billingFirst = monthFirst(year, month);
  const modeOf = (subItemId: string): InputMode => input.building.subItems.find((row) => row.id === subItemId)?.inputMode ?? 'usage';
  let tenants = input.tenants;
  let allocated = allocateMeters(input.meters, modeOf, tenants, input.occupancy, period, billingFirst);
  const known = new Set(tenants.map((row) => row.id));
  const missing = new Map<string, string>();
  for (const allocation of allocated.allocations) for (const segment of allocation.segments) if (segment.tenantId && !known.has(segment.tenantId)) missing.set(segment.tenantId, segment.tenantName);
  if (missing.size) {
    tenants = [...tenants, ...[...missing].map(([id, name]) => tenantConfig(id, name, input.savedContracts?.[id] ?? [emptyContractRow(input.building.subItems)], input.invoiceSplitTenantIds?.includes(id) ?? false))];
    allocated = allocateMeters(input.meters, modeOf, tenants, input.occupancy, period, billingFirst);
  }
  const metered = meteredUnitIds(input.meters);
  const ratios = basicRatios(tenants, input.occupancy, period, metered);
  // 基本料の日割りは、基本料の既定の請求期間で数えます。期間を決められない（パターン未設定・検針日が無い）ときは検針期間です。
  const basicPeriods = new Map(input.building.subItems.filter((item) => item.kind === 'basic').map((item) => [item.id, patternPeriod(input.building.periodPatterns?.[item.periodPatternId], year, month, input.meterDate, input.previousMeterDate) ?? period]));
  for (const [subItemId, basicPeriod] of basicPeriods) {
    for (const [rowId, ratio] of basicRatios(tenants, input.occupancy, basicPeriod, metered)) ratios.set(basicRatioKey(rowId, subItemId), ratio);
  }
  const contractTenants = applyContractBasics(tenants, input.building, input.occupancy, period, (subItemId) => basicPeriods.get(subItemId) ?? period);
  const calculated = calculateAll(contractTenants, input.building, allocated.shares, ratios);
  return { ...calculated, tenants, contractTenants, period, basicPeriods, shares: allocated.shares, allocations: allocated.allocations, ratios };
}

const removedIds = (base: string[], next: string[]) => { const keep = new Set(next); return base.filter((id) => !keep.has(id)); };

// メーター番号は小分類の中で一意です（uq_asset_meter_code）。空欄や重複のまま保存すると
// DBの一意制約エラーになり、途中まで書き込まれた状態で止まるため、書き込む前に確かめます。
export function meterCodeProblems(meters: Array<Pick<AssetMeter, 'subItemId' | 'code'>>, subItems: SubItem[]): string[] {
  const nameOf = (id: string) => subItems.find((row) => row.id === id)?.name ?? '小分類';
  const problems: string[] = [];
  const blank = new Map<string, number>();
  const seen = new Map<string, Map<string, number>>();
  for (const meter of meters) {
    const code = meter.code.trim();
    if (!code) { blank.set(meter.subItemId, (blank.get(meter.subItemId) ?? 0) + 1); continue; }
    const codes = seen.get(meter.subItemId) ?? new Map<string, number>();
    codes.set(code, (codes.get(code) ?? 0) + 1);
    seen.set(meter.subItemId, codes);
  }
  for (const [subItemId, count] of blank) problems.push(`${nameOf(subItemId)}：メーター番号が未入力のメーターが${count}件あります`);
  for (const [subItemId, codes] of seen) {
    for (const [code, count] of codes) if (count > 1) problems.push(`${nameOf(subItemId)}：メーター番号「${code}」が${count}件重複しています`);
  }
  return problems;
}

// 中間検針は、同じメーターで同じ日付を2回入れると一意制約エラーになるため、書き込む前に確かめます。
export function breakProblems(meters: AssetMeter[]): string[] {
  return meters.flatMap((meter) => {
    const dates = meter.breaks.map((row) => row.date).filter(Boolean);
    return new Set(dates).size !== dates.length ? [`メーター「${meter.code}」：中間検針の日付が重複しています`] : [];
  });
}

export async function saveMeterReading(
  client: SupabaseClient, assetId: string, year: number, month: number,
  next: MeterReadingSnapshot, base: MeterReadingSnapshot,
  options: { settingsOnly?: boolean } = {},
) {
  const problems = meterCodeProblems(next.meters, next.building.subItems);
  if (problems.length) throw new Error(`メーター番号を確認してください。${problems.join('／')}`);
  const duplicated = breakProblems(next.meters);
  if (duplicated.length) throw new Error(duplicated.join('／'));
  const billingMonth = monthStart(year, month);
  const check = (result: { error: { message: string } | null }, label: string) => { if (result.error) throw new Error(`${label}を保存できませんでした: ${result.error.message}`); };
  const modeOf = (subItemId: string): InputMode => next.building.subItems.find((row) => row.id === subItemId)?.inputMode ?? 'usage';

  // 1. 分類の設定
  check(await client.from('asset_meter_category_setting').upsert(next.building.categories.map((row) => ({
    asset_id: assetId, category: row.id, usage_unit: row.unit, is_billable: row.billable, is_basic_billable: row.fixedBillable,
  })), { onConflict: 'asset_id,category' }), '分類の設定');

  // 2. 小分類（消えたものを先に消してから、順番つきで入れ直します）
  const goneSubItems = removedIds(base.building.subItems.map((row) => row.id), next.building.subItems.map((row) => row.id));
  if (goneSubItems.length) check(await client.from('asset_meter_sub_item').delete().in('asset_meter_sub_item_id', goneSubItems), '小分類');
  const sortOrders = new Map<CategoryId, number>();
  const baseSubItems = new Map(base.building.subItems.map((row) => [row.id, row]));
  const subItemsToSave = next.building.subItems.filter((row) => {
    const previous = baseSubItems.get(row.id);
    const basicJustEnabled = row.kind === 'basic' &&
      next.building.categories.find((category) => category.id === row.categoryId)?.fixedBillable &&
      !base.building.categories.find((category) => category.id === row.categoryId)?.fixedBillable;
    return !previous || JSON.stringify(previous) !== JSON.stringify(row) || basicJustEnabled;
  });
  const subItemRows = next.building.subItems.map((row) => {
    const order = sortOrders.get(row.categoryId) ?? 0;
    sortOrders.set(row.categoryId, order + 1);
    return {
      asset_meter_sub_item_id: row.id, asset_id: assetId, category: row.categoryId, sub_item_name: row.name, sub_item_kind: row.kind,
      asset_billing_line_item_id: row.lineItemId || null,
      // 基本料は固定額で請求するため、単価は持ちません。
      price_mode: row.kind === 'basic' ? 'fixed' : row.priceMode,
      default_unit_price: row.kind === 'basic' ? null : row.defaultUnitPrice,
      tax_mode: row.taxMode, tax_rounding_mode: row.taxRoundingMode,
      usage_rounding_digits: row.usageRoundingDigits, usage_rounding_mode: row.usageRoundingMode, usage_display_digits: row.usageDisplayDigits,
      billing_period_pattern_id: row.periodPatternId || null, sort_order: order,
      variable_price_method: row.variablePriceMethod,
      unit_price_rounding_digits: row.unitPriceRoundingDigits, unit_price_rounding_mode: row.unitPriceRoundingMode,
      show_unit_price_on_invoice: row.showUnitPriceOnInvoice,
      is_monthly_fixed: row.kind === 'custom' && row.isMonthlyFixed,
      input_mode: row.kind === 'basic' ? 'usage' : row.inputMode,
    };
  }).filter((row) => subItemsToSave.some((item) => item.id === row.asset_meter_sub_item_id));
  if (subItemRows.length) check(await client.from('asset_meter_sub_item').upsert(subItemRows), '小分類');
  const persistedSubItemIds = new Set(base.persistedSubItemIds ?? base.building.subItems.map((row) => row.id));
  for (const row of subItemRows) persistedSubItemIds.add(row.asset_meter_sub_item_id);
  for (const id of goneSubItems) persistedSubItemIds.delete(id);
  next.persistedSubItemIds = [...persistedSubItemIds];

  // 3. 増額分（単価は月ごとなので、単価だけ月次テーブルへ入れます）
  check(await client.from('asset_meter_surcharge').upsert(next.building.surcharges.map((row) => ({
    asset_meter_surcharge_id: row.id, asset_id: assetId, category: row.categoryId, surcharge_name: row.name, calculation_scope: row.calculationScope ?? 'tenant',
    asset_billing_line_item_id: row.lineItemId || null, is_billable: row.billable,
    billing_period_pattern_id: row.periodPatternId || null,
  })), { onConflict: 'asset_meter_surcharge_id' }), '増額分');

  // 4. 契約行
  // 金額の丸めは契約区画の設定から決まるため、契約区画の設定を当てた値を残します。
  const contractRounding = new Map(computeMonth(next, year, month).contractTenants.flatMap((tenant) => tenant.rows.map((row) => [row.id, row.amountRoundingMode] as const)));
  const baseContracts = base.tenants.flatMap((tenant) => tenant.rows.map((row) => row.id));
  const nextContracts = next.tenants.flatMap((tenant) => tenant.rows.map((row) => row.id));
  const goneContracts = removedIds(baseContracts, nextContracts);
  if (goneContracts.length) check(await client.from('meter_reading_contract').delete().in('meter_reading_contract_id', goneContracts), '契約行');
  check(await client.from('meter_reading_contract').upsert(next.tenants.flatMap((tenant) => tenant.rows.map((row, index) => ({
    meter_reading_contract_id: row.id, asset_id: assetId, tenant_id: tenant.id, row_no: index + 1,
    invoice_number: tenant.invoiceSplitByUnit ? row.invoiceNo : 1,
    electric_billable: row.categoryBillable.electric, water_billable: row.categoryBillable.water, gas_billable: row.categoryBillable.gas,
    surcharge_billable: Object.fromEntries(next.building.surcharges.map((item) => [item.id, row.billable[item.id] !== false])),
    electric_sum_mode: row.sumMode.electric, water_sum_mode: row.sumMode.water, gas_sum_mode: row.sumMode.gas,
    amount_rounding_mode: contractRounding.get(row.id) ?? 'floor', note: row.note || null,
    // 分割していない行は識別名を持ちません。
    split_label: tenant.rows.length > 1 ? row.splitLabel.trim() || null : null,
    split_items: tenant.rows.length > 1 ? row.splitItems ?? ['rent', 'common', 'storage', 'variable'] : ['rent', 'common', 'storage', 'variable'],
    invoice_note: tenant.rows.length > 1 ? row.invoiceNote?.trim() || null : null,
  })))), '契約行');

  // 分割行の区画です。分割していないテナントは1行目だけなので持ちません。
  // 途中で失敗しても消えたままにならないよう、先に書き込み、外れたものだけを後で消します。
  const contractUnits = next.tenants.filter((tenant) => tenant.rows.length > 1)
    .flatMap((tenant) => tenant.rows.flatMap((row) => [...new Set(row.unitIds)].map((unitId) => ({ meter_reading_contract_id: row.id, unit_id: unitId }))));
  if (contractUnits.length) check(await client.from('meter_reading_contract_unit').upsert(contractUnits, { onConflict: 'meter_reading_contract_id,unit_id', ignoreDuplicates: true }), '分割行の区画');
  const keptUnits = new Set(contractUnits.map((row) => `${row.meter_reading_contract_id}|${row.unit_id}`));
  const goneSet = new Set(goneContracts);
  for (const row of base.tenants.flatMap((tenant) => tenant.rows).filter((item) => !goneSet.has(item.id))) {
    for (const unitId of row.unitIds.filter((id) => !keptUnits.has(`${row.id}|${id}`))) {
      check(await client.from('meter_reading_contract_unit').delete().eq('meter_reading_contract_id', row.id).eq('unit_id', unitId), '分割行の区画');
    }
  }

  // 請求区画は物理区画の構成が同じ・重複していても、請求区画ID単位で独立して保存します。
  const contractBillingUnits = next.tenants.filter((tenant) => tenant.rows.length > 1)
    .flatMap((tenant) => tenant.rows.flatMap((row) => [...new Set(row.billingUnitIds ?? [])].map((billingUnitId) => ({ meter_reading_contract_id: row.id, lease_contract_billing_unit_id: billingUnitId }))));
  if (contractBillingUnits.length) check(await client.from('meter_reading_contract_billing_unit').upsert(contractBillingUnits, { onConflict: 'meter_reading_contract_id,lease_contract_billing_unit_id', ignoreDuplicates: true }), '分割行の請求区画');
  const keptBillingUnits = new Set(contractBillingUnits.map((row) => `${row.meter_reading_contract_id}|${row.lease_contract_billing_unit_id}`));
  for (const row of base.tenants.flatMap((tenant) => tenant.rows).filter((item) => !goneSet.has(item.id))) {
    for (const billingUnitId of (row.billingUnitIds ?? []).filter((id) => !keptBillingUnits.has(`${row.id}|${id}`))) {
      check(await client.from('meter_reading_contract_billing_unit').delete().eq('meter_reading_contract_id', row.id).eq('lease_contract_billing_unit_id', billingUnitId), '分割行の請求区画');
    }
  }

  // 5. 契約行ごとの小分類設定
  const subItemIds = new Set(next.building.subItems.map((row) => row.id));
  // 基本料の金額は契約区画から算出されるため、編集用の tenants には入っていないことがあります。
  // 算出後の金額も保存し、旧データの false とユーザーが明示的に外した false を再読込時に区別します。
  const effectiveRows = new Map(computeMonth(next, year, month).contractTenants
    .flatMap((tenant) => tenant.rows.map((row) => [row.id, row] as const)));
  check(await client.from('meter_reading_contract_item').upsert(next.tenants.flatMap((tenant) => tenant.rows.flatMap((row) =>
    next.building.subItems.filter((subItem) => persistedSubItemIds.has(subItem.id)).map((subItem) => ({
      meter_reading_contract_id: row.id, asset_meter_sub_item_id: subItem.id,
      is_billable: row.billable[subItem.id] ?? false,
      unit_price: null,
      fixed_amount: subItem.kind === 'basic' ? effectiveRows.get(row.id)?.fixedCharges[subItem.id] ?? row.fixedCharges[subItem.id] ?? null : null,
    })),
  ))), '契約行の小分類設定');

  // 請求設定画面では月次データを表示用に読み込んでいますが、保存対象ではありません。
  // ここから先のメーター・割当・検針日・読取値・月次単価には一切触れません。
  if (options.settingsOnly) return;

  // 6. メーター（小分類ごと削除はカスケードで消えるため、残っているものだけ整理します）
  const goneMeters = removedIds(base.meters.filter((row) => subItemIds.has(row.subItemId)).map((row) => row.id), next.meters.map((row) => row.id));
  if (goneMeters.length) check(await client.from('asset_meter').delete().in('asset_meter_id', goneMeters), 'メーター');
  if (next.meters.length) check(await client.from('asset_meter').upsert(next.meters.map((row, index) => ({
    asset_meter_id: row.id, asset_id: assetId, asset_meter_sub_item_id: row.subItemId, meter_code: row.code.trim(), meter_label: row.label || null,
    unit_price_override: null, is_active: true,
    // 画面に並んでいる順番をそのまま残します。
    sort_order: index,
  }))), 'メーター');

  // メーターの設置区画（履歴）です。消えた紐づけを先に消してから入れ直します（適用開始日の一意制約のため）。
  const liveMeters = new Set(next.meters.map((row) => row.id));
  const goneAssignments = removedIds(
    base.meters.filter((row) => liveMeters.has(row.id)).flatMap((row) => row.assignments.map((item) => item.id)),
    next.meters.flatMap((row) => row.assignments.map((item) => item.id)),
  );
  if (goneAssignments.length) check(await client.from('asset_meter_unit_assignment').delete().in('asset_meter_unit_assignment_id', goneAssignments), 'メーターの区画');
  const assignments = next.meters.flatMap((row) => row.assignments.map((item) => ({
    asset_meter_unit_assignment_id: item.id,
    asset_meter_id: row.id,
    unit_id: item.unitId.startsWith('billing:') ? null : item.unitId,
    lease_contract_billing_unit_id: item.unitId.startsWith('billing:') ? item.unitId.slice('billing:'.length) : null,
    effective_from: item.from,
    effective_to: item.to,
  })));
  if (assignments.length) check(await client.from('asset_meter_unit_assignment').upsert(assignments), 'メーターの区画');

  // 7. 月次のヘッダーは、検針値と増額分の単価より先に作ります（参照先になるため）。
  check(await client.from('meter_reading_month').upsert({
    asset_id: assetId, billing_month: billingMonth, meter_date: next.meterDate || null, status: next.status,
  }, { onConflict: 'asset_id,billing_month' }), '検針日');

  // 毎月定額はKANAMETERが契約区画ごとに保存します。旧請求グループ単位の
  // 値をここで書き戻すと、区画別の金額を壊すため読み取り表示に限定します。

  // 仕入の請求金額を入れた増額分は、増額分タブで算出した単価を保存します。
  const effectiveSurcharges = computeMonth(next, year, month).building.surcharges;
  check(await client.from('meter_reading_month_surcharge').upsert(effectiveSurcharges.map((row) => ({
    asset_id: assetId, billing_month: billingMonth, asset_meter_surcharge_id: row.id, unit_price: row.unitPrice,
    purchase_period_start: row.purchase.periodStart || null, purchase_period_end: row.purchase.periodEnd || null,
    purchase_amount_inclusive: row.purchase.amountInclusive, purchase_usage: row.purchase.usage,
  })), { onConflict: 'asset_id,billing_month,asset_meter_surcharge_id' }), '増額分の単価');

  // 変動単価の月次入力です。決め方を切り替えても、もう一方の入力は消さずに残します。
  const variableSubItems = next.building.subItems.filter((row) => persistedSubItemIds.has(row.id) && row.kind === 'custom' && row.priceMode === 'variable');
  if (variableSubItems.length) check(await client.from('meter_reading_month_sub_item').upsert(variableSubItems.map((row) => ({
    asset_id: assetId, billing_month: billingMonth, asset_meter_sub_item_id: row.id,
    unit_price: row.monthly.unitPrice,
    billed_inclusive: row.monthly.billedInclusive, billed_tax: row.monthly.billedTax, billed_exclusive: row.monthly.billedExclusive,
    billed_usage: row.monthly.billedUsage,
  })), { onConflict: 'asset_id,billing_month,asset_meter_sub_item_id' }), '単価計算');

  // 検針値です。指針入力の小分類は、指針から求めた使用量（全体）も usage_amount に残します。
  if (next.meters.length) check(await client.from('meter_reading_entry').upsert(next.meters.map((row) => {
    const reading = modeOf(row.subItemId) === 'reading';
    return {
      asset_id: assetId, billing_month: billingMonth, asset_meter_id: row.id, usage_amount: totalUsage(row, modeOf(row.subItemId)),
      previous_reading: reading ? row.previousReading : null, current_reading: reading ? row.currentReading : null,
      previous_reading_manual: reading && row.previousReadingManual,
      exchange_removed_reading: reading ? row.exchange?.removedReading ?? null : null,
      exchange_installed_reading: reading ? row.exchange?.installedReading ?? null : null,
    };
  }), { onConflict: 'asset_id,billing_month,asset_meter_id' }), '検針値');

  // 中間検針です。途中で失敗しても消えたままにならないよう、先に書き込み、消えた区切りだけを後で消します。
  const breaks = next.meters.flatMap((row) => row.breaks.filter((item) => item.date).map((item) => ({
    asset_id: assetId, billing_month: billingMonth, asset_meter_id: row.id, break_date: item.date,
    reading: modeOf(row.subItemId) === 'reading' ? item.reading : null,
    usage_amount: modeOf(row.subItemId) === 'usage' ? item.usage : null,
  })));
  if (breaks.length) check(await client.from('meter_reading_break').upsert(breaks, { onConflict: 'asset_id,billing_month,asset_meter_id,break_date' }), '中間検針');
  const keptBreaks = new Set(breaks.map((row) => `${row.asset_meter_id}|${row.break_date}`));
  for (const row of base.meters.filter((item) => liveMeters.has(item.id))) {
    for (const item of row.breaks.filter((value) => value.date && !keptBreaks.has(`${row.id}|${value.date}`))) {
      check(await client.from('meter_reading_break').delete().eq('asset_id', assetId).eq('billing_month', billingMonth).eq('asset_meter_id', row.id).eq('break_date', item.date), '中間検針');
    }
  }
}

// 月次確定です。確定した金額は、そのときの使用量・単価・丸めごと残します。
// 単価や丸めの設定を後から変えても、確定済みの月の金額は動きません。
export type ConfirmedAmount = {
  meterReadingContractId: string | null;
  settlementUnitId: string | null;
  tenantId: string; tenantName: string; rowNo: number; invoiceNo: number; category: CategoryId;
  sourceKind: 'subItem' | 'surcharge'; sourceId: string; sourceName: string; lineItemId: string | null; lineItemName: string | null;
  usage: number; usageUnit: string; unitPrice: number | null; amount: number;
  showUnitPriceOnInvoice: boolean; showUsageOnInvoice: boolean;
  serviceMonth: string | null; lineSequence: number;
  periodStart: string | null; periodEnd: string | null;
  invoiceTagId: string | null; invoiceTagName: string | null;
};

export function confirmedInvoicePeriod(row: Pick<ConfirmedAmount, 'serviceMonth' | 'periodStart' | 'periodEnd'>, displayUnit: string | undefined): { start: string | null; end: string | null } {
  if (displayUnit === 'monthly_lines' && row.serviceMonth) {
    const year = Number(row.serviceMonth.slice(0, 4));
    const month = Number(row.serviceMonth.slice(5, 7));
    return { start: `${year}-${String(month).padStart(2, '0')}-01`, end: new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10) };
  }
  return { start: row.periodStart, end: row.periodEnd };
}

export async function loadConfirmedAmounts(client: SupabaseClient, assetId: string, year: number, month: number): Promise<ConfirmedAmount[]> {
  const columns = 'meter_reading_contract_id, settlement_lease_contract_unit_id, tenant_id, tenant_name, row_no, invoice_number, category, source_kind, source_id, source_name, asset_billing_line_item_id, line_item_name, usage_amount, usage_unit, unit_price, show_unit_price_on_invoice, show_usage_on_invoice, amount, service_month, line_sequence, invoice_tag_id, invoice_tag_name';
  const query = (select: string) => client.from('meter_reading_confirmed_amount').select(select)
    .eq('asset_id', assetId).eq('billing_month', monthStart(year, month))
    .order('tenant_name').order('row_no').order('line_sequence').order('service_month');
  let { data, error } = await query(`${columns}, period_start, period_end`);
  if (error && /(?:period_start|period_end).*(?:does not exist|schema cache|not find)|(?:does not exist|schema cache|not find).*(?:period_start|period_end)/i.test(error.message)) {
    ({ data, error } = await query(columns));
  }
  if (error) throw new Error(`確定した金額を読み込めませんでした: ${error.message}`);
  return ((data ?? []) as Record<string, any>[]).map((row) => ({
    meterReadingContractId: row.meter_reading_contract_id,
    settlementUnitId: row.settlement_lease_contract_unit_id,
    tenantId: row.tenant_id, tenantName: row.tenant_name, rowNo: row.row_no, invoiceNo: row.invoice_number, category: row.category,
    sourceKind: row.source_kind, sourceId: row.source_id, sourceName: row.source_name, lineItemId: row.asset_billing_line_item_id, lineItemName: row.line_item_name,
    usage: Number(row.usage_amount), usageUnit: row.usage_unit ?? '', unitPrice: numberOrNull(row.unit_price), amount: Number(row.amount),
    showUnitPriceOnInvoice: row.show_unit_price_on_invoice !== false,
    showUsageOnInvoice: row.show_usage_on_invoice !== false,
    serviceMonth: row.service_month ?? null,
    periodStart: row.period_start ?? null, periodEnd: row.period_end ?? null,
    lineSequence: Number(row.line_sequence ?? 1),
    invoiceTagId: row.invoice_tag_id ?? null,
    invoiceTagName: row.invoice_tag_name ?? null,
  }));
}

// 請求書作成で使う検針明細です。確定済みの月だけ確定時の金額を連携します。
// 検針日は請求期間の計算に使います。
export async function loadMeterInvoiceData(client: SupabaseClient, assetId: string, year: number, month: number) {
  const billingMonth = monthStart(year, month);
  const previous = previousMonthOf(year, month);
  const previousMonth = monthStart(previous.year, previous.month);
  const twoMonthsBack = previousMonthOf(previous.year, previous.month);
  const comparisonMonth = monthStart(twoMonthsBack.year, twoMonthsBack.month);
  const frequencyResult = await client.from('asset_utility_price_setting').select('category,billing_frequency').eq('asset_id', assetId);
  if (frequencyResult.error) throw new Error(`請求頻度を読み込めませんでした: ${frequencyResult.error.message}`);
  const comparisonByCategory = Object.fromEntries(categoryIds.map((category) => [category, ['odd', 'even'].includes(frequencyResult.data?.find((row) => row.category === category)?.billing_frequency ?? '') ? comparisonMonth : previousMonth])) as Record<CategoryId, string>;
  const monthResult = await client.from('meter_reading_month')
    .select('billing_month, meter_date, meter_date_electric, meter_date_water, meter_date_gas, status')
    .eq('asset_id', assetId)
    .in('billing_month', [billingMonth, previousMonth, comparisonMonth]);
  if (monthResult.error) throw new Error(`検針月を読み込めませんでした: ${monthResult.error.message}`);
  const monthRows = (monthResult.data ?? []) as Array<{ billing_month: string; meter_date: string | null; meter_date_electric: string | null; meter_date_water: string | null; meter_date_gas: string | null; status: 'draft' | 'confirmed' }>;
  const currentMonth = monthRows.find((row) => row.billing_month === billingMonth);
  const previousMonthRow = monthRows.find((row) => row.billing_month === previousMonth);
  // 請求月の検針がまだ始まっていない場合は、直前に確定した検針を請求へ使う。
  if (!currentMonth && previousMonthRow?.status === 'confirmed') {
    return loadMeterInvoiceData(client, assetId, previous.year, previous.month);
  }
  const meterDates = Object.fromEntries(categoryIds.map((category) => [category, {
    current: currentMonth?.[`meter_date_${category}`] ?? currentMonth?.meter_date ?? '',
    previous: monthRows.find((row) => row.billing_month === comparisonByCategory[category])?.[`meter_date_${category}`] ?? monthRows.find((row) => row.billing_month === comparisonByCategory[category])?.meter_date ?? '',
  }])) as Record<CategoryId, { current: string; previous: string }>;
  // 入力中の検針値は請求書へ渡さない。確定明細だけが連携対象。
  if (currentMonth?.status !== 'confirmed') {
    return { lines: [] as MeterInvoiceLine[], meterDates, status: 'draft' as const };
  }

  // KANAMETERで確定済みの月は、旧検針画面用のスナップショットを組み立てず、
  // KANAME連携用に保存された確定明細を直接使用します。
  if (currentMonth?.status === 'confirmed') {
    const [confirmed, subItemResult, surchargeResult, contractTermResult, billingTermResult, contractUnitResult, billingUnitResult, contractBillingResult, categoryResult] = await Promise.all([
      loadConfirmedAmounts(client, assetId, year, month),
      client.from('asset_meter_sub_item')
        .select('asset_meter_sub_item_id, category, sub_item_kind, sort_order, billing_period_pattern_id, asset_meter_date_setting_id, invoice_display_unit, show_unit_price_on_invoice, show_usage_on_invoice, is_monthly_fixed')
        .eq('asset_id', assetId),
      client.from('asset_meter_surcharge')
        .select('asset_meter_surcharge_id, category, billing_period_pattern_id, asset_meter_date_setting_id')
        .eq('asset_id', assetId),
      client.from('lease_contract_unit_meter_term').select('lease_contract_unit_id, asset_meter_sub_item_id, show_unit_price_on_invoice, show_usage_on_invoice'),
      client.from('lease_contract_billing_unit_meter_term').select('lease_contract_billing_unit_id, asset_meter_sub_item_id, show_unit_price_on_invoice, show_usage_on_invoice'),
      client.from('lease_contract_unit').select('lease_contract_unit_id, contract:lease_contract(tenant_id), unit:unit_master!inner(property_id)').eq('unit.property_id', assetId),
      client.from('lease_contract_billing_unit').select('lease_contract_billing_unit_id, contract:lease_contract(tenant_id), members:lease_contract_billing_unit_member(contractUnit:lease_contract_unit(unit:unit_master(property_id)))'),
      client.from('meter_reading_contract')
        .select('meter_reading_contract_id, electric_billable, water_billable, gas_billable, surcharge_billable, items:meter_reading_contract_item(asset_meter_sub_item_id, is_billable)')
        .eq('asset_id', assetId),
      client.from('asset_meter_category_setting').select('category, separate_invoice_lines').eq('asset_id', assetId),
    ]);
    if (categoryResult.error) throw new Error(`分類設定を読み込めませんでした: ${categoryResult.error.message}`);
    const separateByCategory = new Map((categoryResult.data ?? []).map((row) => [row.category, row.separate_invoice_lines]));
    if (subItemResult.error) throw new Error(`検針項目を読み込めませんでした: ${subItemResult.error.message}`);
    if (surchargeResult.error) throw new Error(`増額分設定を読み込めませんでした: ${surchargeResult.error.message}`);
    const customDatesResult = await client.from('meter_reading_month_date').select('billing_month,asset_meter_date_setting_id,meter_date').eq('asset_id', assetId).in('billing_month', [billingMonth, previousMonth, comparisonMonth]);
    if (customDatesResult.error) throw new Error(`検針日の設定を読み込めませんでした: ${customDatesResult.error.message}`);
    const customDates = new Map((customDatesResult.data ?? []).map((row) => [`${row.asset_meter_date_setting_id}:${row.billing_month}`, row.meter_date ?? '']));
    if (contractBillingResult.error) throw new Error(`テナントごとの請求有無を読み込めませんでした: ${contractBillingResult.error.message}`);
    for (const result of [contractTermResult, billingTermResult, contractUnitResult, billingUnitResult]) if (result.error) throw new Error(`契約ごとの請求書表示設定を読み込めませんでした: ${result.error.message}`);
    const contractTerms = new Map<string, { show_unit_price_on_invoice: boolean; show_usage_on_invoice: boolean }>();
    for (const unit of contractUnitResult.data ?? []) {
      const contract = Array.isArray(unit.contract) ? unit.contract[0] : unit.contract;
      for (const term of (contractTermResult.data ?? []).filter((row) => row.lease_contract_unit_id === unit.lease_contract_unit_id))
        if (contract?.tenant_id) contractTerms.set(`${contract.tenant_id}:${term.asset_meter_sub_item_id}`, term);
    }
    for (const unit of billingUnitResult.data ?? []) {
      const contract = Array.isArray(unit.contract) ? unit.contract[0] : unit.contract;
      if (!(unit.members ?? []).some((member) => {
        const contractUnit = Array.isArray(member.contractUnit) ? member.contractUnit[0] : member.contractUnit;
        const physicalUnit = Array.isArray(contractUnit?.unit) ? contractUnit.unit[0] : contractUnit?.unit;
        return physicalUnit?.property_id === assetId;
      })) continue;
      for (const term of (billingTermResult.data ?? []).filter((row) => row.lease_contract_billing_unit_id === unit.lease_contract_billing_unit_id))
        if (contract?.tenant_id) contractTerms.set(`${contract.tenant_id}:${term.asset_meter_sub_item_id}`, term);
    }
    const subItems = new Map((subItemResult.data ?? []).map((row) => [row.asset_meter_sub_item_id, row]));
    const surcharges = new Map((surchargeResult.data ?? []).map((row) => [row.asset_meter_surcharge_id, row]));
    const currentBillable = new Map<string, boolean>();
    const categoryBillable = new Map<string, Record<CategoryId, boolean>>();
    for (const contract of contractBillingResult.data ?? []) {
      categoryBillable.set(contract.meter_reading_contract_id, { electric: contract.electric_billable, water: contract.water_billable, gas: contract.gas_billable });
      for (const item of contract.items ?? []) currentBillable.set(`${contract.meter_reading_contract_id}:${item.asset_meter_sub_item_id}`, item.is_billable);
      for (const [id, billable] of Object.entries(contract.surcharge_billable ?? {})) currentBillable.set(`${contract.meter_reading_contract_id}:${id}`, billable !== false);
    }
    const sourceOrder = new Map<string, number>();
    for (const category of categoryIds) {
      for (const row of (subItemResult.data ?? [])
        .filter((item) => item.category === category)
        .sort((left, right) => Number(left.sort_order) - Number(right.sort_order))) {
        sourceOrder.set(row.asset_meter_sub_item_id, sourceOrder.size);
      }
      for (const row of (surchargeResult.data ?? []).filter((item) => item.category === category)) {
        sourceOrder.set(row.asset_meter_surcharge_id, sourceOrder.size);
      }
    }
    const tenantOrder = new Map<string, number>();
    for (const row of confirmed) if (!tenantOrder.has(row.tenantId)) tenantOrder.set(row.tenantId, tenantOrder.size);
    const orderedConfirmed = confirmed.filter((row) => !row.meterReadingContractId || (
      categoryBillable.get(row.meterReadingContractId)?.[row.category] !== false
      && currentBillable.get(`${row.meterReadingContractId}:${row.sourceId}`) !== false
    )).sort((left, right) =>
      (tenantOrder.get(left.tenantId) ?? 9999) - (tenantOrder.get(right.tenantId) ?? 9999)
      || left.rowNo - right.rowNo
      || (sourceOrder.get(left.sourceId) ?? 9999) - (sourceOrder.get(right.sourceId) ?? 9999)
    );
    const lines: MeterInvoiceLine[] = orderedConfirmed.map((row) => {
      const subItem = row.sourceKind === 'subItem' ? subItems.get(row.sourceId) : undefined;
      const term = contractTerms.get(`${row.tenantId}:${row.sourceId}`);
      const surcharge = row.sourceKind === 'surcharge' ? surcharges.get(row.sourceId) : undefined;
      const basic = row.sourceKind === 'subItem' && row.unitPrice === null && !row.usage;
      const showUsageOnInvoice = row.showUsageOnInvoice && (term?.show_usage_on_invoice ?? subItem?.show_usage_on_invoice) !== false;
      const showUnitPriceOnInvoice = row.showUnitPriceOnInvoice && (term?.show_unit_price_on_invoice ?? subItem?.show_unit_price_on_invoice) !== false;
      const confirmedPeriod = confirmedInvoicePeriod(row, subItem?.invoice_display_unit);
      return {
        meterReadingContractId: row.meterReadingContractId,
        settlementUnitId: row.settlementUnitId,
        tenantId: row.tenantId, tenantName: row.tenantName, invoiceNo: row.invoiceNo, category: row.category, lineItemId: row.lineItemId, sourceId: row.sourceId, separateInvoiceLine: separateByCategory.get(row.category) ?? false, invoiceTagId: row.invoiceTagId, invoiceTagName: row.invoiceTagName, sourceName: row.sourceName,
        usage: basic || row.sourceKind === 'surcharge' || !showUsageOnInvoice ? null : row.usage,
        unit: basic || row.sourceKind === 'surcharge' || !showUsageOnInvoice ? '' : row.usageUnit,
        unitPrice: row.sourceKind === 'surcharge' || !showUnitPriceOnInvoice ? null : row.unitPrice,
        amount: row.amount,
        periodPatternId: subItem?.billing_period_pattern_id ?? surcharge?.billing_period_pattern_id ?? '',
        periodStart: confirmedPeriod.start, periodEnd: confirmedPeriod.end,
        periodMeterDates: (subItem?.asset_meter_date_setting_id ?? surcharge?.asset_meter_date_setting_id)
          ? { current: customDates.get(`${subItem?.asset_meter_date_setting_id ?? surcharge?.asset_meter_date_setting_id}:${billingMonth}`) ?? '', previous: customDates.get(`${subItem?.asset_meter_date_setting_id ?? surcharge?.asset_meter_date_setting_id}:${comparisonByCategory[row.category]}`) ?? '' }
          : undefined,
        isMeterCalculated: row.sourceKind === 'subItem' && subItem?.sub_item_kind === 'custom' && !subItem.is_monthly_fixed,
      };
    });
    return { lines, meterDates, status: currentMonth.status };
  }

  const snapshot = await loadMeterReading(client, assetId, year, month);
  if (snapshot.status !== 'confirmed') {
    return { lines: [] as MeterInvoiceLine[], meterDates, status: snapshot.status };
  }
  const confirmed = await loadConfirmedAmounts(client, assetId, year, month);
  // 確定した金額は、画面と同じテナント・契約行の順に並べます。
  // テナントの中は、分類（電気→水道→ガス）・小分類の順（増額分は分類の最後）、同じ小分類は契約行の順です。
  const tenantOrder = new Map(snapshot.tenants.map((tenant, index) => [tenant.id, index]));
  const sourceOrder = meterSourceOrder(snapshot.building);
  const lines: MeterInvoiceLine[] = [...confirmed]
    .sort((left, right) => (tenantOrder.get(left.tenantId) ?? 9999) - (tenantOrder.get(right.tenantId) ?? 9999)
      || left.rowNo - right.rowNo
      || (sourceOrder.get(left.sourceId) ?? 9999) - (sourceOrder.get(right.sourceId) ?? 9999))
    .map((row) => {
      const subItem = row.sourceKind === 'subItem' ? snapshot.building.subItems.find((item) => item.id === row.sourceId) : undefined;
      const surcharge = row.sourceKind === 'surcharge' ? snapshot.building.surcharges.find((item) => item.id === row.sourceId) : undefined;
      const basic = subItem?.kind === 'basic' || (row.sourceKind === 'subItem' && row.unitPrice === null && !row.usage);
      return {
        meterReadingContractId: row.meterReadingContractId,
        settlementUnitId: row.settlementUnitId,
        tenantId: row.tenantId, tenantName: row.tenantName, invoiceNo: row.invoiceNo, category: row.category, lineItemId: row.lineItemId, sourceId: row.sourceId, separateInvoiceLine: snapshot.building.categories.find((category) => category.id === row.category)?.separateInvoiceLines ?? false, sourceName: row.sourceName,
        usage: basic || row.sourceKind === 'surcharge' || !row.showUsageOnInvoice ? null : row.usage,
        unit: basic || row.sourceKind === 'surcharge' || !row.showUsageOnInvoice ? '' : row.usageUnit,
        // 請求書の表示可否は、確定時に保存した契約情報の設定に従います。
        // 増額分の単価は請求書に載せません。
        unitPrice: row.sourceKind === 'surcharge' || !row.showUnitPriceOnInvoice ? null : row.unitPrice, amount: row.amount,
        periodPatternId: subItem?.periodPatternId ?? surcharge?.periodPatternId ?? '',
        isMeterCalculated: row.sourceKind === 'subItem' && subItem?.kind === 'custom' && !subItem.isMonthlyFixed,
      };
    });
  return { lines, meterDates, status: snapshot.status };
}

export async function confirmMeterReading(
  client: SupabaseClient, assetId: string, year: number, month: number,
  snapshot: MeterReadingSnapshot, results: TenantResult[], lineItemNames: Map<string, string>,
) {
  const billingMonth = monthStart(year, month);
  const unitOf = (id: CategoryId) => snapshot.building.categories.find((row) => row.id === id)?.unit ?? '';
  const rows = results.flatMap((result) => result.rows.flatMap((row) => {
    const shared = {
      asset_id: assetId, billing_month: billingMonth, meter_reading_contract_id: row.row.id,
      tenant_id: result.tenant.id, tenant_name: result.tenant.name, row_no: row.index + 1,
      invoice_number: result.tenant.invoiceSplitByUnit ? row.row.invoiceNo : 1,
      amount_rounding_mode: row.row.amountRoundingMode,
    };
    const subItemRows = row.categories.flatMap((category) => category.subItems
      .map((item) => ({
        ...shared, category: category.category.id, source_kind: 'subItem', source_id: item.subItem.id, source_name: item.subItem.name,
        asset_billing_line_item_id: item.subItem.lineItemId || null,
        line_item_name: item.subItem.lineItemId ? lineItemNames.get(item.subItem.lineItemId) ?? null : null,
        usage_amount: item.usage, usage_unit: unitOf(category.category.id),
        // 単価が違うメーターが混ざっている行は、単価を1つに決められないため残しません。
        unit_price: item.groups.length === 1 && item.subItem.kind !== 'basic' ? item.groups[0].unitPrice : null,
        amount: item.amount,
        usage_rounding_digits: item.subItem.usageRoundingDigits, usage_rounding_mode: item.subItem.usageRoundingMode,
        tax_mode: item.subItem.taxMode, tax_rate: snapshot.building.taxRate,
      })));
    const surchargeRows = row.surcharges.map((item) => ({
      ...shared, category: item.surcharge.categoryId, source_kind: 'surcharge', source_id: item.surcharge.id, source_name: item.surcharge.name,
      asset_billing_line_item_id: item.surcharge.lineItemId || null,
      line_item_name: item.surcharge.lineItemId ? lineItemNames.get(item.surcharge.lineItemId) ?? null : null,
      usage_amount: item.usage, usage_unit: unitOf(item.surcharge.categoryId), unit_price: item.surcharge.unitPrice, amount: item.amount,
      usage_rounding_digits: null, usage_rounding_mode: null, tax_mode: null, tax_rate: snapshot.building.taxRate,
    }));
    return [...subItemRows, ...surchargeRows];
  }));

  // 確定し直したときに古い金額が残らないよう、入れ直します。
  const removed = await client.from('meter_reading_confirmed_amount').delete().eq('asset_id', assetId).eq('billing_month', billingMonth);
  if (removed.error) throw new Error(`確定した金額を入れ直せませんでした: ${removed.error.message}`);
  if (rows.length) {
    const inserted = await client.from('meter_reading_confirmed_amount').insert(rows);
    if (inserted.error) throw new Error(`確定した金額を保存できませんでした: ${inserted.error.message}`);
  }
  // 検針日を保存していない月は月次データが無く、確定を記録できません。
  const updated = await client.from('meter_reading_month')
    .update({ status: 'confirmed', confirmed_at: new Date().toISOString() })
    .eq('asset_id', assetId).eq('billing_month', billingMonth).select('asset_id');
  if (updated.error) throw new Error(`確定できませんでした: ${updated.error.message}`);
  if (!updated.data?.length) throw new Error('この月の検針データがまだ保存されていません。先に保存してください。');
}

export async function releaseMeterReading(client: SupabaseClient, assetId: string, year: number, month: number) {
  const billingMonth = monthStart(year, month);
  const removed = await client.from('meter_reading_confirmed_amount').delete().eq('asset_id', assetId).eq('billing_month', billingMonth);
  if (removed.error) throw new Error(`確定を解除できませんでした: ${removed.error.message}`);
  const updated = await client.from('meter_reading_month').update({ status: 'draft', confirmed_at: null })
    .eq('asset_id', assetId).eq('billing_month', billingMonth);
  if (updated.error) throw new Error(`確定を解除できませんでした: ${updated.error.message}`);
}
