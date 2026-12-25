import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSearchParams } from 'react-router-dom';
import { ChangeRequestContractEditCard } from './ChangeRequestContractEditCard';
import type { AccountRole } from './lib/contract-capabilities';
import { supabase } from './lib/supabase';
import './change-request-workbench-preview.css';

type Category = 'new_contract' | 'change' | 'termination' | 'cancel' | 'other';
type RequestRow = {
  change_request_id: string; request_type: string; status: string; source_type: string;
  title: string; summary: string | null; source_payload: Record<string, unknown>;
  proposed_payload: Record<string, unknown>; row_version: number; updated_at: string; lease_contract_id: string | null;
  source_appsuite_record_id: string | null;
  assigned_to: string | null; appsuite_code: string | null; classification_category: string | null;
  source_record: { appsuite_record_id: string; app_id: string; data_id: string; ringi_number: string | null; approval_status: string | null; president_approval_status: string | null; is_cancelled: boolean; property_name: string | null; tenant_name: string | null } | null;
  contractLinked: boolean;
  items: Array<{ change_request_item_id: string; entity_type: string; entity_id: string | null; field_name: string | null; current_value: unknown; proposed_value: unknown }>;
};
type PropertyRow = { asset_id: string; asset_name: string; appsuite_aliases: string[]; is_rent_roll_visible: boolean };
type TenantRow = { tenant_id: string; tenant_name: string; external_tenant_code: string | null };
type UnitRow = { unit_id: string; property_id: string; unit_code: string; unit_name: string | null; floor_label: string | null; unit_type: string | null; is_active: boolean };
type ContractRow = { lease_contract_id: string; tenant_id: string; contract_status: string; contract_type: string | null; lease_term_type: string | null; contract_start_date: string | null; contract_end_date: string | null; tenant: { tenant_name: string } | null };
type ContractUnitRow = { lease_contract_unit_id: string; lease_contract_id: string; unit: { property_id: string; unit_code: string; unit_name: string | null; floor_label: string | null; unit_type: string | null } | null };
type UnitDraft = { unitId: string; rent: string; rentDuringFree: string; deposit: string; freeStart: string; freeEnd: string };
type PageResponse<T> = { data: T[] | null; error: { message: string } | null };
type ContractOption = { value: string; label: string; searchText?: string };
type ChangeConfirmation = { fieldLabel: string; currentValue: string; proposedValue: string; targetLabel: string; effectiveDate: string };
async function fetchAllPages<T>(loadPage: (from: number, to: number) => PromiseLike<PageResponse<T>>): Promise<PageResponse<T>> {
  const rows: T[] = [];
  for (let from = 0; ; from += 1000) {
    const page = await loadPage(from, from + 999);
    if (page.error) return { data: null, error: page.error };
    const batch = page.data ?? [];
    rows.push(...batch);
    if (batch.length < 1000) return { data: rows, error: null };
  }
}
const ACTIVE = ['open', 'in_review', 'on_hold', 'resolved'];
const COMPLETED = ['applied', 'excluded'];
const typeTitle: Record<Category, string> = { new_contract: '新規契約', change: '契約変更', termination: '解約', cancel: 'キャンセル', other: 'その他' };
const unitTypeTitle: Record<string, string> = { office: '事務所', residential: '住居', retail: '店舗', warehouse: '倉庫', storage: '倉庫', parking: '駐車場', bicycle_parking: '駐輪場', signage: '看板', antenna: 'アンテナ', other: 'その他' };
const val = (payload: Record<string, unknown>, key: string) => {
  const value = payload[key];
  if (value && typeof value === 'object' && 'val' in value) return String((value as { val?: unknown }).val ?? '').trim();
  return value === undefined || value === null ? '' : String(value).trim();
};
const appsuiteRecordUrl = (appId: string, dataId: string) => `https://sk-housing.dn-cloud.com/cgi-bin/dneo/appsuite.cgi?cmd=cdbbrowse&app_id=${appId}#view_id=2&id=${dataId}`;
const openAppsuiteRecord = (event: React.MouseEvent<HTMLAnchorElement>, url: string) => {
  event.preventDefault();
  const popup = window.open(url, 'desknets-workflow', 'popup,width=1280,height=900,resizable=yes,scrollbars=yes');
  if (!popup) window.open(url, '_blank', 'noopener,noreferrer');
};
const SOURCE_FIELDS = ['\u7269\u4ef6\u540d', '\u7269\u4ef6\u540d\u79f0', '\u5efa\u7269\u540d\u79f0', '\u30c6\u30ca\u30f3\u30c8\u540d', '\u5951\u7d04\u8005\u540d', '\u5951\u7d04\u8005', '\u4f1a\u793e\u540d', '\u533a\u753b', '\u53f7\u5ba4', '\u7533\u8acb\u5185\u5bb9', '\u53d6\u4e0b\u7406\u7531'];
const CHANGE_AMOUNT_FIELDS = ['monthly_rent_amount', 'monthly_common_charge_amount', 'deposit_amount'];
const CHANGE_DATE_FIELDS = ['contract_start_date', 'contract_end_date'];
const categoryOf = (request: RequestRow): Category => {
  if (request.request_type === 'contract_create') return 'new_contract';
  if (request.request_type === 'contract_update' || request.request_type === 'contract_term_type_confirmation') return 'change';
  if (request.request_type === 'contract_terminate' || request.request_type === 'contract_cancellation_review') return 'termination';
  if (request.request_type === 'contract_cancel') return 'cancel';
  if (request.classification_category === 'new_contract') return 'new_contract';
  if (request.classification_category === 'change') return 'change';
  if (request.classification_category === 'termination') return 'termination';
  return 'other';
};
const propertyOf = (request: RequestRow) => val(request.source_payload, '物件名') || val(request.source_payload, '物件名称') || val(request.source_payload, '建物名称') || request.source_record?.property_name || '';
const normalizePropertyName = (value: string) => value.normalize('NFKC').toLocaleLowerCase('ja-JP').replace(/[\s\u3000]+/g, '');
const propertyNameMatches = (value: string, property: PropertyRow) => {
  const normalized = normalizePropertyName(value);
  return Boolean(normalized) && [property.asset_name, ...property.appsuite_aliases].some((name) => normalizePropertyName(name) === normalized);
};
const tenantOf = (request: RequestRow) => val(request.source_payload, 'テナント名') || val(request.source_payload, '契約者名') || val(request.source_payload, '契約者') || val(request.source_payload, '会社名') || request.source_record?.tenant_name || '';
const propertyFromNrrRoom = (request: RequestRow, units: UnitRow[], properties: PropertyRow[]) => {
  if (request.appsuite_code !== 'NRR') return '';
  const room = val(request.source_payload, '号室');
  if (!room) return '';
  const matches = units.filter((unit) => unit.is_active && unit.unit_type === 'residential' && unit.unit_code === room);
  if (matches.length !== 1) return '';
  return properties.find((property) => property.asset_id === matches[0].property_id)?.asset_name ?? '';
};
const displaySource = (value: unknown): string => {
  if (value === null || value === undefined || value === '') return '—';
  if (Array.isArray(value)) return value.map(displaySource).filter((x) => x !== '—').join('、') || '—';
  if (typeof value === 'object') {
    if ('val' in value) return displaySource((value as { val: unknown }).val);
    return Object.entries(value as Record<string, unknown>).map(([key, item]) => `${key}: ${displaySource(item)}`).join(' / ');
  }
  return String(value);
};
const currency = (value: string) => Number(value.replace(/,/g, '')) || 0;
const yen = (value: number) => `${value.toLocaleString('ja-JP')}円`;
const dateValue = (value: string) => {
  const match = value.match(/^(\d{4})[年/.-](\d{1,2})[月/.-](\d{1,2})日?$/);
  return match ? `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}` : /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : '';
};

function ContractDropdown({ value, options, onChange, placeholder, disabled = false }: { value: string; options: ContractOption[]; onChange: (nextValue: string) => void; placeholder: string; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [position, setPosition] = useState<{ top: number; left: number; width: number; maxHeight: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const selected = options.find((option) => option.value === value);
  const filteredOptions = options.filter((option) => `${option.label} ${option.searchText ?? ''}`.toLocaleLowerCase('ja-JP').includes(search.trim().toLocaleLowerCase('ja-JP')));

  useEffect(() => {
    if (!open) return;
    const updatePosition = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const spaceBelow = window.innerHeight - rect.bottom - 12;
      const spaceAbove = rect.top - 12;
      const openAbove = spaceBelow < 220 && spaceAbove > spaceBelow;
      const maxHeight = Math.max(120, Math.min(320, (openAbove ? spaceAbove : spaceBelow) - 8));
      const width = Math.min(rect.width, window.innerWidth - 16);
      setPosition({
        top: openAbove ? Math.max(8, rect.top - maxHeight - 6) : Math.min(window.innerHeight - maxHeight - 8, rect.bottom + 6),
        left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
        width,
        maxHeight,
      });
    };
    const closeOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest('[data-contract-dropdown]')) setOpen(false);
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    document.addEventListener('pointerdown', closeOutside);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
      document.removeEventListener('pointerdown', closeOutside);
    };
  }, [open]);

  return <>
    <button ref={triggerRef} type="button" className="cr-preview-contract-trigger" aria-haspopup="listbox" aria-expanded={open} disabled={disabled} data-contract-dropdown onClick={() => { setSearch(''); setOpen((current) => !current); }}>
      <span>{selected?.label ?? placeholder}</span><span className="cr-preview-contract-chevron" aria-hidden="true">▾</span>
    </button>
    {open && position && createPortal(<div className="cr-preview-contract-menu" role="listbox" data-contract-dropdown style={{ top: position.top, left: position.left, width: position.width, maxHeight: position.maxHeight }}>
      <input autoFocus type="search" aria-label="契約を検索" placeholder="契約者名・契約番号で検索" value={search} onChange={(event) => setSearch(event.target.value)} />
      <div className="cr-preview-contract-options">{filteredOptions.length ? filteredOptions.map((option) => <button key={option.value} type="button" role="option" aria-selected={option.value === value} onClick={() => { onChange(option.value); setOpen(false); }}>{option.label}</button>) : <p>該当する契約がありません。</p>}</div>
    </div>, document.body)}
  </>;
}

export function ChangeRequestWorkbenchPreviewPage({ role, selectedPropertyId, onPropertyChange, onContractApplied }: { role: AccountRole; selectedPropertyId?: string; onPropertyChange?: (id: string) => void; onContractApplied?: () => void }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const deepLinkContractId = searchParams.get('contract');
  const [requests, setRequests] = useState<RequestRow[]>([]);
  const [requestCounts, setRequestCounts] = useState({ active: 0, completed: 0 });
  const [properties, setProperties] = useState<PropertyRow[]>([]);
  const [tenants, setTenants] = useState<TenantRow[]>([]);
  const [units, setUnits] = useState<UnitRow[]>([]);
  const [contracts, setContracts] = useState<ContractRow[]>([]);
  const [contractUnits, setContractUnits] = useState<ContractUnitRow[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [category, setCategory] = useState<Category | 'all'>('all');
  const [source, setSource] = useState<'appsuite' | 'other'>('appsuite');
  const [query, setQuery] = useState('');
  const [localPropertyId, setLocalPropertyId] = useState('');
  const listPropertyId = selectedPropertyId ?? localPropertyId;
  const setListPropertyId = onPropertyChange ?? setLocalPropertyId;
  const [showCompleted, setShowCompleted] = useState(false);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [refreshingContracts, setRefreshingContracts] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [approvalNote, setApprovalNote] = useState('');
  const [currentUserId, setCurrentUserId] = useState('');
  const [dialog, setDialog] = useState(false);
  const [changeConfirmation, setChangeConfirmation] = useState<ChangeConfirmation | null>(null);
  const [listPaneHeight, setListPaneHeight] = useState<number | null>(null);
  const detailPaneRef = useRef<HTMLElement | null>(null);
  const [propertyId, setPropertyId] = useState('');
  const [tenantId, setTenantId] = useState('');
  const [newTenant, setNewTenant] = useState('');
  const [contractType, setContractType] = useState('lease');
  const [leaseTermType, setLeaseTermType] = useState('ordinary');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [unitType, setUnitType] = useState('office');
  const [selectedUnitIds, setSelectedUnitIds] = useState<string[]>([]);
  const [unitDrafts, setUnitDrafts] = useState<Record<string, UnitDraft>>({});
  const [targetContractId, setTargetContractId] = useState('');
  const [targetContractUnitId, setTargetContractUnitId] = useState('');
  const [changeMemo, setChangeMemo] = useState('');
  const [changeField, setChangeField] = useState('monthly_rent_amount');
  const [changeValue, setChangeValue] = useState('');
  const [effectiveDate, setEffectiveDate] = useState('');
  const [noMemo, setNoMemo] = useState(false);
  const [terminationDate, setTerminationDate] = useState('');
  const [terminationContractIds, setTerminationContractIds] = useState<string[]>([]);
  const [terminationPropertyId, setTerminationPropertyId] = useState('');
  const [terminationSearch, setTerminationSearch] = useState('');
  const [terminationSelectedUnitIds, setTerminationSelectedUnitIds] = useState<string[]>([]);
  const [cancelContractIds, setCancelContractIds] = useState<string[]>([]);
  const [cancelPropertyId, setCancelPropertyId] = useState('');
  const [cancelSearch, setCancelSearch] = useState('');

  const load = useCallback(async (ignoreContractDeepLink = false) => {
    if (!supabase) { setError('Supabaseの接続設定がありません。'); setLoading(false); return; }
    setLoading(true); setError('');
    const { data: { user: currentUser } } = await supabase.auth.getUser();
    setCurrentUserId(currentUser?.id ?? '');
    const selectFields = 'change_request_id, request_type, status, source_type, title, summary, source_payload, proposed_payload, row_version, updated_at, assigned_to, appsuite_code, classification_category, lease_contract_id, source_appsuite_record_id, source_record:appsuite_record!source_appsuite_record_id(appsuite_record_id, app_id, data_id, ringi_number, approval_status, president_approval_status, is_cancelled, property_name, tenant_name), items:change_request_item(change_request_item_id, entity_type, entity_id, field_name, current_value, proposed_value)';
    let activeQuery = supabase.from('change_request').select(selectFields).in('status', ACTIVE);
    let completedQuery = supabase.from('change_request').select(selectFields).in('status', COMPLETED);
    if (role !== 'admin') {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) { setError('ログイン利用者を確認できません。'); setLoading(false); return; }
      activeQuery = activeQuery.or(`assigned_to.eq.${user.id},and(request_type.eq.contract_term_type_confirmation,assigned_to.is.null)`);
      completedQuery = completedQuery.eq('assigned_to', user.id);
    }
    const [activeResult, completedResult, propertyResult, tenantResult, unitResult, contractResult, contractUnitResult] = await Promise.all([
      activeQuery.order('updated_at', { ascending: false }).limit(1000),
      completedQuery.order('updated_at', { ascending: false }).limit(1000),
      supabase.from('asset_master').select('asset_id, asset_name, appsuite_aliases, is_rent_roll_visible').order('asset_code'),
      supabase.from('tenant_master').select('tenant_id, tenant_name, external_tenant_code').order('tenant_name'),
      fetchAllPages<UnitRow>((from, to) => supabase!.from('unit_master').select('unit_id, property_id, unit_code, unit_name, floor_label, unit_type, is_active').eq('is_active', true).order('unit_id').range(from, to) as unknown as PromiseLike<PageResponse<UnitRow>>),
      fetchAllPages<ContractRow>((from, to) => supabase!.from('lease_contract').select('lease_contract_id, tenant_id, contract_status, contract_type, lease_term_type, contract_start_date, contract_end_date, tenant:tenant_master(tenant_name)').order('lease_contract_id').range(from, to) as unknown as PromiseLike<PageResponse<ContractRow>>),
      fetchAllPages<ContractUnitRow>((from, to) => supabase!.from('lease_contract_unit').select('lease_contract_unit_id, lease_contract_id, unit:unit_master(property_id, unit_code, unit_name, floor_label, unit_type)').order('lease_contract_unit_id').range(from, to) as unknown as PromiseLike<PageResponse<ContractUnitRow>>),
    ]);
    const failed = activeResult.error ?? completedResult.error ?? propertyResult.error ?? tenantResult.error ?? unitResult.error ?? contractResult.error ?? contractUnitResult.error;
    if (failed) setError(`対応依頼を読み込めませんでした: ${failed.message}`);
    else {
      const isCancelledSource = (row: RequestRow) => row.source_type === 'desknets' && (
        row.source_record?.is_cancelled === true
        || /取り消|取下|取消|cancel(?:led|ed)?|withdrawn/i.test(row.source_record?.approval_status ?? '')
        || /取り消|取下|取消|cancel(?:led|ed)?|withdrawn/i.test(row.source_record?.president_approval_status ?? '')
      );
      const activeRows = ((activeResult.data ?? []) as unknown as RequestRow[]).filter((row) => !isCancelledSource(row));
      const completedRows = ((completedResult.data ?? []) as unknown as RequestRow[]).filter((row) => !isCancelledSource(row));
      const appsuiteRecordIds = [...new Set(activeRows.filter((row) => row.source_type === 'desknets' && row.source_appsuite_record_id).map((row) => row.source_appsuite_record_id!))];
      const linkedRecordIds = new Set<string>();
      if (appsuiteRecordIds.length) {
        const batchCount = Math.ceil(appsuiteRecordIds.length / 250);
        const [contractLinkBatches, historicalLinkBatches, appliedCreateBatches] = await Promise.all([
          Promise.all(Array.from({ length: batchCount }, (_, index) => {
          const ids = appsuiteRecordIds.slice(index * 250, (index + 1) * 250);
          return supabase!.from('workflow_contract_link').select('appsuite_record_id, lease_contract_id').in('appsuite_record_id', ids);
          })),
          Promise.all(Array.from({ length: batchCount }, (_, index) => {
            const ids = appsuiteRecordIds.slice(index * 250, (index + 1) * 250);
            return supabase!.from('workflow_historical_contract_link').select('appsuite_record_id').in('appsuite_record_id', ids);
          })),
          Promise.all(Array.from({ length: batchCount }, (_, index) => {
            const ids = appsuiteRecordIds.slice(index * 250, (index + 1) * 250);
            return supabase!.from('change_request').select('source_appsuite_record_id')
              .eq('source_type', 'desknets').eq('request_type', 'contract_create').eq('status', 'applied')
              .not('lease_contract_id', 'is', null).in('source_appsuite_record_id', ids);
          })),
        ]);
        const linkError = contractLinkBatches.find((batch) => batch.error)?.error
          ?? historicalLinkBatches.find((batch) => batch.error)?.error
          ?? appliedCreateBatches.find((batch) => batch.error)?.error;
        if (linkError) {
          setError(`契約との紐づきを確認できませんでした: ${linkError.message}`);
          setLoading(false);
          return;
        }
        for (const batch of contractLinkBatches) for (const link of batch.data ?? []) if (link.lease_contract_id) linkedRecordIds.add(link.appsuite_record_id);
        for (const batch of historicalLinkBatches) for (const link of batch.data ?? []) linkedRecordIds.add(link.appsuite_record_id);
        for (const batch of appliedCreateBatches) for (const request of batch.data ?? []) if (request.source_appsuite_record_id) linkedRecordIds.add(request.source_appsuite_record_id);
      }
      const activeWithLinkState = activeRows.map((row) => ({
        ...row,
        contractLinked: row.source_type === 'desknets' && (Boolean(row.lease_contract_id) || Boolean(row.source_appsuite_record_id && linkedRecordIds.has(row.source_appsuite_record_id))),
      }));
      const completedWithLinkState = completedRows.map((row) => ({ ...row, contractLinked: false }));
      const openRows = activeWithLinkState.filter((row) => !row.contractLinked);
      const contractLinkedRows = activeWithLinkState.filter((row) => row.contractLinked);
      const rows = showCompleted ? [...completedWithLinkState, ...contractLinkedRows] : openRows;
      setRequestCounts({ active: openRows.length, completed: completedRows.length + contractLinkedRows.length });
      setRequests(rows); setProperties(propertyResult.data ?? []); setTenants(tenantResult.data ?? []);
      setUnits(unitResult.data ?? []); setContracts((contractResult.data ?? []) as unknown as ContractRow[]); setContractUnits(contractUnitResult.data ?? []);
      if (deepLinkContractId && !ignoreContractDeepLink) {
        setSource('other');
        setCategory('change');
        const targetRequest = rows.find((row) => row.lease_contract_id === deepLinkContractId && row.request_type === 'contract_term_type_confirmation');
        setSelectedId(targetRequest?.change_request_id ?? '');
        if (!targetRequest) setError('対象契約の未完了な契約形態確認依頼が見つかりません。依頼一覧を更新してください。');
      } else {
        setSelectedId((current) => rows.some((row) => row.change_request_id === current) ? current : rows[0]?.change_request_id ?? '');
      }
    }
    setLoading(false);
  }, [role, showCompleted, deepLinkContractId]);
  useEffect(() => { void load(); }, [load]);

  const refreshContractOptions = async () => {
    if (!supabase || refreshingContracts) return;
    const client = supabase;
    setRefreshingContracts(true);
    const [contractResult, contractUnitResult] = await Promise.all([
      fetchAllPages<ContractRow>((from, to) => client.from('lease_contract').select('lease_contract_id, tenant_id, contract_status, contract_type, lease_term_type, contract_start_date, contract_end_date, tenant:tenant_master(tenant_name)').order('lease_contract_id').range(from, to) as unknown as PromiseLike<PageResponse<ContractRow>>),
      fetchAllPages<ContractUnitRow>((from, to) => client.from('lease_contract_unit').select('lease_contract_unit_id, lease_contract_id, unit:unit_master(property_id, unit_code, unit_name, floor_label, unit_type)').order('lease_contract_unit_id').range(from, to) as unknown as PromiseLike<PageResponse<ContractUnitRow>>),
    ]);
    setRefreshingContracts(false);
    if (contractResult.error || contractUnitResult.error) {
      setError(`契約候補を更新できませんでした: ${contractResult.error?.message ?? contractUnitResult.error?.message}`);
      return;
    }
    setContracts((contractResult.data ?? []) as unknown as ContractRow[]);
    setContractUnits(contractUnitResult.data ?? []);
    setNotice('契約候補を更新しました。');
  };

  useEffect(() => {
    if (!notice) return;
    const dismissSuccessOnOutsideClick = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest('.cr-preview-toast.success')) return;
      setNotice('');
    };
    document.addEventListener('pointerdown', dismissSuccessOnOutsideClick);
    return () => document.removeEventListener('pointerdown', dismissSuccessOnOutsideClick);
  }, [notice]);

  const filtered = useMemo(() => requests.filter((request) => {
    const isAppsuite = request.source_type === 'desknets';
    if ((source === 'appsuite') !== isAppsuite) return false;
    if (category !== 'all' && categoryOf(request) !== category) return false;
    if (listPropertyId) {
      const selectedProperty = properties.find((property) => property.asset_id === listPropertyId);
      const requestProperty = propertyOf(request) || propertyFromNrrRoom(request, units, properties);
      if (!selectedProperty || !propertyNameMatches(requestProperty, selectedProperty)) return false;
    }
    const term = query.trim().toLocaleLowerCase('ja-JP');
    if (!term) return true;
    return [request.title, request.summary, request.source_record?.ringi_number, request.appsuite_code,
      propertyOf(request) || propertyFromNrrRoom(request, units, properties), tenantOf(request), ...Object.values(request.source_payload).map(displaySource)]
      .filter(Boolean).join(' ').toLocaleLowerCase('ja-JP').includes(term);
  }), [requests, source, category, query, listPropertyId, units, properties]);
  const changeValueIsAmount = CHANGE_AMOUNT_FIELDS.includes(changeField);
  const changeValueIsDate = CHANGE_DATE_FIELDS.includes(changeField);
  const changeValueIsNotes = changeField === 'notes';
  const changeValueIsTenant = changeField === 'tenant_id';
  const formattedChangeValue = changeValueIsAmount && changeValue ? (Number(changeValue.replace(/,/g, '')) || 0).toLocaleString('ja-JP') : changeValue;
  const selected = filtered.find((request) => request.change_request_id === selectedId) ?? filtered[0] ?? null;
  useEffect(() => { setCancelContractIds([]); setCancelPropertyId(''); setCancelSearch(''); }, [selected?.change_request_id]);
  const decideInvoiceApproval = async (approve: boolean) => {
    if (!supabase || !selected || selected.request_type !== 'invoice_approval') return;
    setWorking(true); setError('');
    const { data, error: decisionError } = await supabase.rpc('decide_tenant_invoice_approval', { p_change_request_id: selected.change_request_id, p_approve: approve, p_note: approvalNote.trim() || null });
    setWorking(false);
    if (decisionError) { setError(decisionError.message); return; }
    setApprovalNote('');
    setNotice(data === 'approved' ? '最終承認し、請求書を確定しました。' : data === 'pending_final' ? '一次承認し、井上泰吾さんへ依頼しました。' : '作成者へ差し戻しました。');
    await load();
  };
  useEffect(() => {
    setPropertyId(listPropertyId); setTenantId(''); setNewTenant(''); setSelectedUnitIds([]); setUnitDrafts({});
    setTargetContractId(''); setTargetContractUnitId(''); setChangeMemo(''); setChangeValue(''); setEffectiveDate(''); setNoMemo(false);
    setTerminationContractIds([]); setTerminationDate(''); setTerminationSearch(query); setTerminationSelectedUnitIds([]);
    if (!selected) return;
    const propertyName = propertyOf(selected) || propertyFromNrrRoom(selected, units, properties);
    const matchedProperty = properties.find((property) => property.asset_id === listPropertyId && propertyNameMatches(propertyName, property));
    setUnitType(selected.appsuite_code === 'NRR' ? 'residential' : 'office');
    setTerminationPropertyId(listPropertyId);
    const tenantName = tenantOf(selected);
    const matchedTenant = tenants.find((tenant) => tenant.tenant_name === tenantName);
    if (matchedTenant) setTenantId(matchedTenant.tenant_id); else if (tenantName) setNewTenant(tenantName);
    setStartDate(dateValue(val(selected.source_payload, '契約開始日') || val(selected.source_payload, '開始日')));
    setEndDate(dateValue(val(selected.source_payload, '契約終了日') || val(selected.source_payload, '終了日')));
    if (selected.lease_contract_id && matchedProperty) {
      setTargetContractId(selected.lease_contract_id);
      setTerminationContractIds([selected.lease_contract_id]);
      setTerminationSelectedUnitIds(contractUnits.filter((link) => link.lease_contract_id === selected.lease_contract_id && link.unit?.property_id === matchedProperty?.asset_id).map((link) => link.lease_contract_unit_id));
    }
    const amount = val(selected.source_payload, '月額賃料') || val(selected.source_payload, '賃料');
    const deposit = val(selected.source_payload, '敷金') || val(selected.source_payload, '保証金');
    const rawUnit = val(selected.source_payload, '区画') || val(selected.source_payload, '区画番号') || val(selected.source_payload, '号室');
    const matchingUnit = matchedProperty && rawUnit ? units.find((unit) => unit.property_id === matchedProperty.asset_id && (unit.unit_code === rawUnit || unit.unit_name === rawUnit)) : undefined;
    if (matchingUnit) {
      setUnitType(matchingUnit.unit_type || 'office'); setSelectedUnitIds([matchingUnit.unit_id]);
      setUnitDrafts({ [matchingUnit.unit_id]: { unitId: matchingUnit.unit_id, rent: amount, rentDuringFree: val(selected.source_payload, 'フリーレント期間中の賃料'), deposit, freeStart: dateValue(val(selected.source_payload, 'フリーレント開始日')), freeEnd: dateValue(val(selected.source_payload, 'フリーレント終了日')) } });
    }
  }, [selectedId, selected?.change_request_id, listPropertyId, units, properties, tenants]);
  useEffect(() => {
    const detailPane = detailPaneRef.current;
    if (!detailPane) return;
    const updateListHeight = () => {
      if (window.matchMedia('(max-width: 980px)').matches) { setListPaneHeight(null); return; }
      const nextHeight = Math.ceil(detailPane.getBoundingClientRect().height);
      setListPaneHeight((current) => current === nextHeight ? current : nextHeight);
    };
    updateListHeight();
    const observer = new ResizeObserver(updateListHeight);
    observer.observe(detailPane);
    window.addEventListener('resize', updateListHeight);
    return () => { observer.disconnect(); window.removeEventListener('resize', updateListHeight); };
  }, [selected?.change_request_id]);
  const selectedPropertyName = selected ? propertyOf(selected) || propertyFromNrrRoom(selected, units, properties) : '';
  const contractLevelChange = changeField.startsWith('contract_') || changeField === 'notes' || changeValueIsTenant;
  const changeContractCandidates = contracts.filter((contract) => contractUnits.some((link) => link.lease_contract_id === contract.lease_contract_id && link.unit?.property_id === propertyId));
  const changeContractUnits = contractUnits.filter((link) => link.lease_contract_id === targetContractId && link.unit?.property_id === propertyId);
  const matchingUnits = units.filter((unit) => unit.property_id === propertyId && unit.is_active && unit.unit_type === unitType);
  const selectedUnits = units.filter((unit) => selectedUnitIds.includes(unit.unit_id));
  const terminationCandidates = contracts.filter((contract) => {
    const linkedUnits = contractUnits.filter((link) => link.lease_contract_id === contract.lease_contract_id && link.unit?.property_id === terminationPropertyId);
    if (!terminationPropertyId || linkedUnits.length === 0) return false;
    const term = terminationSearch.trim().toLocaleLowerCase('ja-JP');
    if (!term) return true;
    const propertyName = properties.find((property) => property.asset_id === terminationPropertyId)?.asset_name ?? '';
    const unitText = linkedUnits.map((link) => [link.unit?.unit_code, link.unit?.unit_name, link.unit?.floor_label].filter(Boolean).join(' ')).join(' ');
    return [contract.lease_contract_id, contract.tenant?.tenant_name, propertyName, unitText, contract.contract_start_date, contract.contract_end_date].filter(Boolean).join(' ').toLocaleLowerCase('ja-JP').includes(term);
  });
  const cancelCandidates = contracts.filter((contract) => {
    if (!['draft', 'scheduled', 'active'].includes(contract.contract_status)) return false;
    const linkedUnits = contractUnits.filter((link) => link.lease_contract_id === contract.lease_contract_id && link.unit?.property_id === cancelPropertyId);
    if (!cancelPropertyId || !linkedUnits.length) return false;
    const term = cancelSearch.trim().toLocaleLowerCase('ja-JP');
    if (!term) return true;
    const propertyName = properties.find((property) => property.asset_id === cancelPropertyId)?.asset_name ?? '';
    const unitText = linkedUnits.map((link) => [link.unit?.unit_code, link.unit?.unit_name, link.unit?.floor_label].filter(Boolean).join(' ')).join(' ');
    return [contract.lease_contract_id, contract.tenant?.tenant_name, propertyName, unitText, contract.contract_start_date, contract.contract_end_date].filter(Boolean).join(' ').toLocaleLowerCase('ja-JP').includes(term);
  });
  const selectedTerminationContractUnits = contractUnits.filter((link) => terminationContractIds.includes(link.lease_contract_id) && link.unit?.property_id === terminationPropertyId);
  const validTerminationUnitIds = terminationSelectedUnitIds.filter((id) => selectedTerminationContractUnits.some((link) => link.lease_contract_unit_id === id));
  const allTerminationUnitsSelected = selectedTerminationContractUnits.length > 0
    && validTerminationUnitIds.length === selectedTerminationContractUnits.length;
  const selectedTerminationUnitsAreParking = validTerminationUnitIds.length > 0
    && selectedTerminationContractUnits.filter((link) => validTerminationUnitIds.includes(link.lease_contract_unit_id)).every((link) => link.unit?.unit_type === 'parking');
  const terminationTargetScope = allTerminationUnitsSelected ? 'contract' : selectedTerminationUnitsAreParking ? 'parking' : 'unit';
  const terminationSelectionReady = terminationContractIds.length > 0 && (terminationTargetScope === 'contract'
    || terminationContractIds.every((contractId) => selectedTerminationContractUnits.some((link) => link.lease_contract_id === contractId && validTerminationUnitIds.includes(link.lease_contract_unit_id))));
  const terminationContractLabel = (contract: ContractRow) => {
    const linkedUnits = contractUnits.filter((link) => link.lease_contract_id === contract.lease_contract_id && link.unit?.property_id === terminationPropertyId);
    const unitLabel = linkedUnits.map(terminationUnitLabel).join(', ') || '区画未登録';
    return `${contract.tenant?.tenant_name || 'テナント未設定'} / ${unitLabel} / ${contract.contract_start_date || '日付未設定'} - ${contract.contract_end_date || '日付未設定'}`;
  };
  const terminationUnitLabel = (link: ContractUnitRow) => [
    properties.find((property) => property.asset_id === link.unit?.property_id)?.asset_name,
    unitTypeTitle[link.unit?.unit_type ?? ''] ?? link.unit?.unit_type,
    link.unit?.floor_label, link.unit?.unit_code, link.unit?.unit_name,
  ].filter(Boolean).join(' / ');
  const totalRent = selectedUnits.reduce((sum, unit) => sum + currency(unitDrafts[unit.unit_id]?.rent ?? ''), 0);
  const totalFreeRent = selectedUnits.reduce((sum, unit) => sum + currency(unitDrafts[unit.unit_id]?.rentDuringFree ?? ''), 0);
  const totalDeposit = selectedUnits.reduce((sum, unit) => sum + currency(unitDrafts[unit.unit_id]?.deposit ?? ''), 0);
  const setUnitDraft = (id: string, key: keyof UnitDraft, value: string) => setUnitDrafts((current) => ({ ...current, [id]: { ...{ unitId: id, rent: '', rentDuringFree: '', deposit: '', freeStart: '', freeEnd: '' }, ...current[id], [key]: value } }));
  const clearSearchAfterContractApply = () => { setQuery(''); setTerminationSearch(''); onContractApplied?.(); };

  const completeSavedRequest = async (requestId: string, savedVersion: number, status: string) => {
    if (!supabase) return false;
    let version = savedVersion;
    if (status !== 'resolved') {
      const { data, error: resolveError } = await supabase.rpc('resolve_change_request', { p_change_request_id: requestId, p_expected_row_version: version, p_resolution_payload: {} });
      if (resolveError) { setError(`確認完了にできませんでした: ${resolveError.message}`); return false; }
      const resolved = (Array.isArray(data) ? data[0] : data) as { row_version?: number } | null;
      if (!resolved?.row_version) { setError('確認完了後の状態を取得できませんでした。'); return false; }
      version = resolved.row_version;
    }
    const { error: applyError } = await supabase.rpc('apply_change_request_with_terms', { p_change_request_id: requestId, p_expected_row_version: version });
    if (applyError) { setError(`契約データへ反映できませんでした: ${applyError.message}`); return false; }
    return true;
  };

  const runManualComplete = async () => {
    if (!selected || !supabase) return;
    setWorking(true);
    const { error: result } = await supabase.rpc('confirm_other_support_request', { p_change_request_id: selected.change_request_id, p_expected_row_version: selected.row_version });
    setWorking(false);
    if (result) { setError(`完了にできませんでした: ${result.message}`); return; }
    setDialog(false); setNotice('対応依頼を完了しました。'); await load();
  };
  const saveCreate = async () => {
    if (!selected || !supabase || !propertyId || (!tenantId && !newTenant.trim()) || !selectedUnitIds.length) { setError('物件・テナント・契約区画を入力してください。'); return; }
    setWorking(true);
    const payloadUnits = selectedUnitIds.map((id) => {
      const unit = units.find((entry) => entry.unit_id === id)!; const draft = unitDrafts[id] ?? { unitId: id, rent: '', rentDuringFree: '', deposit: '', freeStart: '', freeEnd: '' };
      return { unit_id: id, monthly_rent_amount: currency(draft.rent), deposit_amount: currency(draft.deposit), free_rent_start_date: draft.freeStart || null, free_rent_end_date: draft.freeEnd || null, free_rent_monthly_amount: currency(draft.rentDuringFree), selected_unit_type: unit.unit_type };
    });
    const { data, error: saveError } = await supabase.rpc('save_contract_create_draft', { p_change_request_id: selected.change_request_id, p_expected_row_version: selected.row_version, p_contract: { property_id: propertyId, ...(tenantId ? { tenant_id: tenantId } : { new_tenant_name: newTenant.trim() }), contract_type: contractType, lease_term_type: leaseTermType, contract_start_date: startDate || null, contract_end_date: endDate || null }, p_units: payloadUnits });
    if (saveError) { setWorking(false); setError(`入力内容を保存できませんでした: ${saveError.message}`); return; }
    const saved = (Array.isArray(data) ? data[0] : data) as { row_version?: number; status?: string } | null;
    if (!saved?.row_version) { setWorking(false); setError('保存後の対応依頼を確認できませんでした。'); return; }
    const completed = await completeSavedRequest(selected.change_request_id, saved.row_version, saved.status ?? selected.status);
    setWorking(false); if (!completed) return;
    clearSearchAfterContractApply(); setDialog(false); setNotice('契約レコードを作成し、対応依頼を完了しました。後続タスクは契約業務フローに表示されます。'); await load();
  };
  const saveChange = async () => {
    if (!selected || !supabase || !targetContractId || !changeValue.trim()) { setError('対象契約と変更内容を入力してください。'); return; }
    if (!contractLevelChange && !targetContractUnitId) { setError('変更対象の契約区画を選択してください。'); return; }
    const operation = { action: 'set_field', entity_type: contractLevelChange ? 'lease_contract' : 'lease_contract_unit', ...(!contractLevelChange ? { entity_id: targetContractUnitId } : {}), field_name: changeField.replace(/^contract_/, ''), value: changeValueIsAmount ? Number(changeValue.replace(/,/g, '')) : changeValue.trim(), ...(effectiveDate ? { effective_date: effectiveDate } : {}), memo: changeMemo.trim() };
    if (changeField.startsWith('contract_') && changeField !== 'contract_type') operation.field_name = changeField;
    setWorking(true);
    const { data, error: saveError } = await supabase.rpc('save_contract_update_draft', { p_change_request_id: selected.change_request_id, p_expected_row_version: selected.row_version, p_lease_contract_id: targetContractId, p_operations: [operation], p_no_system_reason: noMemo ? '覚書不要' : null });
    if (saveError) { setWorking(false); setError(`変更内容を保存できませんでした: ${saveError.message}`); return; }
    const saved = (Array.isArray(data) ? data[0] : data) as { row_version?: number; status?: string } | null;
    if (!saved?.row_version) { setWorking(false); setError('保存後の対応依頼を確認できませんでした。'); return; }
    const completed = await completeSavedRequest(selected.change_request_id, saved.row_version, saved.status ?? selected.status);
    setWorking(false); if (!completed) return;
    clearSearchAfterContractApply(); setDialog(false); setNotice(noMemo ? '契約内容を更新し、覚書作成タスクを省略して完了しました。' : '契約内容を更新し、契約業務フローへ覚書タスクを登録しました。'); await load();
  };

  const openChangeConfirmation = async () => {
    if (!selected || !supabase || !targetContractId || !changeValue.trim()) { setError('対象契約と変更内容を入力してください。'); return; }
    if (!contractLevelChange && !targetContractUnitId) { setError('変更対象の契約区画を選択してください。'); return; }
    const fieldName = changeField;
    const table = contractLevelChange ? 'lease_contract' : 'lease_contract_unit';
    const idField = contractLevelChange ? 'lease_contract_id' : 'lease_contract_unit_id';
    setWorking(true);
    const { data, error: fetchError } = await supabase.from(table).select(fieldName)
      .eq(idField, contractLevelChange ? targetContractId : targetContractUnitId)
      .eq('lease_contract_id', targetContractId).maybeSingle();
    setWorking(false);
    if (fetchError || !data) { setError(`変更前の値を取得できませんでした: ${fetchError?.message ?? '対象データが見つかりません'}`); return; }
    const current = (data as unknown as Record<string, unknown>)[fieldName];
    const proposed = changeValueIsAmount ? Number(changeValue.replace(/,/g, '')) : changeValue.trim();
    const formatChangeValue = (value: unknown) => value === null || value === undefined || value === '' ? '—' : changeValueIsAmount ? `${Number(value).toLocaleString('ja-JP')}円` : changeValueIsTenant ? tenants.find((tenant) => tenant.tenant_id === value)?.tenant_name ?? '未登録の契約者' : displaySource(value);
    const contract = contracts.find((item) => item.lease_contract_id === targetContractId);
    const unit = contractUnits.find((item) => item.lease_contract_unit_id === targetContractUnitId);
    const fieldLabels: Record<string, string> = { monthly_rent_amount: '月額賃料', monthly_common_charge_amount: '月額共益費', deposit_amount: '敷金', contract_start_date: '契約開始日', contract_end_date: '契約終了日', tenant_id: '契約者', notes: 'その他・備考' };
    setChangeConfirmation({ fieldLabel: fieldLabels[changeField] ?? changeField, currentValue: formatChangeValue(current), proposedValue: formatChangeValue(proposed), targetLabel: [contract?.tenant?.tenant_name, unit ? terminationUnitLabel(unit) : '契約全体'].filter(Boolean).join(' / '), effectiveDate: effectiveDate || '—' });
    setDialog(true);
  };

  const completeContractCreateWithoutLink = async () => {
    if (!selected || !supabase || selected.request_type !== 'contract_create') return;
    const note = window.prompt('契約を作成せず完了する理由を入力してください。');
    if (note === null || !note.trim()) return;
    if (!window.confirm('契約を作成せず、稟議を「紐づけ不要」として完了します。よろしいですか？')) return;
    setWorking(true); setError('');
    const { error: completeError } = await supabase.rpc('complete_contract_create_without_link', {
      p_change_request_id: selected.change_request_id,
      p_expected_row_version: selected.row_version,
      p_note: note.trim(),
    });
    setWorking(false);
    if (completeError) { setError(`契約を作成せず完了できませんでした: ${completeError.message}`); return; }
    setDialog(false);
    setNotice('契約を作成せず完了し、稟議を「紐づけ不要」として記録しました。');
    await load();
  };

  const excludeWithoutLink = async () => {
    if (!selected || !supabase || selected.source_type !== 'desknets' || categoryOf(selected) !== 'change') return;
    const note = window.prompt('紐づけせずに対象外とする理由を入力してください。');
    if (note === null) return;
    if (!window.confirm('契約に紐づけず、この契約変更依頼を対象外として完了します。よろしいですか？')) return;
    setWorking(true); setError('');
    const { error: statusError } = await supabase.rpc('set_change_request_status', {
      p_change_request_id: selected.change_request_id,
      p_expected_row_version: selected.row_version,
      p_next_status: 'excluded',
      p_note: note.trim() || null,
    });
    setWorking(false);
    if (statusError) { setError(`対象外にできませんでした: ${statusError.message}`); return; }
    setNotice('契約に紐づけず、契約変更依頼を対象外にしました。');
    await load();
  };

  const confirmSelected = async () => {
    if (!selected || !supabase) return;
    if (selected.status === 'applied' || selected.status === 'excluded') { setDialog(false); setError('\u5b8c\u4e86\u6e08\u307f\u306e\u4f9d\u983c\u306f\u518d\u5ea6\u53cd\u6620\u3067\u304d\u307e\u305b\u3093\u3002'); return; }
    if (selected.contractLinked) { setDialog(false); setError('契約に紐づいているため、完了扱いの依頼は更新できません。'); return; }
    if (selected.source_type !== 'desknets' || categoryOf(selected) === 'other') { await runManualComplete(); return; }
    if (categoryOf(selected) === 'new_contract') { await saveCreate(); return; }
    if (categoryOf(selected) === 'change') { await saveChange(); return; }
    if (categoryOf(selected) === 'termination') {
      if (!terminationContractIds.length || !terminationDate || !terminationSelectionReady) { setError('対象契約・区画と解約日を入力してください。'); return; }
      setWorking(true);
      const contractSelections = [...terminationContractIds].sort().map((leaseContractId) => ({ lease_contract_id: leaseContractId, lease_contract_unit_ids: terminationTargetScope === 'contract' ? [] : validTerminationUnitIds.filter((unitId) => selectedTerminationContractUnits.some((link) => link.lease_contract_unit_id === unitId && link.lease_contract_id === leaseContractId)) }));
      const { error: terminationError } = await supabase.rpc('confirm_appsuite_termination_request_direct', { p_change_request_id: selected.change_request_id, p_expected_row_version: selected.row_version, p_contract_selections: contractSelections, p_termination_date: terminationDate, p_target_scope: terminationTargetScope });
      setWorking(false); if (terminationError) { setError(`解約を反映できませんでした: ${terminationError.message}`); return; }
      clearSearchAfterContractApply(); setDialog(false); setNotice('解約を契約データへ反映し、対応依頼を完了しました。'); await load();
    }
    if (categoryOf(selected) === 'cancel') {
      if (!cancelContractIds.length) { setError('キャンセルする契約を1件以上選択してください。'); return; }
      setWorking(true);
      const { error: cancellationError } = await supabase.rpc('complete_appsuite_contract_cancellation', {
        p_change_request_id: selected.change_request_id,
        p_expected_row_version: selected.row_version,
        p_lease_contract_ids: cancelContractIds,
      });
      setWorking(false);
      if (cancellationError) { setError(`契約をキャンセルできませんでした: ${cancellationError.message}`); return; }
      clearSearchAfterContractApply(); setDialog(false); setNotice('選択した契約をキャンセルしました。復元が必要な場合はバックエンドで手動修正してください。'); await load();
    }
  };

  const categoryButtons: Array<Category | 'all'> = ['all', 'new_contract', 'change', 'termination', 'cancel', 'other'];
  return <div className="cr-preview-page">
    <header className="cr-preview-header"><div><span className="cr-preview-eyebrow">対応依頼</span><h1>対応依頼</h1><p>原文を確認し、依頼の種類に応じた内容を入力して処理します。</p></div><button className="cr-preview-refresh" onClick={() => void load()} disabled={loading}>更新</button></header>
    {(error || notice) && <div className="cr-preview-toast-stack" aria-live="polite">{error && <div className="cr-preview-toast error" role="alert"><span>{error}</span><button type="button" aria-label="閉じる" onClick={() => setError('')}>&times;</button></div>}{notice && <div className="cr-preview-toast success" role="status"><span>{notice}</span><button type="button" aria-label="閉じる" onClick={() => setNotice('')}>&times;</button></div>}</div>}
    <section className="cr-preview-toolbar"><div className="cr-preview-source-tabs"><button className={source === 'appsuite' ? 'active' : ''} onClick={() => setSource('appsuite')}>AppSuite由来</button><button className={source === 'other' ? 'active' : ''} onClick={() => setSource('other')}>AppSuite以外</button></div><label className="cr-preview-property-filter"><span>物件</span><select value={listPropertyId} onChange={(event) => setListPropertyId(event.target.value)}><option value="">すべての物件</option>{properties.filter((property) => property.is_rent_roll_visible).map((property) => <option key={property.asset_id} value={property.asset_id}>{property.asset_name}</option>)}</select></label><label className="cr-preview-search"><span>フリーワード</span><input value={query} onChange={(event) => { setQuery(event.target.value); setTerminationSearch(event.target.value); }} placeholder="稟議番号・物件名・契約者名" /></label></section>
    <nav className="cr-preview-category-tabs" aria-label="対応依頼の種類">{categoryButtons.map((item) => <button key={item} className={category === item ? 'active' : ''} onClick={() => setCategory(item)}>{item === 'all' ? 'すべて' : typeTitle[item]}</button>)}</nav>
    <main className="cr-preview-layout"><aside className="cr-preview-list-pane" style={listPaneHeight ? { height: `${listPaneHeight}px` } : undefined}><div className="cr-preview-list-head"><strong>依頼一覧</strong><div className="cr-preview-count-tabs" aria-label="完了状態"><button type="button" className={!showCompleted ? 'active' : ''} aria-pressed={!showCompleted} onClick={() => setShowCompleted(false)}><span>未完了</span><b>{requestCounts.active}</b></button><button type="button" className={showCompleted ? 'active' : ''} aria-pressed={showCompleted} onClick={() => setShowCompleted(true)}><span>完了</span><b>{requestCounts.completed}</b></button></div></div><div className="cr-preview-list">{loading ? <p className="cr-preview-empty">読み込み中…</p> : filtered.length === 0 ? <p className="cr-preview-empty">該当する依頼はありません。</p> : filtered.map((request) => <button key={request.change_request_id} className={`cr-preview-request ${selected?.change_request_id === request.change_request_id ? 'selected' : ''}`} onClick={() => setSelectedId(request.change_request_id)}><span className="cr-preview-card-top"><b>{typeTitle[categoryOf(request)]}</b><time>{new Date(request.updated_at).toLocaleDateString('ja-JP')}</time></span><strong>{request.title}</strong><span>{propertyOf(request) || propertyFromNrrRoom(request, units, properties) || '—'} ・ {tenantOf(request) || '—'}</span><small>{request.source_record?.ringi_number || '—'}　/　{request.contractLinked ? '契約紐づけ済み' : request.status === 'open' ? '要確認' : request.status === 'in_review' ? '確認中' : request.status === 'on_hold' ? '保留' : request.status === 'applied' ? '完了' : request.status === 'excluded' ? '対象外' : request.status}</small></button>)}</div></aside>
      <section className="cr-preview-detail" ref={detailPaneRef}>{!selected ? <p className="cr-preview-empty">左側から対応依頼を選択してください。</p> : <>
        <header className="cr-preview-detail-head"><div><div className="cr-preview-tags"><span>{typeTitle[categoryOf(selected)]}</span><span>{selected.source_type === 'desknets' ? 'AppSuite' : 'AppSuite以外'}</span><span>{selected.contractLinked || selected.status === 'applied' ? '完了' : selected.status === 'excluded' ? '対象外' : '未完了'}</span>{selected.contractLinked && <span>契約紐づけ済み</span>}</div><h2>{selected.title}</h2><p>{selected.summary || '—'}</p></div></header>
        {selected.request_type === 'contract_term_type_confirmation' && selected.source_type !== 'desknets' && selected.lease_contract_id && !selected.contractLinked && <ChangeRequestContractEditCard key={`${selected.change_request_id}:${selected.row_version}`} request={selected as RequestRow & { lease_contract_id: string }} contractUnits={contractUnits} onSaved={async () => { clearSearchAfterContractApply(); setNotice('契約レコードを更新し、対応依頼を完了しました。'); setSearchParams({}, { replace: true }); await load(true); }} />}
        {selected.contractLinked && <article className="cr-preview-card cr-preview-linked-note"><h3>契約紐づけ済み</h3><p>対象稟議は契約に紐づいているため、この画面では完了扱いです。</p></article>}
        <div className="cr-preview-detail-grid"><article className="cr-preview-card cr-preview-source-card"><div className="cr-preview-source-heading"><div><span className="cr-preview-source-kicker">&#20381;&#38972;&#20803;&#12487;&#12540;&#12479;</span><h3>&#20381;&#38972;&#20869;&#23481;</h3></div>{selected.source_record?.president_approval_status && !/(?:\u53d6\u6d88|\u53d6\u4e0b)/u.test(selected.source_record.approval_status ?? '') && <span className="cr-preview-approval">{selected.source_record.president_approval_status}</span>}</div><div className="cr-preview-source-facts"><div className="cr-preview-source-fact"><dt>&#31291;&#35696;&#30058;&#21495;</dt><dd>{selected.source_record?.app_id && selected.source_record.data_id && selected.source_record.ringi_number ? <a className="cr-preview-ringi-link" href={appsuiteRecordUrl(selected.source_record.app_id, selected.source_record.data_id)} target="_blank" rel="noreferrer" onClick={(event) => openAppsuiteRecord(event, appsuiteRecordUrl(selected.source_record!.app_id, selected.source_record!.data_id))}>{selected.source_record.ringi_number} &#8599;</a> : selected.source_record?.ringi_number || '\u2014'}</dd></div><div className="cr-preview-source-fact"><dt>&#29289;&#20214;&#21517;</dt><dd>{selectedPropertyName || '\u2014'}</dd></div><div className="cr-preview-source-fact"><dt>&#x5951;&#x7d04;&#x8005;&#x540d;</dt><dd>{tenantOf(selected) || '\u2014'}</dd></div>{SOURCE_FIELDS.map((field) => { const value = val(selected.source_payload, field); return value ? <div key={field} className={`cr-preview-source-fact ${field === '\u7533\u8acb\u5185\u5bb9' || field === '\u53d6\u4e0b\u7406\u7531' ? 'full' : ''}`}><dt>{field}</dt><dd className={field === '\u7533\u8acb\u5185\u5bb9' || field === '\u53d6\u4e0b\u7406\u7531' ? 'long-text' : ''}>{value}</dd></div> : null; })}</div></article>
          {selected.request_type === 'invoice_approval' ? <article className="cr-preview-card"><h3>請求書の承認</h3><p>対象月：{String(selected.source_payload.billing_month ?? '—')}　発行予定日：{String(selected.source_payload.issue_date ?? '—')}　請求書：{Array.isArray(selected.source_payload.invoice_keys) ? selected.source_payload.invoice_keys.length : Array.isArray(selected.source_payload.sources) ? (selected.source_payload.sources as Array<{ spot_ids?: unknown[] }>).reduce((count, source) => count + (source.spot_ids?.length ?? 0), 0) : 0}件</p><p>{selected.status === 'open' ? 'ビル担当承認者の確認待ち' : selected.status === 'in_review' ? '総務経理部上長の承認待ち' : selected.summary}</p>{['open', 'in_review'].includes(selected.status) && selected.assigned_to === currentUserId && <><label>承認・差戻しのコメント<textarea value={approvalNote} onChange={(event) => setApprovalNote(event.target.value)} /></label><div className="cr-preview-modal-actions"><button type="button" disabled={working || !approvalNote.trim()} onClick={() => void decideInvoiceApproval(false)}>差し戻す</button><button type="button" className="cr-preview-primary" disabled={working} onClick={() => void decideInvoiceApproval(true)}>{selected.status === 'open' ? '一次承認' : '最終承認'}</button></div></>}</article> : null}
          {!selected.contractLinked && selected.request_type !== 'invoice_approval' && selected.request_type !== 'contract_term_type_confirmation' && (selected.source_type !== 'desknets' || categoryOf(selected) === 'other') ? <article className="cr-preview-card"><h3>{selected.source_type === 'desknets' ? 'その他の申請' : 'AppSuite以外の依頼'}</h3><p>内容を確認し、必要な処理を手動で行ってから完了してください。</p><button className="cr-preview-primary cr-preview-manual-complete" onClick={() => setDialog(true)} disabled={working || selected.status === 'applied'}>確認して完了</button></article> : null}
          {!selected.contractLinked && selected.source_type === 'desknets' && categoryOf(selected) === 'new_contract' && <article className="cr-preview-card cr-preview-form"><h3>新規契約の内容</h3><p>必須項目 <b className="required">必須</b>　任意項目 <b className="optional">任意</b></p><div className="cr-preview-fields"><label>物件 <b className="required">必須</b><select value={propertyId} onChange={(event) => { setListPropertyId(event.target.value); setSelectedUnitIds([]); }}><option value="">選択してください</option>{properties.filter((item) => item.is_rent_roll_visible).map((item) => <option key={item.asset_id} value={item.asset_id}>{item.asset_name}</option>)}</select></label><label>既存テナント <b className="optional">任意</b><select value={tenantId} onChange={(event) => { setTenantId(event.target.value); if (event.target.value) setNewTenant(''); }}><option value="">新規テナントとして登録</option>{tenants.map((item) => <option key={item.tenant_id} value={item.tenant_id}>{item.tenant_name}{item.external_tenant_code ? `（${item.external_tenant_code}）` : ''}</option>)}</select></label>{!tenantId && <label>新規テナント名 <b className="required">必須</b><input value={newTenant} onChange={(event) => setNewTenant(event.target.value)} /></label>}<label>契約種別 <b className="required">必須</b><select value={contractType} onChange={(event) => setContractType(event.target.value)}><option value="lease">賃貸借</option><option value="parking">駐車場</option><option value="bicycle_parking">駐輪場</option><option value="warehouse">倉庫</option></select></label><label>契約形態 <b className="required">必須</b><select value={leaseTermType} onChange={(event) => setLeaseTermType(event.target.value)}><option value="ordinary">普通賃貸借</option><option value="fixed_term">定期賃貸借</option></select></label><label>契約開始日 <b className="required">必須</b><input type="date" value={startDate} onChange={(event) => setStartDate(event.target.value)} /></label><label>契約終了日 <b className="optional">任意</b><input type="date" value={endDate} onChange={(event) => setEndDate(event.target.value)} /></label></div>
              <div className="cr-preview-section-row"><label>契約区画の種類<select value={unitType} onChange={(event) => { setUnitType(event.target.value); setSelectedUnitIds([]); }}><option value="office">事務所</option><option value="residential">住居</option><option value="warehouse">倉庫</option><option value="parking">駐車場</option><option value="bicycle_parking">駐輪場</option></select></label><a href="/leasing-map" target="_blank" rel="noreferrer">既存区画にない場合：区画を新規登録</a></div>
              <div className="cr-preview-unit-picker">{matchingUnits.length === 0 ? <p>選択できる区画がありません。</p> : matchingUnits.map((unit) => <label key={unit.unit_id}><input type="checkbox" checked={selectedUnitIds.includes(unit.unit_id)} onChange={(event) => setSelectedUnitIds((current) => event.target.checked ? [...current, unit.unit_id] : current.filter((id) => id !== unit.unit_id))} /><span>{unit.floor_label || '—'}　{unit.unit_code}{unit.unit_name ? ` ${unit.unit_name}` : ''}</span></label>)}</div>
              <div className="cr-preview-unit-cards">{selectedUnits.map((unit) => { const draft = unitDrafts[unit.unit_id] ?? { unitId: unit.unit_id, rent: '', rentDuringFree: '', deposit: '', freeStart: '', freeEnd: '' }; return <section className="cr-preview-unit-card" key={unit.unit_id}><h4>{unitTypeTitle[unit.unit_type ?? ''] || unitTypeTitle[unitType]}　{unit.unit_code}</h4><div className="cr-preview-fields"><label>月額賃料 <b className="required">必須</b><input inputMode="numeric" value={draft.rent} onChange={(event) => setUnitDraft(unit.unit_id, 'rent', event.target.value)} /></label><label>フリーレント期間（開始） <b className="optional">任意</b><input type="date" value={draft.freeStart} onChange={(event) => setUnitDraft(unit.unit_id, 'freeStart', event.target.value)} /></label><label>フリーレント期間（終了） <b className="optional">任意</b><input type="date" value={draft.freeEnd} onChange={(event) => setUnitDraft(unit.unit_id, 'freeEnd', event.target.value)} /></label><label>期間中の月額賃料 <b className="optional">任意</b><input inputMode="numeric" value={draft.rentDuringFree} onChange={(event) => setUnitDraft(unit.unit_id, 'rentDuringFree', event.target.value)} /></label><label>敷金 <b className="optional">任意</b><input inputMode="numeric" value={draft.deposit} onChange={(event) => setUnitDraft(unit.unit_id, 'deposit', event.target.value)} /></label></div></section>; })}</div>
              <div className="cr-preview-totals"><span>月額賃料合計 <strong>{yen(totalRent)}</strong></span><span>フリーレント期間中合計 <strong>{yen(totalFreeRent)}</strong></span><span>敷金合計 <strong>{yen(totalDeposit)}</strong></span></div><div className="cr-preview-create-action"><button className="cr-preview-primary" disabled={working} onClick={() => setDialog(true)}>{working ? '処理中…' : '契約を作成して完了'}</button>{role !== 'viewer' && <button className="cr-preview-no-link" disabled={working || selected.contractLinked || selected.status === 'applied' || selected.status === 'excluded'} onClick={() => void completeContractCreateWithoutLink()}>契約を作成せず完了</button>}<p className="cr-preview-note">対応依頼の完了で契約レコードを作成し、レントロールと契約業務フローへ反映します。紐づけ不要の場合は契約を作らず完了できます。</p></div></article>}
          {!selected.contractLinked && selected.source_type === 'desknets' && categoryOf(selected) === 'change' && <article className="cr-preview-card cr-preview-form"><h3>契約変更の内容</h3><p>対象契約と変更内容を入力します。契約者の変更は既存契約の名義を更新し、承継の詳細は関連稟議または備考に記載します。原則、契約業務フローへ覚書作成タスクを登録します。</p><div className="cr-preview-fields"><label>&#23550;&#35937;&#29289;&#20214; <b className="required">&#24517;&#38920;</b><select value={propertyId} onChange={(event) => { setListPropertyId(event.target.value); setTargetContractId(''); setTargetContractUnitId(''); }}><option value="">&#29289;&#20214;&#12434;&#36984;&#25246;&#12375;&#12390;&#12367;&#12384;&#12373;&#12356;</option>{properties.filter((item) => item.is_rent_roll_visible).map((item) => <option key={item.asset_id} value={item.asset_id}>{item.asset_name}</option>)}</select></label><label>&#23550;&#35937;&#22865;&#32004; <b className="required">&#24517;&#38920;</b><ContractDropdown value={targetContractId} options={changeContractCandidates.map((contract) => { const links = contractUnits.filter((link) => link.lease_contract_id === contract.lease_contract_id && link.unit?.property_id === propertyId); const unitLabel = links.map(terminationUnitLabel).join(', ') || '区画未登録'; return { value: contract.lease_contract_id, label: `${contract.tenant?.tenant_name || 'テナント未設定'} / ${unitLabel} / ${contract.contract_start_date || '開始日未設定'} - ${contract.contract_end_date || '終了日未設定'}`, searchText: contract.lease_contract_id }; })} onChange={(id) => { setTargetContractId(id); setTargetContractUnitId(''); }} placeholder={propertyId ? '契約者名・区画名・契約番号で検索' : '先に物件を選択してください'} disabled={!propertyId} /></label><button type="button" className="cr-preview-contract-refresh" onClick={() => void refreshContractOptions()} disabled={refreshingContracts}>{refreshingContracts ? '更新中…' : '契約候補を更新'}</button>{!contractLevelChange && <label>&#22793;&#26356;&#23550;&#35937;&#21306;&#30011; <b className="required">&#24517;&#38920;</b><select value={targetContractUnitId} onChange={(event) => setTargetContractUnitId(event.target.value)} disabled={!targetContractId}><option value="">&#22865;&#32004;&#21306;&#30011;&#12434;&#36984;&#25246;&#12375;&#12390;&#12367;&#12384;&#12373;&#12356;</option>{changeContractUnits.map((link) => <option key={link.lease_contract_unit_id} value={link.lease_contract_unit_id}>{terminationUnitLabel(link)}</option>)}</select></label>}<label>適用日 <b className="required">必須</b><input type="date" value={effectiveDate} onChange={(event) => setEffectiveDate(event.target.value)} /></label><label>変更項目 <b className="required">必須</b><select value={changeField} onChange={(event) => { setChangeField(event.target.value); setChangeValue(''); }}><option value="monthly_rent_amount">月額賃料</option><option value="monthly_common_charge_amount">月額共益費</option><option value="deposit_amount">敷金</option><option value="contract_start_date">契約開始日</option><option value="contract_end_date">契約終了日</option><option value="tenant_id">契約者（名義変更）</option><option value="notes">その他・備考</option></select></label><label>変更後の内容 <b className="required">必須</b>{changeValueIsTenant ? <select value={changeValue} onChange={(event) => setChangeValue(event.target.value)}><option value="">契約者を選択してください</option>{tenants.map((tenant) => <option key={tenant.tenant_id} value={tenant.tenant_id}>{tenant.tenant_name}{tenant.external_tenant_code ? ` / ${tenant.external_tenant_code}` : ''}</option>)}</select> : changeValueIsDate ? <input type="date" value={changeValue} onChange={(event) => setChangeValue(event.target.value)} /> : changeValueIsNotes ? <textarea value={changeValue} onChange={(event) => setChangeValue(event.target.value)} /> : <input type="text" inputMode={changeValueIsAmount ? 'numeric' : 'text'} value={formattedChangeValue} onChange={(event) => setChangeValue(changeValueIsAmount ? event.target.value.replace(/\D/g, '') : event.target.value)} />}</label><label className="cr-preview-check"><input type="checkbox" checked={noMemo} onChange={(event) => setNoMemo(event.target.checked)} />覚書不要</label></div><label>備考・補足（承継の経緯など）<textarea value={changeMemo} onChange={(event) => setChangeMemo(event.target.value)} /></label><div className="cr-preview-change-action"><button className="cr-preview-primary" onClick={() => void openChangeConfirmation()} disabled={working}>変更内容を確認</button><p className="cr-preview-note">確定前に「入力内容で契約データを更新します」と確認します。適用日以降のレントロールに反映します。</p>{role !== 'viewer' && <button type="button" className="cr-preview-no-link" onClick={() => void excludeWithoutLink()} disabled={working || selected.status === 'applied' || selected.status === 'excluded'}>&#32016;&#12389;&#12369;&#12379;&#12378;&#12395;&#23550;&#35937;&#22806;&#12395;&#12377;&#12427;</button>}</div></article>}
          {!selected.contractLinked && ['open', 'in_review', 'on_hold', 'resolved'].includes(selected.status) && selected.source_type === 'desknets' && categoryOf(selected) === 'termination' && <article className="cr-preview-card cr-preview-form"><div className="cr-preview-termination-heading"><h3>&#35299;&#32004;&#12398;&#20869;&#23481;</h3><button type="button" className="cr-preview-contract-refresh" onClick={() => void refreshContractOptions()} disabled={refreshingContracts}>{refreshingContracts ? '更新中…' : '契約候補を更新'}</button></div><p>&#23550;&#35937;&#29289;&#20214;&#12392;&#22865;&#32004;&#12434;&#30906;&#35469;&#12375;&#12289;&#35299;&#32004;&#26085;&#12434;&#20837;&#21147;&#12375;&#12390;&#12367;&#12384;&#12373;&#12356;&#12290;</p><div className="cr-preview-fields cr-preview-termination-fields"><label>&#23550;&#35937;&#29289;&#20214; <b className="required">&#24517;&#38920;</b><select value={terminationPropertyId} onChange={(event) => { setListPropertyId(event.target.value); setTerminationContractIds([]); setTerminationSelectedUnitIds([]); }}><option value="">&#29289;&#20214;&#12434;&#36984;&#25246;&#12375;&#12390;&#12367;&#12384;&#12373;&#12356;</option>{properties.filter((property) => property.is_rent_roll_visible).map((property) => <option key={property.asset_id} value={property.asset_id}>{property.asset_name}</option>)}</select></label><label>&#12501;&#12522;&#12540;&#12527;&#12540;&#12489;<input value={terminationSearch} onChange={(event) => setTerminationSearch(event.target.value)} placeholder="&#22865;&#32004;&#32773;&#21517;&#12539;&#21306;&#30011;&#12539;&#22865;&#32004;&#30058;&#21495;" /></label><fieldset className="cr-preview-termination-contracts"><legend>&#23550;&#35937;&#22865;&#32004; <b className="required">&#24517;&#38920;</b> <span>({terminationContractIds.length}&#20214;&#36984;&#25246;)</span></legend><p>&#21516;&#12376;&#31263;&#35696;&#12395;&#32016;&#12389;&#12369;&#12427;&#22865;&#32004;&#12434;&#36984;&#25246;&#12375;&#12390;&#12367;&#12384;&#12373;&#12356;&#12290;&#20505;&#35036;&#12395;&#12399;&#22865;&#32004;&#32773;&#12539;&#21306;&#30011;&#12539;&#22865;&#32004;&#26399;&#38291;&#12434;&#34920;&#31034;&#12375;&#12390;&#12356;&#12414;&#12377;&#12290;</p>{terminationCandidates.length ? terminationCandidates.map((contract) => <label key={contract.lease_contract_id}><input type="checkbox" checked={terminationContractIds.includes(contract.lease_contract_id)} onChange={(event) => { const linkedUnits = contractUnits.filter((link) => link.lease_contract_id === contract.lease_contract_id && link.unit?.property_id === terminationPropertyId); setTerminationContractIds((ids) => event.target.checked ? [...ids, contract.lease_contract_id] : ids.filter((id) => id !== contract.lease_contract_id)); setTerminationSelectedUnitIds((ids) => event.target.checked ? [...new Set([...ids, ...linkedUnits.map((link) => link.lease_contract_unit_id)])] : ids.filter((id) => !linkedUnits.some((link) => link.lease_contract_unit_id === id))); }} /><span>{terminationContractLabel(contract)}</span></label>) : <p>&#35442;&#24403;&#29289;&#20214;&#12395;&#22865;&#32004;&#20505;&#35036;&#12399;&#12354;&#12426;&#12414;&#12379;&#12435;&#12290;</p>}</fieldset>{terminationContractIds.length > 0 && <fieldset className="cr-preview-termination-units"><legend>&#35299;&#32004;&#12377;&#12427;&#21306;&#30011; <b className="required">&#24517;&#38920;</b></legend><p>&#12377;&#12409;&#12390;&#36984;&#25246;&#12377;&#12427;&#12392;&#36984;&#25246;&#12375;&#12383;&#22865;&#32004;&#20840;&#20307;&#12434;&#35299;&#32004;&#12375;&#12414;&#12377;&#12290;&#21306;&#30011;&#21336;&#20301;&#12391;&#35299;&#32004;&#12377;&#12427;&#22580;&#21512;&#12399;&#21508;&#22865;&#32004;&#12363;&#12425;&#23550;&#35937;&#21306;&#30011;&#12434;&#36984;&#25246;&#12375;&#12390;&#12367;&#12384;&#12373;&#12356;&#12290;</p>{selectedTerminationContractUnits.map((link) => <label key={link.lease_contract_unit_id}><input type="checkbox" checked={validTerminationUnitIds.includes(link.lease_contract_unit_id)} onChange={(event) => setTerminationSelectedUnitIds((ids) => event.target.checked ? [...ids, link.lease_contract_unit_id] : ids.filter((id) => id !== link.lease_contract_unit_id))} /><span>{contracts.find((contract) => contract.lease_contract_id === link.lease_contract_id)?.tenant?.tenant_name || '?'} / {terminationUnitLabel(link) || '?'}</span></label>)}</fieldset>}<label>&#35299;&#32004;&#26085; <b className="required">&#24517;&#38920;</b><input type="date" value={terminationDate} onChange={(event) => setTerminationDate(event.target.value)} /></label></div><div className="cr-preview-termination-action"><button className="cr-preview-primary" onClick={() => setDialog(true)} disabled={!terminationDate || !terminationContractIds.length || !terminationSelectionReady || working}>&#22865;&#32004;&#12395;&#21453;&#26144;</button><p className="cr-preview-note">&#30906;&#23450;&#21069;&#12395;&#20869;&#23481;&#30906;&#35469;&#12480;&#12452;&#12450;&#12525;&#12464;&#12434;&#34920;&#31034;&#12375;&#12289;&#30906;&#23450;&#12377;&#12427;&#12392;&#22865;&#32004;&#12487;&#12540;&#12479;&#12434;&#26356;&#26032;&#12375;&#12414;&#12377;&#12290;</p></div></article>}
        </div>
        {!selected.contractLinked && ['open', 'in_review', 'on_hold'].includes(selected.status) && selected.source_type === 'desknets' && categoryOf(selected) === 'cancel' && <article className="cr-preview-card cr-preview-form">
          <div className="cr-preview-termination-heading"><h3>契約キャンセル</h3><button type="button" className="cr-preview-contract-refresh" onClick={() => void refreshContractOptions()} disabled={refreshingContracts}>{refreshingContracts ? '更新中…' : '契約候補を更新'}</button></div>
          <p>対象契約を選択してください。下書き・予定・有効の契約が対象です。確定後の復元はできず、必要な場合はバックエンドで手動修正します。</p>
          <div className="cr-preview-fields cr-preview-termination-fields"><label>対象物件 <b className="required">必須</b><select value={cancelPropertyId} onChange={(event) => { setCancelPropertyId(event.target.value); setCancelContractIds([]); }}><option value="">物件を選択してください</option>{properties.filter((property) => property.is_rent_roll_visible).map((property) => <option key={property.asset_id} value={property.asset_id}>{property.asset_name}</option>)}</select></label>
            <label>契約検索<input value={cancelSearch} onChange={(event) => setCancelSearch(event.target.value)} placeholder="契約者名・区画・契約番号" /></label>
            <fieldset className="cr-preview-termination-contracts"><legend>キャンセルする契約 <b className="required">必須</b> <span>({cancelContractIds.length}件選択)</span></legend>
              <p>複数選択できます。同時に選択できるのは、ここで選んだ1物件に属する契約だけです。</p>
              {cancelCandidates.length ? cancelCandidates.map((contract) => {
                const linkedUnits = contractUnits.filter((link) => link.lease_contract_id === contract.lease_contract_id && link.unit?.property_id === cancelPropertyId);
                const unitLabel = linkedUnits.map(terminationUnitLabel).join('、');
                const status = contract.contract_status === 'draft' ? '下書き' : contract.contract_status === 'scheduled' ? '予定' : '有効';
                return <label key={contract.lease_contract_id}><input type="checkbox" checked={cancelContractIds.includes(contract.lease_contract_id)} onChange={(event) => setCancelContractIds((ids) => event.target.checked ? [...ids, contract.lease_contract_id] : ids.filter((id) => id !== contract.lease_contract_id))} /><span>{contract.tenant?.tenant_name || 'テナント未設定'} / {unitLabel || '区画未設定'} / {contract.contract_start_date || '開始日未設定'} ～ {contract.contract_end_date || '継続中'} / 状態: {status}</span></label>;
              }) : <p>{cancelPropertyId ? 'キャンセル可能な契約はありません。' : '物件を選択してください。'}</p>}
            </fieldset>
          </div><div className="cr-preview-termination-action"><button className="cr-preview-primary" onClick={() => setDialog(true)} disabled={!cancelContractIds.length || working}>選択した{cancelContractIds.length}件をキャンセル</button><p className="cr-preview-note">確認画面で確定すると、選択契約はレントロールと期間衝突判定から除外されます。</p></div>
        </article>}
        {selected.items.length > 0 && categoryOf(selected) !== 'change' && <article className="cr-preview-card"><h3>変更項目</h3><div className="cr-preview-changes"><div><b>項目</b><b>現在</b><b>変更後</b></div>{selected.items.map((item) => <div key={item.change_request_item_id}><strong>{item.field_name || '—'}</strong><span>{displaySource(item.current_value)}</span><span>{displaySource(item.proposed_value)}</span></div>)}</div></article>}
      </>}</section>
    </main>
    {dialog && selected && <div className="cr-preview-modal-backdrop" role="presentation"><section className="cr-preview-modal" role="dialog" aria-modal="true" aria-labelledby="cr-preview-modal-title"><h2 id="cr-preview-modal-title">{selected.source_type !== 'desknets' || categoryOf(selected) === 'other' ? '内容を確認して完了' : categoryOf(selected) === 'cancel' ? 'キャンセル確認' : categoryOf(selected) === 'termination' ? '解約内容の確認' : categoryOf(selected) === 'change' ? '変更内容の確認' : '新規契約の確認'}</h2>{selected.source_type !== 'desknets' || categoryOf(selected) === 'other' ? <p>この内容は完了後自動反映されません。必要箇所は手動で修正をしてください。</p> : categoryOf(selected) === 'change' ? <><p>&#27425;&#12398;&#20869;&#23481;&#12391;&#22865;&#32004;&#12487;&#12540;&#12479;&#12434;&#26356;&#26032;&#12375;&#12414;&#12377;&#12290;&#12424;&#12429;&#12375;&#12356;&#12391;&#12377;&#12363;&#65311;</p>{changeConfirmation && <dl className="cr-preview-confirmation"><div><dt>&#23550;&#35937;</dt><dd>{changeConfirmation.targetLabel}</dd></div><div><dt>&#22793;&#26356;&#38917;&#30446;</dt><dd>{changeConfirmation.fieldLabel}</dd></div><div><dt>&#22793;&#26356;&#21069;</dt><dd>{changeConfirmation.currentValue}</dd></div><div><dt>&#22793;&#26356;&#24460;</dt><dd>{changeConfirmation.proposedValue}</dd></div><div><dt>&#36969;&#29992;&#26085;</dt><dd>{changeConfirmation.effectiveDate}</dd></div></dl>}</> : categoryOf(selected) === 'cancel' ? <p>選択した契約を取り消し状態にします。確定後はレントロールと契約期間の衝突判定から除外され、復元はバックエンドでの手動修正が必要です。続けますか？</p> : categoryOf(selected) === 'termination' ? <p>確認した解約内容を契約データへ反映します。よろしいですか？</p> : <p>入力内容で契約レコードを作成し、対応依頼を完了します。よろしいですか？</p>}<div className="cr-preview-modal-actions"><button onClick={() => setDialog(false)} disabled={working}>戻る</button><button className="cr-preview-primary" onClick={() => void confirmSelected()} disabled={working}>{working ? '処理中…' : selected.source_type !== 'desknets' || categoryOf(selected) === 'other' ? '確認して完了' : '確定する'}</button></div></section></div>}
  </div>;
}
