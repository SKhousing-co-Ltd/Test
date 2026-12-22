import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from './lib/supabase';
import { ManagedSpecialBillingSettings } from './ManagedSpecialBillingSettings';
import { emptyValues, loadSavedInvoiceSheet, recalcInvoices, saveInvoiceSheet, type InvoiceSheet, type InvoiceRow, type SpotInvoice } from './utils/invoiceSheet';
import { defaultInvoiceSubject } from './utils/invoiceSubject';
import { floorOrder } from './utils/tenantOrder';
import './AdminOperationalRecordsPage.css';

type Kind = 'garage' | 'card';
type Row = Record<string, string | number | null> & { id: string };
type Price = { building_name: string; issue_unit_price: number | null; cancellation_unit_price: number | null; sk_issue_unit_price: number | null; sk_cancellation_unit_price: number | null };
type GarageAsset = { asset_id: string; asset_code: string | number | null; asset_name: string; short_name: string | null };
type GarageTenant = { tenant_id: string; tenant_name: string; floors?: string };
type GarageContract = { lease_contract_id: string; unit_id: string; tenant_id: string; parking_type_name: string; space_number: string; tenant_name: string; vehicle_model: string; registration_number: string; fee: number };
type GarageItem = { id: string; contractKey: string; vehicle_model: string; registration_number: string; parking_number?: string };
type GarageDraft = { issued_on: string; issued_on_text: string; asset_id: string; tenant_id: string; contact_name: string; phone_number: string; notes: string; items: GarageItem[] };
const emptyGarageItem = (): GarageItem => ({ id: crypto.randomUUID(), contractKey: '', vehicle_model: '', registration_number: '' });
const localToday = () => {
  const today = new Date();
  return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
};
const emptyGarageDraft = (): GarageDraft => {
  const issuedOn = localToday();
  return {
    issued_on: issuedOn,
    issued_on_text: `${Number(issuedOn.slice(0, 4))}/${Number(issuedOn.slice(5, 7))}/${Number(issuedOn.slice(8, 10))}`,
    asset_id: '', tenant_id: '', contact_name: '', phone_number: '', notes: '', items: [emptyGarageItem()],
  };
};
const contractKey = (contract: GarageContract) => `${contract.lease_contract_id}:${contract.unit_id}`;
const vehicleInformation = (item: Pick<GarageItem, 'vehicle_model' | 'registration_number'>) => [item.vehicle_model.trim(), item.registration_number.trim()].filter(Boolean).join(' / ');
const splitVehicleInformation = (value: string) => {
  const [vehicle_model = '', registration_number = ''] = value.split(/\s*\/\s*/, 2);
  return { vehicle_model, registration_number };
};
const garageAssetLabel = (asset: GarageAsset) => `${asset.asset_code ? `${asset.asset_code} ` : ''}${asset.asset_name}`;
const parseIssuedDate = (value: string) => {
  const input = value.trim();
  let year: number; let month: number; let day: number;
  if (/^\d{4}$/.test(input)) {
    year = new Date().getFullYear(); month = Number(input.slice(0, 2)); day = Number(input.slice(2));
  } else if (/^\d{6}$/.test(input)) {
    year = 2000 + Number(input.slice(0, 2)); month = Number(input.slice(2, 4)); day = Number(input.slice(4));
  } else if (/^\d{8}$/.test(input)) {
    year = Number(input.slice(0, 4)); month = Number(input.slice(4, 6)); day = Number(input.slice(6));
  } else {
    const parts = input.split(/[/-]/);
    if (parts.length === 2 && parts.every((part) => /^\d{1,2}$/.test(part))) {
      year = new Date().getFullYear(); month = Number(parts[0]); day = Number(parts[1]);
    } else if (parts.length === 3 && /^\d{2}$|^\d{4}$/.test(parts[0]) && parts.slice(1).every((part) => /^\d{1,2}$/.test(part))) {
      year = Number(parts[0]) + (parts[0].length === 2 ? 2000 : 0); month = Number(parts[1]); day = Number(parts[2]);
    } else return '';
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` : '';
};
const dateText = (date: string) => date ? `${Number(date.slice(0, 4))}/${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}` : '';
const blankSheet = (): InvoiceSheet => ({ rows: [], duePatternByInvoice: {}, dueDateByPattern: {}, periodPatternByRow: {}, periodRangeByPattern: {}, invoiceNote: '', showInvoiceNote: false });
const displayMoney = (value: string | number | null) => Number(String(value ?? 0).replace(/,/g, '')).toLocaleString('ja-JP');
const garageGroups = (records: Row[]) => {
  const groups = new Map<string, Row[]>();
  for (const record of records) {
    const key = String(record.batch_id || record.id);
    groups.set(key, [...(groups.get(key) ?? []), record]);
  }
  return [...groups.values()];
};
const parkingLabel = (record: Row, legacyTypes: Record<string, string>) => {
  const value = String(record.parking_number ?? '');
  if (value.includes('：')) return value.replace('：', '');
  return `${legacyTypes[`${record.building_name}:${value}`] ?? ''}${value}`;
};
const garageFields = [
  ['issued_on', '発行日', 'date'], ['building_name', 'ビル名', 'text'], ['tenant_name', 'テナント名', 'text'],
  ['contact_name', '先方担当者', 'text'], ['parking_number', '枠番号', 'text'], ['vehicle_information', '車両情報', 'text'],
  ['phone_number', '電話番号', 'tel'], ['billing_amount', '請求金額（税抜）', 'text'], ['notes', '備考', 'text'],
] as const;
const cardFields = [
  ['ordered_on', '発注日', 'date'], ['building_name', 'ビル名', 'text'], ['tenant_name', 'テナント名', 'text'],
  ['order_type', '区分', 'select'], ['quantity', '枚数', 'number'],
  ['vendor_payment', 'カード会社への支払', 'text'], ['notes', '備考', 'text'],
] as const;
const empty = (kind: Kind) => Object.fromEntries((kind === 'garage' ? garageFields : cardFields).map(([key]) => [key, ''])) as Record<string, string>;

export function AdminOperationalRecordsPage({ kind, userId, userName }: { kind: Kind; userId: string; userName: string }) {
  const garage = kind === 'garage';
  const table = garage ? 'garage_certificate_records' : 'security_card_orders';
  const fields = garage ? garageFields : cardFields;
  const [rows, setRows] = useState<Row[]>([]);
  const [prices, setPrices] = useState<Price[]>([]);
  const [priceModalOpen, setPriceModalOpen] = useState(false);
  const [priceDrafts, setPriceDrafts] = useState<Price[]>([]);
  const [cardAssetId, setCardAssetId] = useState('');
  const [cardTenantId, setCardTenantId] = useState('');
  const [cardTenants, setCardTenants] = useState<GarageTenant[]>([]);
  const [issuedCardDates, setIssuedCardDates] = useState<Record<string, string>>({});
  const [legacyParkingTypes, setLegacyParkingTypes] = useState<Record<string, string>>({});
  const [garageAssets, setGarageAssets] = useState<GarageAsset[]>([]);
  const [buildingSearch, setBuildingSearch] = useState('');
  const [buildingOptionsOpen, setBuildingOptionsOpen] = useState(false);
  const [buildingActiveIndex, setBuildingActiveIndex] = useState(0);
  const [garageTenants, setGarageTenants] = useState<GarageTenant[]>([]);
  const [garageTenantsLoading, setGarageTenantsLoading] = useState(false);
  const [garageContracts, setGarageContracts] = useState<GarageContract[]>([]);
  const [garageContractsLoading, setGarageContractsLoading] = useState(false);
  const [garageDraft, setGarageDraft] = useState<GarageDraft | null>(null);
  const [editingGarageRows, setEditingGarageRows] = useState<Row[] | null>(null);
  const [draft, setDraft] = useState<Record<string, string> | null>(null);
  const [cardOrderedOnText, setCardOrderedOnText] = useState('');
  const [editingCardId, setEditingCardId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const load = async () => {
    if (!supabase) return;
    const loadPrices = async () => {
      const current = await supabase!.from('security_card_prices').select('building_name,issue_unit_price,cancellation_unit_price,sk_issue_unit_price,sk_cancellation_unit_price').order('building_name');
      if (!current.error) return current;
      if (current.error.code !== '42703') return current;
      const legacy = await supabase!.from('security_card_prices').select('building_name,issue_unit_price,cancellation_unit_price').order('building_name');
      return { ...legacy, data: (legacy.data ?? []).map((price) => ({ ...price, sk_issue_unit_price: null, sk_cancellation_unit_price: null })) };
    };
    const [records, priceRows] = await Promise.all([
      supabase.from(table).select('*').order(garage ? 'created_at' : 'ordered_on', { ascending: false }).limit(500),
      garage ? Promise.resolve({ data: [] as Price[], error: null }) : loadPrices(),
    ]);
    if (records.error || priceRows.error) setError(records.error?.message ?? priceRows.error?.message ?? '読み込みに失敗しました。');
    else { setRows((garage ? [...(records.data ?? [])].reverse() : (records.data ?? []).map((row) => ({ ...row, order_type: row.order_type === '発行' ? '発行（追加）' : row.order_type === '抹消' ? '発行（抹消）' : row.order_type }))) as Row[]); setPrices((priceRows.data ?? []) as Price[]); setError(''); }
    if (garage && !records.error) {
      const assets = await supabase.from('asset_master').select('asset_id,asset_name,short_name');
      const buildingNames = new Set((records.data ?? []).map((record) => record.building_name));
      const relevantAssets = (assets.data ?? []).filter((asset) => buildingNames.has(asset.asset_name) || buildingNames.has(asset.short_name));
      if (!assets.error && relevantAssets.length) {
        const spaces = await supabase.from('parking_space_master')
          .select('space_number,facility:parking_facility_master!inner(property_id,parking_type:parking_type_master(parking_type_name))')
          .in('facility.property_id', relevantAssets.map((asset) => asset.asset_id));
        if (spaces.error) return;
        const types: Record<string, string> = {};
        for (const space of spaces.data ?? []) {
          const facility = Array.isArray(space.facility) ? space.facility[0] : space.facility;
          const parkingType = Array.isArray(facility?.parking_type) ? facility.parking_type[0] : facility?.parking_type;
          for (const asset of relevantAssets) if (asset.asset_id === facility?.property_id) {
            if (asset.asset_name) types[`${asset.asset_name}:${space.space_number}`] = parkingType?.parking_type_name ?? '';
            if (asset.short_name) types[`${asset.short_name}:${space.space_number}`] = parkingType?.parking_type_name ?? '';
          }
        }
        setLegacyParkingTypes(types);
      }
    }
  };
  useEffect(() => { void load(); }, [kind]);
  useEffect(() => {
    if (!garage) return;
    const refresh = () => { if (!garageDraft && !saving) void load(); };
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [garage, garageDraft, saving]);
  useEffect(() => {
    if (!garage || !supabase || !garageAssets.length || !rows.length || garageDraft || saving) return;
    let cancelled = false;
    void (async () => {
      const contractIds = [...new Set(rows.map((row) => String(row.lease_contract_id ?? '')).filter(Boolean))];
      if (!contractIds.length) return;
      const fees = await supabase!.from('lease_contract').select('lease_contract_id,garage_certificate_fee_amount').in('lease_contract_id', contractIds);
      if (fees.error || cancelled) return;
      const feeByContract = new Map((fees.data ?? []).map((row) => [row.lease_contract_id, Number(row.garage_certificate_fee_amount ?? 0)]));
      const changed = rows.filter((row) => !row.invoice_issued_on && feeByContract.has(String(row.lease_contract_id)) && Number(row.unit_fee_amount ?? 0) !== feeByContract.get(String(row.lease_contract_id)));
      const groups = garageGroups(changed);
      let updated = false;
      for (const group of groups) {
        if (cancelled) return;
        const asset = garageAssets.find((item) => item.short_name === group[0].building_name || item.asset_name === group[0].building_name);
        const date = String(group[0].issued_on ?? '');
        if (!asset || !/^\d{4}-\d{2}/.test(date)) continue;
        const saved = await loadSavedInvoiceSheet(supabase!, asset.asset_id, Number(date.slice(0, 4)), Number(date.slice(5, 7)));
        const spot = saved?.sheet?.spotInvoices?.find((item) => item.id === String(group[0].batch_id || group[0].id));
        if (spot && spot.state !== 'draft') continue;
        if (spot && saved?.sheet) {
          const changedIds = new Set(group.map((row) => row.id));
          const nextSpot = { ...spot, rows: recalcInvoices(spot.rows.map((row) => {
            if (!row.garageCertificateRecordId || !changedIds.has(row.garageCertificateRecordId)) return row;
            const record = group.find((item) => item.id === row.garageCertificateRecordId)!;
            const fee = feeByContract.get(String(record.lease_contract_id))!;
            const values = [...row.values]; values[14] = displayMoney(fee); values[15] = displayMoney(fee);
            return { ...row, values };
          })) };
          await saveInvoiceSheet(supabase!, asset.asset_id, Number(date.slice(0, 4)), Number(date.slice(5, 7)), { ...saved.sheet, spotInvoices: saved.sheet.spotInvoices!.map((item) => item.id === spot.id ? nextSpot : item) });
        }
        for (const record of group) {
          const fee = feeByContract.get(String(record.lease_contract_id))!;
          const result = await supabase!.from('garage_certificate_records').update({ unit_fee_amount: fee, billing_amount: String(fee) }).eq('id', record.id).is('invoice_issued_on', null);
          if (result.error) throw result.error;
          updated = true;
        }
      }
      if (updated && !cancelled) await load();
    })().catch((reason) => { if (!cancelled) setError(`車庫証明料金を更新できませんでした: ${reason instanceof Error ? reason.message : String(reason)}`); });
    return () => { cancelled = true; };
  }, [garage, rows, garageAssets, garageDraft, saving]);
  useEffect(() => {
    if (garage || !supabase || !garageAssets.length || !rows.length) return;
    let active = true;
    const groups = new Map<string, { assetId: string; year: number; month: number }>();
    for (const row of rows) {
      const asset = garageAssets.find((item) => item.short_name === row.building_name || item.asset_name === row.building_name);
      const date = String(row.ordered_on ?? '');
      if (asset && /^\d{4}-\d{2}/.test(date)) groups.set(`${asset.asset_id}:${date.slice(0, 7)}`, { assetId: asset.asset_id, year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)) });
    }
    void Promise.all([...groups.values()].map(async (group) => (await loadSavedInvoiceSheet(supabase!, group.assetId, group.year, group.month))?.sheet)).then((sheets) => {
      if (!active) return;
      const dates: Record<string, string> = {};
      for (const sheet of sheets) for (const spot of sheet?.spotInvoices ?? []) if (spot.state === 'issued' && spot.issuedAt) dates[spot.id] = spot.issuedAt.slice(0, 10);
      setIssuedCardDates(dates);
    });
    return () => { active = false; };
  }, [garage, rows, garageAssets]);
  useEffect(() => {
    if (!supabase) return;
    const query = supabase.from('asset_master').select('asset_id,asset_code,asset_name,short_name').order('asset_code');
    void query.eq(garage ? 'is_parking_ledger_visible' : 'is_tenant_billing_enabled', true).then(({ data, error: loadError }) => {
      if (loadError) setError(`ビルを読み込めませんでした: ${loadError.message}`);
      else setGarageAssets((data ?? []) as GarageAsset[]);
    });
  }, [garage]);
  useEffect(() => {
    if (garage || !cardAssetId || !supabase) { setCardTenants([]); return; }
    let active = true;
    void Promise.all([
      supabase.from('billing_code').select('tenant_id,tenant:tenant_master(tenant_name)').eq('property_id', cardAssetId).eq('is_active', true),
      supabase.from('lease_contract_unit').select('unit:unit_master!inner(property_id,floor_label),contract:lease_contract(tenant_id)').eq('unit.property_id', cardAssetId),
    ]).then(([{ data, error: loadError }, { data: contractUnits, error: floorError }]) => {
      if (!active) return;
      if (loadError || floorError) { setError(`テナントを読み込めませんでした: ${(loadError ?? floorError)?.message}`); return; }
      const floors = new Map<string, Set<string>>();
      for (const link of contractUnits ?? []) {
        const contract = Array.isArray(link.contract) ? link.contract[0] : link.contract;
        const unit = Array.isArray(link.unit) ? link.unit[0] : link.unit;
        if (!contract?.tenant_id || !unit?.floor_label) continue;
        if (!floors.has(contract.tenant_id)) floors.set(contract.tenant_id, new Set());
        floors.get(contract.tenant_id)!.add(unit.floor_label);
      }
      const tenants = new Map<string, GarageTenant>();
      for (const code of data ?? []) {
        const tenant = Array.isArray(code.tenant) ? code.tenant[0] : code.tenant;
        if (tenant?.tenant_name) tenants.set(code.tenant_id, { tenant_id: code.tenant_id, tenant_name: tenant.tenant_name, floors: [...(floors.get(code.tenant_id) ?? [])].sort((a, b) => floorOrder(a) - floorOrder(b) || a.localeCompare(b, 'ja')).join('・') });
      }
      setCardTenants([...tenants.values()].sort((left, right) => floorOrder(left.floors?.split('・')[0] ?? '') - floorOrder(right.floors?.split('・')[0] ?? '') || left.tenant_name.localeCompare(right.tenant_name, 'ja')));
      if (editingCardId && draft?.tenant_name) setCardTenantId([...tenants.values()].find((tenant) => tenant.tenant_name === draft.tenant_name)?.tenant_id ?? '');
    });
    return () => { active = false; };
  }, [garage, cardAssetId]);
  useEffect(() => {
    if (!garageDraft?.asset_id || !supabase) {
      setGarageTenants([]); setGarageTenantsLoading(false);
      setGarageContracts([]); setGarageContractsLoading(false);
      return;
    }
    let cancelled = false;
    const selectedAssetId = garageDraft.asset_id;
    const today = localToday();
    setGarageTenants([]);
    setGarageTenantsLoading(true);
    setGarageContracts([]);
    setGarageContractsLoading(true);
    void (async () => {
      const dates = new Set([today, garageDraft.issued_on].filter(Boolean));
      for (let offset = 0; ; offset += 1000) {
        const starts = await supabase.from('lease_contract_unit')
          .select('lease_contract_unit_id,lease_start_date,contract:lease_contract(contract_start_date),unit:unit_master!inner(property_id,unit_type)')
          .eq('unit.property_id', selectedAssetId).eq('unit.unit_type', 'parking')
          .order('lease_contract_unit_id').range(offset, offset + 999);
        if (starts.error) throw starts.error;
        for (const row of starts.data ?? []) {
          const contract = Array.isArray(row.contract) ? row.contract[0] : row.contract;
          const startDate = [row.lease_start_date, contract?.contract_start_date].filter((date): date is string => Boolean(date)).sort().pop();
          if (startDate && startDate > today) dates.add(startDate);
        }
        if ((starts.data ?? []).length < 1000) break;
      }
      const snapshots = await Promise.all([...dates].sort().map((date) => supabase!.rpc('parking_list_at_date', { p_property_id: selectedAssetId, p_as_of_date: date })));
      const snapshotError = snapshots.find((result) => result.error)?.error;
      if (snapshotError) throw snapshotError;
      const occupiedByContract = new Map<string, { space_status: string; lease_contract_id: string | null; unit_id: string; parking_type_name: string | null; space_number: string; tenant_name: string | null; vehicle_model: string | null; registration_number: string | null; chassis_number: string | null }>();
      for (const snapshot of snapshots) for (const row of (snapshot.data ?? []) as Array<{ space_status: string; lease_contract_id: string | null; unit_id: string; parking_type_name: string | null; space_number: string; tenant_name: string | null; vehicle_model: string | null; registration_number: string | null; chassis_number: string | null }>) {
        if (row.space_status === 'occupied' && row.lease_contract_id) occupiedByContract.set(`${row.lease_contract_id}:${row.unit_id}`, row);
      }
      const occupied = [...occupiedByContract.values()];
      const ids = [...new Set(occupied.map((row) => row.lease_contract_id!))];
      const fees = ids.length ? await supabase.from('lease_contract').select('lease_contract_id,tenant_id,garage_certificate_fee_amount').in('lease_contract_id', ids) : { data: [], error: null };
      if (fees.error) throw fees.error;
      const contractById = new Map((fees.data ?? []).map((row) => [row.lease_contract_id, row]));
      if (!cancelled) {
        const nextContracts = occupied.filter((row) => contractById.has(row.lease_contract_id!)).map((row) => ({ lease_contract_id: row.lease_contract_id!, unit_id: row.unit_id, tenant_id: contractById.get(row.lease_contract_id!)!.tenant_id, parking_type_name: row.parking_type_name || '種別未設定', space_number: row.space_number, tenant_name: row.tenant_name || 'テナント名未設定', vehicle_model: row.vehicle_model ?? '', registration_number: row.registration_number ?? '', fee: Number(contractById.get(row.lease_contract_id!)!.garage_certificate_fee_amount) }));
        const tenants = new Map<string, GarageTenant>();
        for (const contract of nextContracts) tenants.set(contract.tenant_id, { tenant_id: contract.tenant_id, tenant_name: contract.tenant_name });
        const validKeys = new Set(nextContracts.map(contractKey));
        setGarageTenants([...tenants.values()].sort((a, b) => a.tenant_name.localeCompare(b.tenant_name, 'ja')));
        setGarageContracts(nextContracts);
        setGarageDraft((current) => current && current.asset_id === selectedAssetId
          ? { ...current, tenant_id: current.tenant_id && !tenants.has(current.tenant_id) ? '' : current.tenant_id || nextContracts.find((contract) => editingGarageRows?.[0]?.tenant_name === contract.tenant_name)?.tenant_id || '', items: current.items.map((item) => {
            if (validKeys.has(item.contractKey) || !item.contractKey) return item;
            const originalContractId = item.contractKey.slice(0, -1);
            const match = nextContracts.find((contract) => contract.lease_contract_id === originalContractId && item.parking_number === `${contract.parking_type_name}：${contract.space_number}`)
              ?? nextContracts.find((contract) => contract.lease_contract_id === originalContractId)
              ?? nextContracts.find((contract) => contract.tenant_name === editingGarageRows?.[0]?.tenant_name && item.parking_number === `${contract.parking_type_name}：${contract.space_number}`);
            return match ? { ...item, contractKey: contractKey(match) } : { ...item, contractKey: '' };
          }) }
          : current);
      }
    })().catch((reason) => { if (!cancelled) setError(`駐車場契約を読み込めませんでした: ${reason instanceof Error ? reason.message : String(reason)}`); }).finally(() => { if (!cancelled) { setGarageTenantsLoading(false); setGarageContractsLoading(false); } });
    return () => { cancelled = true; };
  }, [garageDraft?.asset_id, garageDraft?.issued_on]);
  const selectedPrice = prices.find((price) => price.building_name === draft?.building_name);
  const originalCard = editingCardId ? rows.find((row) => row.id === editingCardId) : null;
  const cardBillingChanged = !originalCard || !draft || ['ordered_on', 'building_name', 'tenant_name', 'order_type', 'quantity'].some((key) => String(originalCard[key] ?? '') !== draft[key]);
  const cardNoteChanged = Boolean(originalCard && draft && String(originalCard.notes ?? '') !== draft.notes);
  const configuredUnitPrice = draft?.order_type === '発行（新規）' ? 0 : draft?.order_type === '発行（追加）' || draft?.order_type === '発行' ? selectedPrice?.issue_unit_price : selectedPrice?.cancellation_unit_price;
  const unitPrice = !cardBillingChanged && originalCard ? originalCard.unit_price_at_order == null ? null : Number(originalCard.unit_price_at_order) : configuredUnitPrice;
  const total = !cardBillingChanged && originalCard ? originalCard.tenant_billing_amount == null ? null : Number(originalCard.tenant_billing_amount) : draft?.order_type === '発行（新規）' ? 0 : unitPrice == null || !draft?.quantity ? null : Number(draft.quantity) * unitPrice;
  const garageTotal = garageDraft?.items.reduce((sum, item) => {
    const contract = garageContracts.find((candidate) => contractKey(candidate) === item.contractKey);
    const recordedFee = editingGarageRows?.find((row) => row.id === item.id)?.unit_fee_amount;
    return sum + (editingGarageRows?.[0]?.invoice_issued_on ? Number(recordedFee ?? 0) : contract?.fee ?? Number(recordedFee ?? 0));
  }, 0) ?? 0;
  const selectedTenantContracts = garageContracts.filter((contract) => contract.tenant_id === garageDraft?.tenant_id);
  const filteredGarageAssets = garageAssets.filter((asset) => {
    const selectedAsset = garageAssets.find((candidate) => candidate.asset_id === (garage ? garageDraft?.asset_id : cardAssetId));
    const query = selectedAsset && buildingSearch === garageAssetLabel(selectedAsset) ? '' : buildingSearch.trim().toLocaleLowerCase();
    return !query || [asset.asset_code, asset.asset_name, asset.short_name, garageAssetLabel(asset)].some((value) => String(value ?? '').toLocaleLowerCase().includes(query));
  });
  const chooseGarageAsset = (asset: GarageAsset) => {
    setGarageDraft((current) => current && ({ ...current, asset_id: asset.asset_id, tenant_id: '', items: [emptyGarageItem()] }));
    setBuildingSearch(garageAssetLabel(asset));
    setBuildingOptionsOpen(false);
  };
  const chooseCardAsset = (asset: GarageAsset) => {
    const name = prices.find((price) => price.building_name === asset.short_name || price.building_name === asset.asset_name)?.building_name ?? asset.short_name ?? asset.asset_name;
    setCardAssetId(asset.asset_id);
    setCardTenantId('');
    setDraft((current) => current && ({ ...current, building_name: name, tenant_name: '' }));
    setBuildingSearch(garageAssetLabel(asset));
    setBuildingOptionsOpen(false);
  };
  const openCardEdit = (row: Row) => {
    const asset = garageAssets.find((item) => item.short_name === row.building_name || item.asset_name === row.building_name);
    setEditingCardId(row.id);
    setCardAssetId(asset?.asset_id ?? '');
    setCardTenantId('');
    setBuildingSearch(asset ? garageAssetLabel(asset) : String(row.building_name ?? ''));
    setCardOrderedOnText(dateText(String(row.ordered_on ?? '')));
    setBuildingOptionsOpen(false);
    setDraft(Object.fromEntries(cardFields.map(([key]) => [key, String(row[key] ?? '')])));
    setError('');
  };
  const closeCardDraft = () => { setDraft(null); setEditingCardId(null); setCardAssetId(''); setCardTenantId(''); };
  const openPriceModal = () => {
    const byName = new Map(prices.map((price) => [price.building_name, price]));
    for (const asset of garageAssets) {
      if (byName.has(asset.short_name ?? '') || byName.has(asset.asset_name)) continue;
      const name = asset.short_name || asset.asset_name;
      byName.set(name, { building_name: name, issue_unit_price: null, cancellation_unit_price: null, sk_issue_unit_price: null, sk_cancellation_unit_price: null });
    }
    setPriceDrafts([...byName.values()].sort((left, right) => left.building_name.localeCompare(right.building_name, 'ja')));
    setPriceModalOpen(true);
  };
  const savePrices = async () => {
    if (!supabase) return;
    setSaving(true); setError('');
    const changed = priceDrafts.filter((price) => {
      const saved = prices.find((item) => item.building_name === price.building_name);
      return saved ? JSON.stringify(price) !== JSON.stringify(saved) : [price.issue_unit_price, price.cancellation_unit_price, price.sk_issue_unit_price, price.sk_cancellation_unit_price].some((value) => value !== null);
    });
    if (changed.length) {
      const { error: saveError } = await supabase.from('security_card_prices').upsert(changed, { onConflict: 'building_name' });
      if (saveError) { setError(saveError.message); setSaving(false); return; }
    }
    setSaving(false); setPriceModalOpen(false); await load();
  };
  const changeGarageDate = (value: string) => setGarageDraft((current) => {
    if (!current) return current;
    const issuedOn = parseIssuedDate(value);
    return { ...current, issued_on: issuedOn, issued_on_text: value, items: editingGarageRows || issuedOn === current.issued_on ? current.items : [emptyGarageItem()] };
  });
  const updateGarageItem = (id: string, patch: Partial<GarageItem>) => setGarageDraft((current) => current && ({ ...current, items: current.items.map((item) => item.id === id ? { ...item, ...patch } : item) }));
  const openGarageEditor = (group: Row[]) => {
    const first = group[0];
    const asset = garageAssets.find((item) => item.asset_name === first.building_name || item.short_name === first.building_name);
    if (!asset) { setError('この発行記録のビルを特定できません。ビル設定を確認してください。'); return; }
    const issuedOn = String(first.issued_on ?? '');
    setEditingGarageRows(group);
    setBuildingSearch(garageAssetLabel(asset));
    setBuildingOptionsOpen(false);
    setGarageDraft({ issued_on: issuedOn, issued_on_text: dateText(issuedOn), asset_id: asset.asset_id,
      tenant_id: '', contact_name: String(first.contact_name ?? ''), phone_number: String(first.phone_number ?? ''), notes: String(first.notes ?? ''),
      items: group.map((row) => ({ id: row.id, contractKey: `${row.lease_contract_id ?? ''}:`, parking_number: String(row.parking_number ?? ''), ...splitVehicleInformation(String(row.vehicle_information ?? '')) })) });
    setError('');
  };
  const saveGarage = async (event: FormEvent) => {
    event.preventDefault();
    if (!supabase || !garageDraft) return;
    const asset = garageAssets.find((item) => item.asset_id === garageDraft.asset_id);
    const selected = garageDraft.items.map((item) => ({ item, contract: garageContracts.find((candidate) => contractKey(candidate) === item.contractKey) }));
    if (!asset || !garageDraft.issued_on || (!garageDraft.tenant_id && selected.length > 0)) { setError('有効な発行日を入力し、ビルとテナントを選択してください。'); return; }
    if (selected.some(({ contract }) => contract?.tenant_id !== garageDraft.tenant_id)) { setError('選択したテナントの契約を選んでください。'); return; }
    if ((!selected.length && !editingGarageRows) || selected.some(({ item, contract }) => !contract || (!item.vehicle_model.trim() && !item.registration_number.trim()))) { setError('各枠の契約と車種または車両番号を入力してください。'); return; }
    if (new Set(selected.map(({ item }) => item.contractKey)).size !== selected.length) { setError('同じ駐車場契約は重複して追加できません。'); return; }
    setSaving(true); setError('');
    const batchId = editingGarageRows ? String(editingGarageRows[0].batch_id || editingGarageRows[0].id) : crypto.randomUUID();
    const payload = selected.map(({ item, contract }) => ({
      id: editingGarageRows ? item.id : crypto.randomUUID(), batch_id: batchId, lease_contract_id: contract!.lease_contract_id, issued_on: garageDraft.issued_on,
      building_name: asset.short_name || asset.asset_name, tenant_name: contract!.tenant_name,
      contact_name: garageDraft.contact_name.trim(), phone_number: garageDraft.phone_number.trim(),
      parking_number: `${contract!.parking_type_name}：${contract!.space_number}`, vehicle_information: vehicleInformation(item),
      quantity: 1, unit_fee_amount: editingGarageRows?.[0]?.invoice_issued_on ? Number(editingGarageRows.find((row) => row.id === item.id)?.unit_fee_amount ?? contract!.fee) : contract!.fee,
      billing_amount: String(editingGarageRows?.[0]?.invoice_issued_on ? Number(editingGarageRows.find((row) => row.id === item.id)?.unit_fee_amount ?? contract!.fee) : contract!.fee), notes: garageDraft.notes.trim(),
      invoice_issued_on: editingGarageRows?.find((row) => row.id === item.id)?.invoice_issued_on ?? null, created_by: editingGarageRows?.find((row) => row.id === item.id)?.created_by ?? userId, person_in_charge: editingGarageRows?.find((row) => row.id === item.id)?.person_in_charge ?? userName,
    }));
    try {
      const contractUnitsForVehicles = selected.length ? await supabase.from('lease_contract_unit').select('lease_contract_unit_id,lease_contract_id,unit_id')
        .in('lease_contract_id', [...new Set(selected.map(({ contract }) => contract!.lease_contract_id))])
        .in('unit_id', [...new Set(selected.map(({ contract }) => contract!.unit_id))]) : { data: [], error: null };
      if (contractUnitsForVehicles.error) throw new Error(`車両情報の契約を確認できませんでした: ${contractUnitsForVehicles.error.message}`);
      for (const { item, contract } of selected) {
        const unit = (contractUnitsForVehicles.data ?? []).find((row) => row.lease_contract_id === contract!.lease_contract_id && row.unit_id === contract!.unit_id);
        if (!unit) throw new Error('選択した駐車場契約の区画を確認できませんでした。');
        const existing = await supabase.from('parking_vehicle_history').select('parking_vehicle_history_id,vehicle_model,registration_number').eq('lease_contract_unit_id', unit.lease_contract_unit_id).is('effective_to', null).limit(1);
        if (existing.error) throw new Error(`契約の車両情報を確認できませんでした: ${existing.error.message}`);
        const currentVehicle = existing.data?.[0];
        if (currentVehicle) {
          if ((currentVehicle.vehicle_model ?? '') !== item.vehicle_model.trim() || (currentVehicle.registration_number ?? '') !== item.registration_number.trim()) {
            const updated = await supabase.from('parking_vehicle_history').update({ vehicle_model: item.vehicle_model.trim() || null, registration_number: item.registration_number.trim() || null }).eq('parking_vehicle_history_id', currentVehicle.parking_vehicle_history_id);
            if (updated.error) throw new Error(`契約の車両情報を更新できませんでした: ${updated.error.message}`);
          }
          continue;
        }
        const inserted = await supabase.from('parking_vehicle_history').insert({ lease_contract_unit_id: unit.lease_contract_unit_id,
          vehicle_model: item.vehicle_model.trim() || null, registration_number: item.registration_number.trim() || null,
          effective_from: garageDraft.issued_on, source_notes: '車庫証明発行管理から登録' });
        if (inserted.error) throw new Error(`車両情報を契約へ登録できませんでした: ${inserted.error.message}`);
      }
      if (editingGarageRows) {
        const saved = await loadSavedInvoiceSheet(supabase, asset.asset_id, Number(garageDraft.issued_on.slice(0, 4)), Number(garageDraft.issued_on.slice(5, 7)));
        const sheet = saved?.sheet;
        const spot = sheet?.spotInvoices?.find((entry) => entry.id === batchId);
        if (spot && spot.state !== 'draft') throw new Error('請求確定後の発行記録は変更・削除できません。');
        const removedIds = editingGarageRows.filter((row) => !payload.some((record) => record.id === row.id)).map((row) => row.id);
        const removedIdSet = new Set(removedIds);
        const nextSheet = sheet && spot ? { ...sheet, spotInvoices: (sheet.spotInvoices ?? []).flatMap((entry) => {
          if (entry.id !== batchId) return [entry];
          const nextRows = recalcInvoices(entry.rows.filter((row) => !row.garageCertificateRecordId || !removedIdSet.has(row.garageCertificateRecordId)).map((row) => {
            const record = payload.find((candidate) => candidate.id === row.garageCertificateRecordId);
            if (!record) return row;
            const values = [...row.values]; values[14] = displayMoney(record.unit_fee_amount); values[15] = displayMoney(record.unit_fee_amount);
            return { ...row, sourceContractId: record.lease_contract_id, values };
          }));
          return nextRows.length ? [{ ...entry, rows: nextRows }] : [];
        }) } : null;
        if (nextSheet) await saveInvoiceSheet(supabase, asset.asset_id, Number(garageDraft.issued_on.slice(0, 4)), Number(garageDraft.issued_on.slice(5, 7)), nextSheet);
        if (removedIds.length) { const deleted = await supabase.from('garage_certificate_records').delete().in('id', removedIds); if (deleted.error) throw deleted.error; }
        for (const record of payload) {
          const { error: updateError } = await supabase.from('garage_certificate_records').update({
            issued_on: record.issued_on, building_name: record.building_name, tenant_name: record.tenant_name,
            contact_name: record.contact_name, phone_number: record.phone_number, parking_number: record.parking_number,
            lease_contract_id: record.lease_contract_id, vehicle_information: record.vehicle_information, unit_fee_amount: record.unit_fee_amount, billing_amount: record.billing_amount, notes: record.notes,
          }).eq('id', record.id);
          if (updateError) throw new Error(`発行記録を更新できませんでした: ${updateError.message}`);
        }
        setGarageDraft(null); setEditingGarageRows(null); await load();
        return;
      }
      if (garageTotal === 0) {
        const { error: saveError } = await supabase.from('garage_certificate_records').insert(payload);
        if (saveError) throw saveError;
        setGarageDraft(null); await load();
        return;
      }
      const [recipientResult, settingResult, otherResult] = await Promise.all([
        supabase.from('billing_code').select('billing_code_id,issue_code,invoice_display_name,recipient_name,invoice_subject,is_primary').eq('property_id', asset.asset_id).eq('tenant_id', garageDraft.tenant_id).eq('is_active', true).order('issue_code'),
        supabase.from('managed_special_billing_setting').select('account_code,subaccount_code').eq('kind', 'garage_certificate').single(),
        supabase.from('billing_code_allocation_group').select('other_billing_code_id').eq('asset_id', asset.asset_id).eq('tenant_id', garageDraft.tenant_id).eq('allocation_mode', 'line_item').maybeSingle(),
      ]);
      if (recipientResult.error) throw new Error(`請求先コードを確認できませんでした: ${recipientResult.error.message}`);
      if (settingResult.error || !settingResult.data) throw new Error(`車庫証明の請求・計上設定を確認できませんでした: ${settingResult.error?.message ?? '設定がありません'}`);
      if (otherResult.error) throw new Error(`「その他」の請求コードを確認できませんでした: ${otherResult.error.message}`);
      const recipients = recipientResult.data ?? [];
      const contractUnits = await supabase.from('lease_contract_unit').select('lease_contract_unit_id,lease_contract_id,unit_id')
        .in('lease_contract_id', [...new Set(selected.map(({ contract }) => contract!.lease_contract_id))])
        .in('unit_id', [...new Set(selected.map(({ contract }) => contract!.unit_id))]);
      if (contractUnits.error) throw new Error(`契約区画の請求コードを確認できませんでした: ${contractUnits.error.message}`);
      const selectedKeys = new Set(selected.map(({ contract }) => `${contract!.lease_contract_id}:${contract!.unit_id}`));
      const selectedUnitIds = (contractUnits.data ?? []).filter((unit) => selectedKeys.has(`${unit.lease_contract_id}:${unit.unit_id}`)).map((unit) => unit.lease_contract_unit_id);
      const allocationResult = selectedUnitIds.length
        ? await supabase.from('billing_code_contract_allocation').select('billing_code_id').in('lease_contract_unit_id', selectedUnitIds)
        : { data: [], error: null };
      if (allocationResult.error) throw new Error(`請求コードの割当を確認できませんでした: ${allocationResult.error.message}`);
      const allocatedCodes = [...new Set((allocationResult.data ?? []).map((allocation) => allocation.billing_code_id))];
      if (allocatedCodes.length > 1) throw new Error('選択した枠の請求コードが異なります。請求先ごとに発行記録を追加してください。');
      if (allocatedCodes.length && !recipients.some((code) => code.billing_code_id === allocatedCodes[0])) throw new Error('契約区画に割り当てられた請求コードが有効ではありません。請求コードの設定を確認してください。');
      const recipient = recipients.find((code) => code.billing_code_id === otherResult.data?.other_billing_code_id)
        ?? recipients.find((code) => code.billing_code_id === allocatedCodes[0]) ?? recipients.find((code) => code.is_primary) ?? recipients[0];
      if (!recipient) throw new Error('このビルとテナントに有効な請求先コードがありません。請求コードの登録・紐づけを確認してください。');
      const setting = settingResult.data;
      const year = Number(garageDraft.issued_on.slice(0, 4));
      const month = Number(garageDraft.issued_on.slice(5, 7));
      const saved = await loadSavedInvoiceSheet(supabase, asset.asset_id, year, month);
      const sheet = saved?.sheet ?? blankSheet();
      const tenantName = selected[0].contract!.tenant_name;
      const invoiceRows: InvoiceRow[] = payload.map((record, index) => {
        const values = emptyValues();
        if (index === 0) {
          values[0] = '1'; values[1] = recipient.issue_code;
          values[2] = recipient.invoice_display_name || recipient.recipient_name || tenantName;
          values[3] = recipient.invoice_subject || defaultInvoiceSubject(asset.asset_name, [{ floorLabel: null, unitType: 'parking' }]);
        }
        values[10] = `${dateText(record.issued_on)}発行分`;
        values[11] = 'その他'; values[12] = '1'; values[13] = '部';
        values[14] = displayMoney(record.unit_fee_amount); values[15] = displayMoney(record.unit_fee_amount);
        values[18] = '課税'; values[20] = '車庫証明発行手数料';
        return { id: `garage:manual:${record.id}`, invoiceKey: batchId, garageCertificateRecordId: record.id, sourceContractId: record.lease_contract_id, values,
          chargeType: '車庫証明発行手数料', tenantId: garageDraft.tenant_id, tenantName,
          floor: '', postingAccountCode: setting.account_code, postingSubaccountCode: setting.subaccount_code };
      });
      const spot: SpotInvoice = { id: batchId, postingMonth: '', createdAt: new Date().toISOString(), state: 'draft', rows: recalcInvoices(invoiceRows) };
      await saveInvoiceSheet(supabase, asset.asset_id, year, month, { ...sheet, spotInvoices: [...(sheet.spotInvoices ?? []), spot] });
      const { error: saveError } = await supabase.from('garage_certificate_records').insert(payload);
      if (saveError) {
        try { await saveInvoiceSheet(supabase, asset.asset_id, year, month, sheet); }
        catch (reason) { throw new Error(`発行記録の保存に失敗し、スポット請求の取り消しもできませんでした: ${saveError.message} / ${reason instanceof Error ? reason.message : String(reason)}`); }
        throw saveError;
      }
      setGarageDraft(null); await load();
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setSaving(false); }
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!supabase || !draft) return;
    const client = supabase;
    if (originalCard?.settlement_method === 'deposit' && cardBillingChanged) { setError('敷金精算済みの請求内容は変更できません。'); return; }
    if (!draft.ordered_on) { setError('発注日を入力してください。'); return; }
    if (cardBillingChanged && (!cardAssetId || !cardTenantId || !cardTenants.some((tenant) => tenant.tenant_id === cardTenantId))) { setError('ビルとテナントを選択してください。'); return; }
    if (cardBillingChanged && draft.order_type !== '発行（新規）' && (total == null || unitPrice == null)) { setError('料金一覧でテナント請求の単価を設定してください。'); return; }
    setSaving(true); setError('');
    try {
      const tenant = cardTenants.find((item) => item.tenant_id === cardTenantId);
      const billable = draft.order_type !== '発行（新規）';
      const orderDate = draft.ordered_on || localToday();
      const year = Number(orderDate.slice(0, 4));
      const month = Number(orderDate.slice(5, 7));
      const orderId = editingCardId ?? crypto.randomUUID();
      const sourceAsset = originalCard && garageAssets.find((asset) => asset.short_name === originalCard.building_name || asset.asset_name === originalCard.building_name);
      const sourceDate = String(originalCard?.ordered_on ?? '');
      const sourceYear = Number(sourceDate.slice(0, 4));
      const sourceMonth = Number(sourceDate.slice(5, 7));
      const sourceSheet = sourceAsset && sourceYear && sourceMonth ? (await loadSavedInvoiceSheet(supabase, sourceAsset.asset_id, sourceYear, sourceMonth))?.sheet : null;
      const sourceSpot = sourceSheet?.spotInvoices?.find((spot) => spot.id === orderId);
      if (sourceSpot && sourceSpot.state !== 'draft' && cardBillingChanged) throw new Error('請求済みの発注は請求内容を変更できません。請求書作成で再発行の編集を開始してください。');
      if (sourceSpot && sourceSpot.rows.length > 1 && cardBillingChanged) throw new Error('請求明細を追加済みの発注は、請求書作成画面で明細を確認してから変更してください。');
      const changes = new Map<string, { assetId: string; year: number; month: number; before: InvoiceSheet; after: InvoiceSheet }>();
      const stageSheet = async (assetId: string, sheetYear: number, sheetMonth: number) => {
        const key = `${assetId}:${sheetYear}-${sheetMonth}`;
        let change = changes.get(key);
        if (!change) {
          const before = (await loadSavedInvoiceSheet(client, assetId, sheetYear, sheetMonth))?.sheet ?? blankSheet();
          change = { assetId, year: sheetYear, month: sheetMonth, before, after: { ...before, spotInvoices: [...(before.spotInvoices ?? [])] } };
          changes.set(key, change);
        }
        return change;
      };
      if (sourceSpot?.state === 'draft' && sourceAsset && sourceYear && sourceMonth && cardBillingChanged) {
        const sourceChange = await stageSheet(sourceAsset.asset_id, sourceYear, sourceMonth);
        sourceChange.after.spotInvoices = (sourceChange.after.spotInvoices ?? []).filter((spot) => spot.id !== orderId);
      }
      if (sourceSpot?.state === 'draft' && sourceAsset && sourceYear && sourceMonth && cardNoteChanged && !cardBillingChanged) {
        const sourceChange = await stageSheet(sourceAsset.asset_id, sourceYear, sourceMonth);
        sourceChange.after.spotInvoices = (sourceChange.after.spotInvoices ?? []).map((spot) => spot.id === orderId ? { ...spot, rows: recalcInvoices(spot.rows.map((row, index) => index === 0 ? { ...row, values: row.values.map((value, column) => column === 20 ? draft.notes : value) } : row)) } : spot);
      }
      if (billable && (!editingCardId || cardBillingChanged)) {
        if (!tenant) throw new Error('テナントを選択してください。');
        const [codeResult, settingResult] = await Promise.all([
          supabase.from('billing_code').select('issue_code,invoice_display_name,recipient_name,is_primary').eq('property_id', cardAssetId).eq('tenant_id', tenant.tenant_id).eq('is_active', true).order('issue_code'),
          supabase.from('managed_special_billing_setting').select('account_code,subaccount_code').eq('kind', 'security_card').single(),
        ]);
        if (codeResult.error || settingResult.error) throw codeResult.error ?? settingResult.error;
        const recipient = (codeResult.data ?? []).find((code) => code.is_primary) ?? codeResult.data?.[0];
        if (!recipient) throw new Error('テナントの請求先コードが見つかりません。');
        const values = sourceSpot?.rows[0] ? [...sourceSpot.rows[0].values] : emptyValues();
        values[0] = '1'; values[1] = recipient.issue_code; values[2] = recipient.invoice_display_name || recipient.recipient_name || tenant.tenant_name;
        values[3] = defaultInvoiceSubject(draft.building_name, [{ floorLabel: null, unitType: null }]);
        values[10] = `${dateText(orderDate)}発注分`;
        values[11] = `セキュリティカード${draft.order_type === '発行（抹消）' ? '抹消' : '追加発行'}代`;
        values[12] = draft.quantity; values[13] = '枚'; values[14] = displayMoney(unitPrice ?? null); values[15] = displayMoney(total ?? null);
        values[18] = '課税'; values[20] = draft.notes;
        const row: InvoiceRow = { id: `security-card:manual:${orderId}`, invoiceKey: orderId, values, chargeType: 'その他', tenantId: tenant.tenant_id, tenantName: tenant.tenant_name, floor: '', postingAccountCode: settingResult.data.account_code, postingSubaccountCode: settingResult.data.subaccount_code };
        const spot: SpotInvoice = { id: orderId, postingMonth: sourceSpot?.postingMonth ?? '', createdAt: sourceSpot?.createdAt ?? new Date().toISOString(), state: 'draft', rows: recalcInvoices([row]) };
        const target = await stageSheet(cardAssetId, year, month);
        target.after.spotInvoices = [...(target.after.spotInvoices ?? []).filter((item) => item.id !== orderId), spot];
      }
      const payload = { ...draft, ordered_on: orderDate, quantity: Number(draft.quantity), tenant_billing_amount: total, unit_price_at_order: unitPrice };
      const written: typeof changes extends Map<string, infer T> ? T[] : never = [];
      try {
        for (const change of changes.values()) { await saveInvoiceSheet(supabase, change.assetId, change.year, change.month, change.after); written.push(change); }
        const result = editingCardId
          ? await supabase.from('security_card_orders').update(payload).eq('id', editingCardId)
          : await supabase.from('security_card_orders').insert({ ...payload, id: orderId, created_by: userId, person_in_charge: userName });
        if (result.error) throw result.error;
      } catch (saveError) {
        for (const change of written.reverse()) await saveInvoiceSheet(supabase, change.assetId, change.year, change.month, change.before);
        throw saveError;
      }
      closeCardDraft(); await load();
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setSaving(false); }
  };
  const settleCardFromDeposit = async (row: Row) => {
    if (!supabase || row.settlement_method === 'deposit') return;
    if (!window.confirm(`${row.tenant_name}のカード発注を敷金で精算します。スポット発行から削除してよろしいですか？`)) return;
    setSaving(true); setError('');
    try {
      const asset = garageAssets.find((item) => item.short_name === row.building_name || item.asset_name === row.building_name);
      if (!asset) throw new Error('対象のビルが見つかりません。');
      const orderedOn = String(row.ordered_on ?? '');
      const year = Number(orderedOn.slice(0, 4));
      const month = Number(orderedOn.slice(5, 7));
      if (!year || !month) throw new Error('発注日を確認できません。');
      const saved = await loadSavedInvoiceSheet(supabase, asset.asset_id, year, month);
      const sheet = saved?.sheet;
      const spot = sheet?.spotInvoices?.find((item) => item.id === row.id);
      if (!spot) throw new Error('対応するスポット発行が見つかりません。請求書作成画面で現在の発行状態を確認してください。');
      if (spot?.state === 'issued' || spot?.state === 'reissuing' || row.tenant_billed_on) throw new Error('請求書発行済みの発注は敷金精算に変更できません。');
      if (spot && spot.rows.length > 1) throw new Error('請求明細が追加されています。スポット発行の内容を確認してください。');
      if (sheet && spot) await saveInvoiceSheet(supabase, asset.asset_id, year, month, { ...sheet, spotInvoices: (sheet.spotInvoices ?? []).filter((item) => item.id !== row.id) });
      const result = await supabase.from('security_card_orders').update({ settlement_method: 'deposit' }).eq('id', row.id);
      if (result.error) {
        if (sheet && spot) await saveInvoiceSheet(supabase, asset.asset_id, year, month, sheet);
        throw result.error;
      }
      await load();
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setSaving(false); }
  };
  const displayedGarageGroups = garageGroups(rows);
  return <section className="admin-development-page operational-page">
    <header className="admin-console-page-heading"><p className="section-kicker">DEVELOPMENT</p><h1>{garage ? '車庫証明発行管理' : 'セキュリティカード発注管理'}</h1>{!garage && <p>発注履歴とビル別のテナント請求・SK支払単価を管理します。</p>}</header>
    <ManagedSpecialBillingSettings kind={garage ? 'garage_certificate' : 'security_card'} />
    <div className="operational-actions"><Link to="/admin/development">← 開発中の機能</Link><div className="operational-action-buttons">{!garage && <button type="button" onClick={openPriceModal}>料金一覧</button>}<button type="button" onClick={() => { setBuildingSearch(''); setBuildingOptionsOpen(false); setBuildingActiveIndex(0); if (garage) { setEditingGarageRows(null); setGarageDraft(emptyGarageDraft()); } else { setEditingCardId(null); setCardAssetId(''); setCardTenantId(''); setCardOrderedOnText(''); setDraft(empty(kind)); } setError(''); }}>＋ {garage ? '発行記録' : '発注履歴'}を追加</button></div></div>
    {error && <p className="operational-error" role="alert">{error}</p>}
    {!garage && priceModalOpen && <div className="operational-backdrop" onMouseDown={() => !saving && setPriceModalOpen(false)}><section className="operational-modal operational-price-modal" role="dialog" aria-modal="true" aria-label="カード料金一覧" onMouseDown={(event) => event.stopPropagation()}><header><h2>カード料金一覧（税抜）</h2><button type="button" onClick={() => setPriceModalOpen(false)} aria-label="閉じる">×</button></header><div className="operational-price-table-wrap"><table><thead><tr><th>ビル</th><th>テナント請求 発行代</th><th>テナント請求 抹消代</th><th>SK支払 発行代</th><th>SK支払 抹消代</th></tr></thead><tbody>{priceDrafts.map((price, index) => <tr key={price.building_name}><th>{price.building_name}</th>{(['issue_unit_price', 'cancellation_unit_price', 'sk_issue_unit_price', 'sk_cancellation_unit_price'] as const).map((field) => <td key={field}><input type="number" min="0" step="1" aria-label={`${price.building_name} ${field}`} value={price[field] ?? ''} onChange={(event) => setPriceDrafts((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, [field]: event.target.value === '' ? null : Number(event.target.value) } : item))} /></td>)}</tr>)}</tbody></table></div>{error && <p className="operational-error" role="alert">{error}</p>}<footer><button type="button" onClick={() => setPriceModalOpen(false)}>キャンセル</button><button type="button" disabled={saving} onClick={() => void savePrices()}>{saving ? '保存中…' : '保存する'}</button></footer></section></div>}
    <div className="operational-table-wrap">{garage ? <table><thead><tr>{['発行日', 'ビル名', 'テナント名', '先方担当者・電話番号', '枠番号', '車両情報', '請求金額（税抜）', '備考', '請求日', '担当者'].map((label) => <th key={label}>{label}</th>)}</tr></thead><tbody>
      {displayedGarageGroups.map((group) => {
        const first = group[0];
        const amount = group.reduce((sum, row) => sum + Number(String(row.billing_amount ?? 0).replace(/,/g, '')), 0);
        const invoiceDate = group.find((row) => row.invoice_issued_on)?.invoice_issued_on;
        const invoiceStatus = amount === 0 ? '×' : invoiceDate ? dateText(String(invoiceDate)) : '—';
        const parkingRows = [...group].sort((a, b) => parkingLabel(a, legacyParkingTypes).localeCompare(parkingLabel(b, legacyParkingTypes), 'ja', { numeric: true }));
        return <tr key={String(first.batch_id || first.id)} className={`operational-garage-editable ${invoiceStatus !== '—' ? 'operational-garage-billed' : ''}`} tabIndex={0} role="button" aria-label={`${first.tenant_name}の車庫証明発行記録を編集`} onClick={() => openGarageEditor(group)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openGarageEditor(group); } }}>
          <td>{dateText(String(first.issued_on ?? ''))}</td><td>{first.building_name}</td><td>{first.tenant_name}</td>
          <td><div className="operational-contact-lines"><span>{first.contact_name}</span><span>{first.phone_number}</span></div></td>
          <td><div className="operational-record-lines">{parkingRows.map((row) => <span key={row.id}>{parkingLabel(row, legacyParkingTypes)}</span>)}</div></td>
          <td><div className="operational-record-lines">{parkingRows.map((row) => <span key={row.id}>{row.vehicle_information}</span>)}</div></td>
          <td className="operational-money">{displayMoney(amount)}円</td><td>{first.notes}</td><td>{invoiceStatus}</td><td>{first.person_in_charge}</td>
        </tr>;
      })}
    </tbody></table> : <table><thead><tr>{['発注日', 'ビル名', 'テナント名', '区分', '枚数', 'カード会社への支払', 'テナント請求額（税抜）', 'テナント様への請求日', '備考', '担当者', '精算'].map((label) => <th key={label}>{label}</th>)}</tr></thead><tbody>{rows.map((row) => <tr key={row.id} className="operational-card-edit-row" role="button" tabIndex={0} aria-label={`${row.tenant_name}のカード発注を編集`} onClick={() => openCardEdit(row)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openCardEdit(row); } }}><td>{dateText(String(row.ordered_on ?? ''))}</td><td>{row.building_name}</td><td>{row.tenant_name}</td><td>{row.order_type}</td><td>{row.quantity}</td><td>{row.vendor_payment}</td><td className="operational-money">{row.tenant_billing_amount == null ? '—' : `${displayMoney(row.tenant_billing_amount)}円`}</td><td>{row.settlement_method === 'deposit' ? '敷金精算' : dateText(issuedCardDates[row.id] ?? String(row.tenant_billed_on ?? ''))}</td><td>{row.notes}</td><td>{row.person_in_charge}</td><td><button type="button" disabled={saving || row.settlement_method === 'deposit' || Boolean(issuedCardDates[row.id] || row.tenant_billed_on) || row.order_type === '発行（新規）'} onClick={(event) => { event.stopPropagation(); void settleCardFromDeposit(row); }}>敷金精算する</button></td></tr>)}</tbody></table>}{rows.length === 0 && !error && <p>登録済みの記録はありません。</p>}</div>
    {garageDraft && <div className="operational-backdrop" onMouseDown={() => !saving && (setGarageDraft(null), setEditingGarageRows(null))}><section className="operational-modal operational-garage-modal" role="dialog" aria-modal="true" aria-label={`車庫証明の発行記録を${editingGarageRows ? '編集' : '追加'}`} onMouseDown={(event) => event.stopPropagation()}><header><h2>車庫証明の発行記録を{editingGarageRows ? '編集' : '追加'}</h2><button type="button" onClick={() => { setGarageDraft(null); setEditingGarageRows(null); }} aria-label="閉じる">×</button></header><form onSubmit={(event) => void saveGarage(event)}>

      <div className="operational-form-grid">
        <label>発行日<div className="operational-date-entry"><input type="text" inputMode="numeric" placeholder="1106 / 261106 / 20261106" title="4桁は今年の月日、6桁は西暦下2桁の年月日、8桁は西暦4桁の年月日。スラッシュ区切りでも入力できます。" value={garageDraft.issued_on_text} required disabled={Boolean(editingGarageRows)} onChange={(event) => changeGarageDate(event.target.value)} onBlur={() => { if (garageDraft.issued_on) setGarageDraft((current) => current && ({ ...current, issued_on_text: dateText(current.issued_on) })); }} /><input type="date" aria-label="カレンダーから発行日を選択" value={garageDraft.issued_on} disabled={Boolean(editingGarageRows)} onChange={(event) => changeGarageDate(event.target.value)} /></div></label>
        <div className="operational-building-field" onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setBuildingOptionsOpen(false); }}><span>ビル名</span><input type="search" role="combobox" aria-label="ビル名" aria-autocomplete="list" aria-expanded={buildingOptionsOpen} aria-controls="garage-building-options" aria-activedescendant={buildingOptionsOpen && filteredGarageAssets[buildingActiveIndex] ? `garage-building-${filteredGarageAssets[buildingActiveIndex].asset_id}` : undefined} placeholder="ビルコード・ビル名を入力" value={buildingSearch} disabled={Boolean(editingGarageRows)} onFocus={() => setBuildingOptionsOpen(true)} onClick={() => setBuildingOptionsOpen(true)} onChange={(event) => { setBuildingSearch(event.target.value); setBuildingOptionsOpen(true); setBuildingActiveIndex(0); setGarageDraft((current) => current && ({ ...current, asset_id: '', tenant_id: '', items: [emptyGarageItem()] })); }} onKeyDown={(event) => { if (event.key === 'Escape') setBuildingOptionsOpen(false); else if (event.key === 'ArrowDown') { event.preventDefault(); setBuildingOptionsOpen(true); setBuildingActiveIndex((index) => Math.max(0, Math.min(index + 1, filteredGarageAssets.length - 1))); } else if (event.key === 'ArrowUp') { event.preventDefault(); setBuildingActiveIndex((index) => Math.max(index - 1, 0)); } else if (event.key === 'Enter' && buildingOptionsOpen && filteredGarageAssets[buildingActiveIndex]) { event.preventDefault(); chooseGarageAsset(filteredGarageAssets[buildingActiveIndex]); } }} />{buildingOptionsOpen && <div id="garage-building-options" className="operational-building-options" role="listbox">{filteredGarageAssets.length ? filteredGarageAssets.map((asset, index) => <button type="button" role="option" aria-selected={index === buildingActiveIndex} id={`garage-building-${asset.asset_id}`} key={asset.asset_id} onMouseDown={(event) => event.preventDefault()} onClick={() => chooseGarageAsset(asset)}>{garageAssetLabel(asset)}</button>) : <p>一致するビルがありません。</p>}</div>}</div>
        <label>テナント名<select value={garageDraft.tenant_id} required disabled={!garageDraft.asset_id || garageTenantsLoading || Boolean(editingGarageRows)} onChange={(event) => setGarageDraft({ ...garageDraft, tenant_id: event.target.value, items: [emptyGarageItem()] })}><option value="">{garageTenantsLoading ? 'テナントを読み込み中…' : garageDraft.asset_id ? 'テナントを選択してください' : 'ビルを選択してください'}</option>{garageTenants.map((tenant) => <option key={tenant.tenant_id} value={tenant.tenant_id}>{tenant.tenant_name}</option>)}</select></label><span aria-hidden="true" /><label>先方担当者<input value={garageDraft.contact_name} onChange={(event) => setGarageDraft({ ...garageDraft, contact_name: event.target.value })} /></label><label>電話番号<input type="tel" value={garageDraft.phone_number} onChange={(event) => setGarageDraft({ ...garageDraft, phone_number: event.target.value })} /></label>
      </div>
      <div className="operational-garage-items">
        <div className="operational-garage-items-heading"><h3>駐車場契約と車両情報</h3>{!editingGarageRows && <button type="button" onClick={() => setGarageDraft({ ...garageDraft, items: [...garageDraft.items, emptyGarageItem()] })}>＋ 枠を追加</button>}</div>
        {garageDraft.items.map((item) => <div className="operational-garage-row" key={item.id}>
          <label>駐車場契約<select value={item.contractKey} required disabled={!garageDraft.tenant_id || garageContractsLoading} onChange={(event) => { const selected = selectedTenantContracts.find((candidate) => contractKey(candidate) === event.target.value); updateGarageItem(item.id, { contractKey: event.target.value, vehicle_model: selected?.vehicle_model || '', registration_number: selected?.registration_number || '' }); }}><option value="">{garageContractsLoading ? '契約を読み込み中…' : garageDraft.tenant_id ? '枠を選択してください' : garageDraft.asset_id ? 'テナントを選択してください' : 'ビルを選択してください'}</option>{[...new Set(selectedTenantContracts.map((candidate) => candidate.parking_type_name))].map((type) => <optgroup key={type} label={type}>{selectedTenantContracts.filter((candidate) => candidate.parking_type_name === type).map((candidate) => <option key={contractKey(candidate)} value={contractKey(candidate)} disabled={garageDraft.items.some((other) => other.id !== item.id && other.contractKey === contractKey(candidate))}>{candidate.space_number}</option>)}</optgroup>)}</select></label>
          <label>車種<input value={item.vehicle_model} onChange={(event) => updateGarageItem(item.id, { vehicle_model: event.target.value })} /></label>
          <label>車両番号<input value={item.registration_number} onChange={(event) => updateGarageItem(item.id, { registration_number: event.target.value })} /></label>
          {(editingGarageRows || garageDraft.items.length > 1) && <button type="button" className="operational-garage-remove" onClick={() => setGarageDraft({ ...garageDraft, items: garageDraft.items.filter((current) => current.id !== item.id) })}>削除</button>}
        </div>)}
        {garageDraft.asset_id && garageDraft.issued_on && !garageContractsLoading && !garageContracts.length && <p>選択したビルには発行日から1カ月後までに有効な駐車場契約がありません。</p>}
        {garageDraft.tenant_id && !garageContractsLoading && garageContracts.length > 0 && !selectedTenantContracts.length && <p>選択したテナントには、現在または今後開始する駐車場契約がありません。</p>}
      </div>
      <div className="operational-garage-total"><span>合計 {garageDraft.items.filter((item) => item.contractKey).length}部</span><strong>請求金額（税抜） {garageTotal.toLocaleString()}円</strong></div>
      <div className="operational-form-grid"><label className="operational-garage-notes">備考<input value={garageDraft.notes} onChange={(event) => setGarageDraft({ ...garageDraft, notes: event.target.value })} /></label></div>
      <p>担当者: {editingGarageRows?.[0]?.person_in_charge ?? userName}</p>{error && <p className="operational-error" role="alert">{error}</p>}<footer><button type="submit" disabled={saving}>{saving ? '保存中…' : editingGarageRows ? '保存する' : '追加する'}</button></footer>
    </form></section></div>}
    {draft && !garage && <div className="operational-backdrop" onMouseDown={() => !saving && closeCardDraft()}><section className="operational-modal" role="dialog" aria-modal="true" aria-label={editingCardId ? "カード発注履歴を編集" : "カード発注履歴を追加"} onMouseDown={(event) => event.stopPropagation()}><header><h2>{editingCardId ? "カード発注履歴を編集" : "カード発注履歴を追加"}</h2><button type="button" onClick={closeCardDraft} aria-label="閉じる">×</button></header><form onSubmit={(event) => void save(event)}><div className="operational-form-grid">{cardFields.map(([key, label, type]) => key === 'ordered_on' ? <label key={key}>{label}<div className="operational-date-entry"><input type="text" inputMode="numeric" placeholder="1106 / 261106 / 20261106" value={cardOrderedOnText} required onChange={(event) => { setCardOrderedOnText(event.target.value); setDraft({ ...draft, ordered_on: parseIssuedDate(event.target.value) }); }} onBlur={() => { if (draft.ordered_on) setCardOrderedOnText(dateText(draft.ordered_on)); }} /><input type="date" aria-label="カレンダーから発注日を選択" value={draft.ordered_on} onChange={(event) => { setDraft({ ...draft, ordered_on: event.target.value }); setCardOrderedOnText(dateText(event.target.value)); }} /></div></label> : key === 'building_name' ? <div className="operational-building-field" key={key} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setBuildingOptionsOpen(false); }}><span>{label}</span><input type="search" role="combobox" aria-label="ビル名" aria-expanded={buildingOptionsOpen} placeholder="ビルコード・ビル名を入力" value={buildingSearch} onFocus={() => setBuildingOptionsOpen(true)} onChange={(event) => { setBuildingSearch(event.target.value); setBuildingOptionsOpen(true); setCardAssetId(''); setCardTenantId(''); setBuildingActiveIndex(0); setDraft((current) => current && ({ ...current, building_name: '', tenant_name: '' })); }} onKeyDown={(event) => { if (event.key === 'Escape') setBuildingOptionsOpen(false); else if (event.key === 'ArrowDown') { event.preventDefault(); setBuildingActiveIndex((index) => Math.min(index + 1, filteredGarageAssets.length - 1)); } else if (event.key === 'ArrowUp') { event.preventDefault(); setBuildingActiveIndex((index) => Math.max(index - 1, 0)); } else if (event.key === 'Enter' && filteredGarageAssets[buildingActiveIndex]) { event.preventDefault(); chooseCardAsset(filteredGarageAssets[buildingActiveIndex]); } }} />{buildingOptionsOpen && <div className="operational-building-options" role="listbox">{filteredGarageAssets.map((asset, index) => <button type="button" role="option" aria-selected={index === buildingActiveIndex} key={asset.asset_id} onMouseDown={(event) => event.preventDefault()} onClick={() => chooseCardAsset(asset)}>{garageAssetLabel(asset)}</button>)}</div>}</div> : key === 'tenant_name' ? <label key={key}>{label}<select required value={cardTenantId} disabled={!cardAssetId} onChange={(event) => { setCardTenantId(event.target.value); setDraft({ ...draft, tenant_name: cardTenants.find((tenant) => tenant.tenant_id === event.target.value)?.tenant_name ?? '' }); }}><option value="">{cardAssetId ? 'テナントを選択してください' : 'ビルを選択してください'}</option>{cardTenants.map((tenant) => <option key={tenant.tenant_id} value={tenant.tenant_id}>{[tenant.floors, tenant.tenant_name].filter(Boolean).join('　')}</option>)}</select></label> : <label key={key}>{label}{type === 'select' ? <select value={draft[key]} required onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}><option value="">選択してください</option><option>発行（新規）</option><option>発行（追加）</option><option>発行（抹消）</option></select> : <input type={type} value={draft[key]} min={type === 'number' ? 1 : undefined} required={['ordered_on', 'quantity'].includes(key)} onChange={(event) => setDraft({ ...draft, [key]: event.target.value })} />}</label>)}</div><p>担当者: {userName}　テナント請求額（税抜）: {total == null ? "単価未設定" : `¥${total.toLocaleString()}`}</p>{error && <p className="operational-error" role="alert">{error}</p>}<footer><button type="submit" disabled={saving}>{saving ? "保存中…" : editingCardId ? "保存する" : "追加する"}</button></footer></form></section></div>}
  </section>;
}
