import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Dialog } from './components/Dialog';
import { MainContractEditor } from './MainContractEditor';
import { ParkingDetailModal } from './ParkingDetailModal';
import type { ParkingCurrentRow } from './ParkingPage';
import type { ContractCapabilities } from './lib/contract-capabilities';
import { productCategoryLabel, normalizeProductCategory } from './lib/product-categories';
import { supabase } from './lib/supabase';
import './ContractDetailModal.css';

export type ContractDetail = {
  lease_contract_id: string;
  lease_contract_unit_id: string;
  contract_row_version: number;
  contract_unit_row_version: number;
  tenant_id: string;
  tenant_name: string;
  external_tenant_code: string | null;
  property_id: string;
  property_name: string;
  unit_id: string;
  unit_code: string;
  unit_name: string | null;
  floor_label: string | null;
  unit_type: string;
  unit_row_version: number;
  contract_status: string;
  contract_type: string | null;
  lease_term_type: 'ordinary' | 'fixed_term' | null;
  contract_start_date: string | null;
  contract_end_date: string | null;
  renewal_due_date: string | null;
  actual_end_date: string | null;
  renewed_from_contract_id: string | null;
  lease_start_date: string | null;
  lease_end_date: string | null;
  leased_area_sqm: number | null;
  monthly_rent_amount: number | null;
  monthly_common_charge_amount: number | null;
  monthly_total_amount: number | null;
  deposit_amount: number | null;
  security_deposit_amount: number | null;
  key_money_amount: number | null;
  renewal_fee_amount: number | null;
  renewal_terms: string | null;
  payment_terms: string | null;
  notes: string | null;
  source_system: string | null;
  source_record_key: string | null;
  updated_at: string;
};

export type ContractUnit = {
  lease_contract_unit_id: string;
  row_version: number;
  unit_id: string;
  unit_code: string;
  unit_name: string | null;
  floor_label: string | null;
  unit_type: string;
  leased_area_sqm: number | null;
  monthly_rent_amount: number | null;
  monthly_common_charge_amount: number | null;
  monthly_total_amount: number | null;
  lease_start_date: string | null;
  lease_end_date: string | null;
};

export type LeaseContractUnitTerm = {
  lease_contract_unit_term_id: string;
  lease_contract_amendment_id: string | null;
  effective_from: string;
  effective_to: string | null;
  monthly_rent_amount: number | null;
  monthly_common_charge_amount: number | null;
  deposit_amount: number | null;
  security_deposit_amount: number | null;
  key_money_amount: number | null;
  renewal_fee_amount: number | null;
};

type RentChangeLog = {
  lease_contract_unit_rent_change_log_id: string;
  effective_from: string;
  change_action: 'scheduled' | 'revised' | 'cancelled';
  before_values: {
    monthly_rent_amount?: number | null;
    monthly_common_charge_amount?: number | null;
    deposit_amount?: number | null;
    security_deposit_amount?: number | null;
    key_money_amount?: number | null;
    renewal_fee_amount?: number | null;
  } | null;
  after_values: {
    monthly_rent_amount?: number | null;
    monthly_common_charge_amount?: number | null;
    deposit_amount?: number | null;
    security_deposit_amount?: number | null;
    key_money_amount?: number | null;
    renewal_fee_amount?: number | null;
  } | null;
  reason: string;
  changed_at: string;
};

type ParkingFeeTerm = {
  parking_fee_history_id: string;
  parking_scope: 'internal' | 'external';
  main_lease_contract_unit_id: string | null;
  monthly_parking_fee: number;
  effective_from: string;
  effective_to: string | null;
};

type RelatedContract = {
  lease_contract_unit_id: string;
  lease_contract_id: string;
  contract_status: string;
  lease_start_date: string | null;
  lease_end_date: string | null;
  unit_id: string;
  unit_code: string;
  unit_name: string | null;
  floor_label?: string | null;
  unit_type?: string | null;
  space_number: string | null;
  parking_scope: 'internal' | 'external' | null;
  monthly_parking_fee?: number | null;
  monthly_amount?: number | null;
  monthly_common_charge_amount?: number | null;
  effective_from?: string | null;
  effective_to?: string | null;
  relationship_source: 'fee_history' | 'contract_header' | 'contract_relation' | 'tenant_property_candidate';
  relationship_direction?: 'main' | 'related';
};

type LinkedApproval = {
  appsuite_record_id: string;
  app_id: string;
  data_id: string;
  ringi_number: string | null;
  workflow_type: string | null;
  processing_type: string | null;
  approval_status: string | null;
  source_updated_at: string | null;
  confirmed_at: string | null;
  target_label: string;
};

type ContractUnitMergeCandidate = {
  lease_contract_unit_id: string;
  source_lease_contract_id: string;
  unit_code: string;
  unit_name: string | null;
  floor_label: string | null;
  unit_type: string;
  lease_start_date: string | null;
  lease_end_date: string | null;
  contract_start_date: string | null;
  contract_end_date: string | null;
};

export type ContractDetailResponse = {
  as_of_date: string;
  contract: ContractDetail;
  contract_units: ContractUnit[];
  related_contracts: RelatedContract[];
  related_parking_contracts: RelatedContract[];
  parking_candidates: RelatedContract[];
};

type ContractDetailModalProps = {
  leaseContractUnitId: string;
  asOfDate: string;
  capabilities: ContractCapabilities;
  onClose: () => void;
  onChanged?: () => void;
};

const currency = new Intl.NumberFormat('ja-JP', { style: 'currency', currency: 'JPY', maximumFractionDigits: 0 });
const number = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 2 });
export const statusLabels: Record<string, string> = {
  draft: '下書き', active: '契約中', scheduled: '解約予定', terminated: '終了', expired: '満了', cancelled: '取り消し',
};

export function date(value: string | null): string {
  return value || '—';
}

function displayDate(value: string | null): string {
  return value ? new Date(`${value}T00:00:00`).toLocaleDateString('ja-JP') : '無期限';
}

export function money(value: number | null | undefined): string {
  return value == null ? '—' : currency.format(Number(value));
}

function rentChangeSummary(values: RentChangeLog['before_values']): string {
  if (!values) return '—';
  const fields: Array<[keyof NonNullable<RentChangeLog['before_values']>, string]> = [
    ['monthly_rent_amount', '賃料'],
    ['monthly_common_charge_amount', '共益費'],
    ['deposit_amount', '敷金'],
    ['security_deposit_amount', '保証金'],
    ['key_money_amount', '礼金'],
    ['renewal_fee_amount', '更新料'],
  ];
  return fields
    .filter(([key]) => Object.prototype.hasOwnProperty.call(values, key))
    .map(([key, label]) => `${label} ${money(values[key])}`)
    .join(' / ') || '—';
}

function approvalTypeLabel(processingType: string | null, workflowType: string | null): string {
  const labels: Record<string, string> = {
    contract_create: '新規契約',
    contract_update: '契約変更',
    contract_terminate: '解約',
    approval_cancel: '稟議取消',
  };
  return (processingType && labels[processingType]) || workflowType || '—';
}

function isParkingFeeUnitType(value: string): boolean {
  return value === 'parking' || value === 'bicycle_parking';
}

export function leaseTermLabel(value: ContractDetail['lease_term_type']): string {
  return value === 'ordinary' ? '普通賃貸借' : value === 'fixed_term' ? '定期賃貸借' : '未確認';
}

export function contractPeriod(contract: ContractDetail): string {
  if (contract.lease_term_type === 'ordinary') return `${date(contract.contract_start_date)} ～ ${contract.contract_end_date ? date(contract.contract_end_date) : '無期限'}`;
  if (contract.lease_term_type === 'fixed_term') return `${date(contract.contract_start_date)} ～ ${date(contract.contract_end_date)}`;
  return `${date(contract.contract_start_date)} ～ ${date(contract.contract_end_date)}（形態未確認）`;
}

export function Field({ label, value }: { label: string; value: string }) {
  return <div className="contract-detail-field"><span>{label}</span><strong>{value}</strong></div>;
}

const appsuiteRecordUrl = (appId: string, dataId: string) =>
  `https://sk-housing.dn-cloud.com/cgi-bin/dneo/appsuite.cgi?cmd=cdbbrowse&app_id=${encodeURIComponent(appId)}#view_id=2&id=${encodeURIComponent(dataId)}`;

function openAppsuiteRecord(event: React.MouseEvent<HTMLAnchorElement>, url: string) {
  event.preventDefault();
  const popup = window.open(url, 'desknets-workflow', 'popup,width=1280,height=900,resizable=yes,scrollbars=yes');
  if (!popup) window.open(url, '_blank', 'noopener,noreferrer');
}

function one<T>(value: T | T[] | null): T | null {
  return Array.isArray(value) ? (value[0] ?? null) : value;
}

function RelatedContractRows({ rows, candidate = false, canEditParking }: { rows: RelatedContract[]; candidate?: boolean; canEditParking: boolean }) {
  const navigate = useNavigate();
  const [workingId, setWorkingId] = useState('');
  const openParking = async (row: RelatedContract) => {
    if (!canEditParking || !supabase || row.unit_type !== 'parking') return;
    setWorkingId(row.lease_contract_unit_id);
    if (row.monthly_parking_fee == null) {
      const { error } = await supabase.rpc('enqueue_parking_fee_change_request', {
        p_parking_lease_contract_unit_id: row.lease_contract_unit_id,
        p_import_batch_id: null,
        p_import_row_id: null,
      });
      setWorkingId('');
      if (error) { window.alert(`駐車料対応依頼を作成できませんでした: ${error.message}`); return; }
      navigate(`/change-requests?parking=${row.lease_contract_unit_id}`);
      return;
    }
    setWorkingId('');
    navigate(`/parking?contractUnit=${row.lease_contract_unit_id}`);
  };
  if (rows.length === 0) return <p className="contract-detail-empty">明示的に紐づく契約はありません。</p>;
  return <div className="contract-detail-table-wrap"><table className="contract-detail-table">
    <thead><tr><th>区画・設備</th><th>商品区分</th><th>月額</th><th>契約期間</th><th>関係</th>{canEditParking && <th>操作</th>}</tr></thead>
    <tbody>{rows.map((row) => <tr key={`${row.relationship_source}-${row.lease_contract_unit_id}`}>
      <td><strong>{[row.floor_label, row.space_number || row.unit_name || row.unit_code].filter(Boolean).join(' ')}</strong><small>{row.unit_code}</small></td>
      <td>{productCategoryLabel[normalizeProductCategory(row.unit_type || 'parking')]}</td>
      <td className="numeric">{money(row.unit_type === 'parking' ? row.monthly_parking_fee : row.monthly_amount)}</td>
      <td>{date(row.lease_start_date)} ～ {date(row.lease_end_date)}</td>
      <td>{candidate ? <span className="contract-relation candidate">未確定候補</span> : row.relationship_source === 'fee_history' ? <span className="contract-relation confirmed">料金履歴で確定</span> : row.relationship_source === 'contract_header' ? <span className="contract-relation linked">契約ヘッダーで紐付け</span> : <span className="contract-relation linked">{row.relationship_direction === 'main' ? '主契約' : '明示的な紐付け'}</span>}</td>
      {canEditParking && <td>{row.unit_type === 'parking' ? <button type="button" className="secondary-button compact" disabled={workingId === row.lease_contract_unit_id} onClick={() => void openParking(row)}>{row.monthly_parking_fee == null ? '駐車料を登録' : '駐車場台帳で編集'}</button> : '—'}</td>}
    </tr>)}</tbody>
  </table></div>;
}

export function ContractDetailModal({ leaseContractUnitId, asOfDate, capabilities, onClose, onChanged }: ContractDetailModalProps) {
  const navigate = useNavigate();
  const [detail, setDetail] = useState<ContractDetailResponse | null>(null);
  const [rentTerms, setRentTerms] = useState<LeaseContractUnitTerm[]>([]);
  const [parkingFeeTerms, setParkingFeeTerms] = useState<ParkingFeeTerm[]>([]);
  const [rentChangeLogs, setRentChangeLogs] = useState<RentChangeLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [approvalError, setApprovalError] = useState('');
  const [linkedApprovals, setLinkedApprovals] = useState<LinkedApproval[]>([]);
  const [editing, setEditing] = useState(false);
  const [parkingEditorRow, setParkingEditorRow] = useState<ParkingCurrentRow | null>(null);
  const [parkingEditorLoading, setParkingEditorLoading] = useState(false);
  const [mergeCandidates, setMergeCandidates] = useState<ContractUnitMergeCandidate[]>([]);
  const [mergeLoading, setMergeLoading] = useState(false);
  const [mergingId, setMergingId] = useState('');

  const load = useCallback(async (cancelled: () => boolean = () => false) => {
      setLoading(true);
      setError('');
      setApprovalError('');
      if (!supabase || !capabilities.canViewContract) {
        setError('契約情報を閲覧する権限がありません。');
        setLoading(false);
        return;
      }
      const { data, error: loadError } = await supabase.rpc('contract_term_detail_for_audit', {
        p_lease_contract_unit_id: leaseContractUnitId,
        p_as_of_date: asOfDate,
      });
      if (cancelled()) return;
      if (loadError) {
        setError(`契約情報を取得できませんでした: ${loadError.message}`);
      } else {
        setDetail(data as ContractDetailResponse);
        const [termResult, changeLogResult] = await Promise.all([
          supabase.from('lease_contract_unit_term')
            .select('lease_contract_unit_term_id, lease_contract_amendment_id, effective_from, effective_to, monthly_rent_amount, monthly_common_charge_amount, deposit_amount, security_deposit_amount, key_money_amount, renewal_fee_amount')
            .eq('lease_contract_unit_id', leaseContractUnitId)
            .order('effective_from'),
          supabase.from('lease_contract_unit_rent_change_log')
            .select('lease_contract_unit_rent_change_log_id, effective_from, change_action, before_values, after_values, reason, changed_at')
            .eq('lease_contract_unit_id', leaseContractUnitId)
            .order('changed_at', { ascending: false })
            .limit(30),
        ]);
        if (cancelled()) return;
        if (termResult.error) setError(`賃料履歴を取得できませんでした: ${termResult.error.message}`);
        else setRentTerms((termResult.data ?? []) as LeaseContractUnitTerm[]);
        if (isParkingFeeUnitType((data as ContractDetailResponse).contract.unit_type)) {
          const { data: feeRows, error: feeError } = await supabase.from('parking_fee_history')
            .select('parking_fee_history_id, parking_scope, main_lease_contract_unit_id, monthly_parking_fee, effective_from, effective_to')
            .eq('parking_lease_contract_unit_id', leaseContractUnitId)
            .order('effective_from');
          if (cancelled()) return;
          if (feeError) setError(`駐車料履歴を取得できませんでした: ${feeError.message}`);
          else setParkingFeeTerms((feeRows ?? []) as ParkingFeeTerm[]);
        } else setParkingFeeTerms([]);
        if (changeLogResult.error) setError(`賃料変更履歴を取得できませんでした: ${changeLogResult.error.message}`);
        else setRentChangeLogs((changeLogResult.data ?? []) as RentChangeLog[]);
        const loadedDetail = data as ContractDetailResponse;
        const contractId = loadedDetail.contract.lease_contract_id;
        if ((isParkingFeeUnitType(loadedDetail.contract.unit_type) && capabilities.canEditParkingContract) || (!isParkingFeeUnitType(loadedDetail.contract.unit_type) && capabilities.canEditContract)) {
          const { data: mergeRows, error: mergeError } = await supabase.rpc('list_contract_unit_merge_candidates', { p_target_lease_contract_id: contractId });
          if (!mergeError) setMergeCandidates((mergeRows ?? []) as ContractUnitMergeCandidate[]);
        } else setMergeCandidates([]);
        const relatedContracts = loadedDetail.related_contracts ?? loadedDetail.related_parking_contracts ?? [];
        const relatedContractLabels = new Map(relatedContracts.map((item) => [item.lease_contract_id, `${productCategoryLabel[normalizeProductCategory(item.unit_type || 'parking')]}契約`]));
        const targetContractIds = [...new Set([contractId, ...relatedContracts.map((item) => item.lease_contract_id)])];
        const { data: linkRows, error: linkError } = await supabase
          .from('workflow_contract_link')
          .select('workflow_contract_link_id, lease_contract_id, confirmed_at, appsuite_record:appsuite_record(appsuite_record_id, app_id, data_id, ringi_number, workflow_type, approval_status, source_updated_at)')
          .in('lease_contract_id', targetContractIds)
          .order('confirmed_at', { ascending: false });
        if (cancelled()) return;
        if (linkError) {
          setApprovalError(`紐づいている稟議を取得できませんでした: ${linkError.message}`);
          setLinkedApprovals([]);
        } else {
          const linkedRecords = (linkRows ?? []).map((row) => one(row.appsuite_record) as Omit<LinkedApproval, 'confirmed_at' | 'target_label' | 'processing_type'> | null).filter((record): record is Omit<LinkedApproval, 'confirmed_at' | 'target_label' | 'processing_type'> => Boolean(record));
          const appIds = [...new Set(linkedRecords.map((record) => record.app_id))];
          const { data: appRows } = appIds.length
            ? await supabase.from('appsuite_application').select('app_id, processing_type').in('app_id', appIds)
            : { data: [] };
          const processingTypeByAppId = new Map((appRows ?? []).map((app) => [app.app_id, app.processing_type]));
          const unique = new Map<string, LinkedApproval>();
          for (const row of linkRows ?? []) {
            const record = one(row.appsuite_record) as Omit<LinkedApproval, 'confirmed_at' | 'target_label' | 'processing_type'> | null;
            if (record && !unique.has(record.appsuite_record_id)) unique.set(record.appsuite_record_id, { ...record, processing_type: processingTypeByAppId.get(record.app_id) ?? null, confirmed_at: row.confirmed_at, target_label: row.lease_contract_id === contractId ? 'この契約' : relatedContractLabels.get(row.lease_contract_id) ?? '関連契約' });
          }
          setLinkedApprovals([...unique.values()]);
        }
      }
      setLoading(false);
  }, [asOfDate, capabilities.canEditContract, capabilities.canEditParkingContract, capabilities.canViewContract, leaseContractUnitId]);

  useEffect(() => {
    let cancelled = false;
    void load(() => cancelled);
    return () => { cancelled = true; };
  }, [load]);

  const openParkingEditor = async () => {
    if (!supabase || !detail?.contract) return;
    setParkingEditorLoading(true);
    setError('');
    const { data, error: parkingError } = await supabase.rpc('parking_list_at_date', {
      p_property_id: detail.contract.property_id,
      p_as_of_date: asOfDate,
    });
    setParkingEditorLoading(false);
    if (parkingError) { setError(`駐車場詳細を取得できませんでした: ${parkingError.message}`); return; }
    const parkingRow = ((data ?? []) as unknown as ParkingCurrentRow[])
      .find((row) => row.lease_contract_unit_id === leaseContractUnitId);
    if (!parkingRow) { setError('駐車場台帳に対応する契約区画が見つかりませんでした。'); return; }
    setParkingEditorRow(parkingRow);
  };

  const mergeContractUnit = async (candidate: ContractUnitMergeCandidate) => {
    if (!supabase || !detail?.contract || mergeLoading) return;
    const label = [candidate.floor_label, candidate.unit_name || candidate.unit_code].filter(Boolean).join(' ');
    const action = detail.contract.unit_type === 'parking' ? '同一契約内の増車' : '同一契約区画';
    if (!window.confirm(`${label}を「${detail.contract.tenant_name}」の${action}としてまとめます。区画の料金・契約期間は維持されます。実行しますか？`)) return;
    setMergeLoading(true); setMergingId(candidate.lease_contract_unit_id); setError('');
    const { error: mergeError } = await supabase.rpc('merge_contract_unit_into_contract', {
      p_target_lease_contract_id: detail.contract.lease_contract_id,
      p_source_lease_contract_unit_id: candidate.lease_contract_unit_id,
    });
    setMergeLoading(false); setMergingId('');
    if (mergeError) { setError(`区画を同一契約へまとめられませんでした: ${mergeError.message}`); return; }
    await load(); onChanged?.();
  };

  const contract = detail?.contract;
  const selectedRentTerm = rentTerms.find((term) =>
    term.effective_from <= asOfDate && (!term.effective_to || term.effective_to >= asOfDate),
  );
  const hasRentHistory = rentTerms.length > 0;
  const displayedRent = selectedRentTerm
    ? selectedRentTerm.monthly_rent_amount
    : hasRentHistory ? null : contract?.monthly_rent_amount;
  const displayedCommonCharge = selectedRentTerm
    ? selectedRentTerm.monthly_common_charge_amount
    : hasRentHistory ? null : contract?.monthly_common_charge_amount;
  const displayedDeposit = selectedRentTerm
    ? selectedRentTerm.deposit_amount
    : hasRentHistory ? null : contract?.deposit_amount;
  const displayedSecurityDeposit = selectedRentTerm
    ? selectedRentTerm.security_deposit_amount
    : hasRentHistory ? null : contract?.security_deposit_amount;
  const displayedKeyMoney = selectedRentTerm
    ? selectedRentTerm.key_money_amount
    : hasRentHistory ? null : contract?.key_money_amount;
  const displayedRenewalFee = selectedRentTerm
    ? selectedRentTerm.renewal_fee_amount
    : hasRentHistory ? null : contract?.renewal_fee_amount;
  const isParkingContract = contract ? isParkingFeeUnitType(contract.unit_type) : false;
  const selectedParkingFee = parkingFeeTerms.find((term) =>
    term.effective_from <= asOfDate && (!term.effective_to || term.effective_to >= asOfDate),
  );
  return <Dialog title="契約詳細" onClose={onClose} className="contract-detail-dialog">
    {loading && <p className="contract-detail-loading">契約情報を読み込んでいます。</p>}
    {error && <div className="contract-detail-error"><p>{error}</p><button type="button" className="secondary-button" onClick={onClose}>閉じる</button></div>}
    {!loading && contract && <div className="contract-detail-body">
      {editing ? <MainContractEditor contract={contract} asOfDate={asOfDate} rentTerms={rentTerms} onCancel={() => setEditing(false)} onApplied={async () => { setEditing(false); await load(); onChanged?.(); }} /> : <>
      <section className="contract-detail-summary">
        <header>
          <div><p className="section-kicker">{isParkingContract ? 'PARKING CONTRACT' : 'MAIN CONTRACT'}</p><h3>{contract.tenant_name}</h3><p>{contract.property_name}｜{contract.floor_label || '階未設定'}｜{contract.unit_name || contract.unit_code}</p></div>
          <div className="contract-detail-badges"><span className={`contract-detail-status ${contract.contract_status}`}>{statusLabels[contract.contract_status] ?? contract.contract_status}</span>{capabilities.canEditContract && !isParkingContract && contract.lease_term_type == null && <button type="button" className="secondary-button compact" onClick={() => navigate(`/change-requests-preview?contract=${encodeURIComponent(contract.lease_contract_id)}`)}>形態未確認を対応</button>}{capabilities.canEditContract && !isParkingContract ? <button type="button" className="primary-button compact" onClick={() => setEditing(true)}>契約を編集</button> : capabilities.canEditParkingContract && isParkingContract ? <button type="button" className="primary-button compact" disabled={parkingEditorLoading} onClick={() => void openParkingEditor()}>{parkingEditorLoading ? '読み込み中…' : '駐車場詳細を編集'}</button> : <span className="contract-view-only">閲覧専用</span>}</div>
        </header>
        <div className="contract-detail-grid">
          <Field label="物件" value={contract.property_name} />
          <Field label="区画" value={[contract.floor_label, contract.unit_name || contract.unit_code].filter(Boolean).join(' ') || '—'} />
          <Field label="契約形態" value={leaseTermLabel(contract.lease_term_type)} />
          <Field label="契約期間" value={contractPeriod(contract)} />
          <Field label="次回更新予定日" value={contract.lease_term_type === 'ordinary' ? date(contract.renewal_due_date) : '—'} />
          <Field label="実終了日" value={date(contract.actual_end_date)} />
          <Field label="再契約元" value={contract.renewed_from_contract_id || '—'} />
          <Field label="面積" value={contract.leased_area_sqm == null ? '—' : `${number.format(Number(contract.leased_area_sqm))} ㎡`} />
          <Field label="商品" value={productCategoryLabel[normalizeProductCategory(contract.unit_type)]} />
          {isParkingContract ? <>
            <Field label={`月額駐車料（${displayDate(asOfDate)}現在）`} value={money(selectedParkingFee?.monthly_parking_fee)} />
            <Field label="駐車料区分" value={selectedParkingFee?.parking_scope === 'internal' ? '内部' : selectedParkingFee?.parking_scope === 'external' ? '外部' : '—'} />
            <Field label="駐車料適用期間" value={selectedParkingFee ? `${displayDate(selectedParkingFee.effective_from)} ～ ${displayDate(selectedParkingFee.effective_to)}` : '—'} />
          </> : <>
            <Field label={`賃料（${displayDate(asOfDate)}現在）`} value={money(displayedRent)} />
            <Field label={`共益費（${displayDate(asOfDate)}現在）`} value={money(displayedCommonCharge)} />
            <Field label="月額合計" value={money(Number(displayedRent ?? 0) + Number(displayedCommonCharge ?? 0))} />
          </>}
          <Field label={`敷金（${displayDate(asOfDate)}現在）`} value={money(displayedDeposit)} />
          <Field label={`保証金（${displayDate(asOfDate)}現在）`} value={money(displayedSecurityDeposit)} />
          <Field label={`礼金（${displayDate(asOfDate)}現在）`} value={money(displayedKeyMoney)} />
          <Field label={`更新料（${displayDate(asOfDate)}現在）`} value={money(displayedRenewalFee)} />
          <Field label="支払条件" value={contract.payment_terms || '—'} />
          <Field label="更新条件" value={contract.renewal_terms || '—'} />
          <Field label="契約状態" value={statusLabels[contract.contract_status] ?? contract.contract_status} />
          <Field label="備考" value={contract.notes || '—'} />
          <Field label="最終更新" value={new Date(contract.updated_at).toLocaleString('ja-JP')} />
        </div>
      </section>

      {isParkingContract ? <section className="contract-rent-history">
        <div className="contract-detail-section-heading"><div><h3>駐車料履歴</h3><p>この駐車場・駐輪場契約区画自身に設定された料金です。基準日時点の条件を上に表示しています。</p></div></div>
        {parkingFeeTerms.length === 0 ? <p className="contract-detail-empty">駐車料履歴はありません。</p> : <div className="contract-detail-table-wrap"><table className="contract-detail-table">
          <thead><tr><th>適用期間</th><th>月額駐車料</th><th>内外</th><th>主契約への紐づけ</th></tr></thead>
          <tbody>{parkingFeeTerms.map((term) => <tr key={term.parking_fee_history_id} className={term.effective_from <= asOfDate && (!term.effective_to || term.effective_to >= asOfDate) ? 'current' : ''}>
            <td>{displayDate(term.effective_from)} ～ {displayDate(term.effective_to)}</td>
            <td className="numeric">{money(term.monthly_parking_fee)}</td>
            <td>{term.parking_scope === 'internal' ? '内部' : '外部'}</td>
            <td>{term.parking_scope === 'internal' ? term.main_lease_contract_unit_id ? 'あり' : '未設定' : '対象外'}</td>
          </tr>)}</tbody>
        </table></div>}
      </section> : <section className="contract-rent-history">
        <div className="contract-detail-section-heading"><div><h3>契約条件履歴</h3><p>各行の適用期間に、賃料・共益費・敷金・保証金・礼金・更新料が適用されます。基準日を含む行を強調表示しています。</p></div></div>
        {rentTerms.length === 0 ? <p className="contract-detail-empty">賃料履歴はありません。</p> : <div className="contract-detail-table-wrap"><table className="contract-detail-table">
          <thead><tr><th>適用期間</th><th>月額賃料</th><th>月額共益費</th><th>月額合計</th><th>敷金</th><th>保証金</th><th>礼金</th><th>更新料</th></tr></thead>
          <tbody>{rentTerms.map((term) => <tr key={term.lease_contract_unit_term_id} className={term.effective_from <= asOfDate && (!term.effective_to || term.effective_to >= asOfDate) ? 'current' : ''}>
            <td>{displayDate(term.effective_from)} ～ {displayDate(term.effective_to)}</td>
            <td className="numeric">{money(term.monthly_rent_amount)}</td>
            <td className="numeric">{money(term.monthly_common_charge_amount)}</td>
            <td className="numeric">{money(Number(term.monthly_rent_amount ?? 0) + Number(term.monthly_common_charge_amount ?? 0))}</td>
            <td className="numeric">{money(term.deposit_amount)}</td>
            <td className="numeric">{money(term.security_deposit_amount)}</td>
            <td className="numeric">{money(term.key_money_amount)}</td>
            <td className="numeric">{money(term.renewal_fee_amount)}</td>
          </tr>)}</tbody>
        </table></div>}
        {rentChangeLogs.length > 0 && <div className="contract-rent-change-log"><h4>変更記録</h4><ul>{rentChangeLogs.map((entry) => <li key={entry.lease_contract_unit_rent_change_log_id}>
          <strong>{displayDate(entry.effective_from)}適用・{entry.change_action === 'cancelled' ? '予定取消' : entry.change_action === 'revised' ? '条件修正' : '条件追加'}</strong>
          <span>{rentChangeSummary(entry.before_values)} → {entry.after_values ? rentChangeSummary(entry.after_values) : '取消'}</span>
          <small>{entry.reason}（{new Date(entry.changed_at).toLocaleString('ja-JP')}）</small>
        </li>)}</ul></div>}
      </section>}

      <section>
        <div className="contract-detail-section-heading"><div><h3>紐づいている稟議</h3><p>契約業務フローまたは運用開始前の紐づけ作業で、この契約に関連付けた決裁済み稟議です。</p></div></div>
        {approvalError ? <p className="contract-detail-inline-error">{approvalError}</p> : linkedApprovals.length === 0 ? <p className="contract-detail-empty">紐づいている稟議はありません。</p> : <div className="contract-detail-table-wrap"><table className="contract-detail-table contract-approval-detail-table">
          <thead><tr><th>稟議番号</th><th>対象</th><th>稟議種別</th><th>決裁状況</th><th>稟議更新日</th><th>紐づけ日時</th></tr></thead>
          <tbody>{linkedApprovals.map((approval) => {
            const url = appsuiteRecordUrl(approval.app_id, approval.data_id);
            return <tr key={approval.appsuite_record_id}><td><a href={url} target="_blank" rel="noreferrer" onClick={(event) => openAppsuiteRecord(event, url)}>{approval.ringi_number || approval.data_id}</a><small>AppSuite ID: {approval.data_id}</small></td><td><span className="contract-approval-target">{approval.target_label}</span></td><td>{approvalTypeLabel(approval.processing_type, approval.workflow_type)}</td><td>{approval.approval_status || '—'}</td><td>{approval.source_updated_at ? new Date(approval.source_updated_at).toLocaleString('ja-JP') : '—'}</td><td>{approval.confirmed_at ? new Date(approval.confirmed_at).toLocaleString('ja-JP') : '—'}</td></tr>;
          })}</tbody>
        </table></div>}
      </section>

      {((contract.unit_type === 'parking' && capabilities.canEditParkingContract) || (contract.unit_type !== 'parking' && capabilities.canEditContract)) && mergeCandidates.length > 0 && <section className="contract-detail-candidates">
        <div className="contract-detail-section-heading"><div><h3>{contract.unit_type === 'parking' ? '同一契約へ増車できる車室' : '同一契約へまとめられる区画'}</h3><p>同じテナント・同じ物件で、別の契約レコードになっている{contract.unit_type === 'parking' ? '駐車場契約' : '区画'}です。</p></div></div>
        <div className="contract-detail-table-wrap"><table className="contract-detail-table">
          <thead><tr><th>区画</th><th>種別</th><th>区画利用期間</th><th>別契約の期間</th><th>操作</th></tr></thead>
          <tbody>{mergeCandidates.map((candidate) => <tr key={candidate.lease_contract_unit_id}>
            <td><strong>{[candidate.floor_label, candidate.unit_name || candidate.unit_code].filter(Boolean).join(' ')}</strong><small>{candidate.unit_code}</small></td>
            <td>{productCategoryLabel[normalizeProductCategory(candidate.unit_type)]}</td><td>{date(candidate.lease_start_date)} ～ {date(candidate.lease_end_date)}</td><td>{date(candidate.contract_start_date)} ～ {date(candidate.contract_end_date)}</td>
            <td><button type="button" className="secondary-button compact" disabled={mergeLoading} onClick={() => void mergeContractUnit(candidate)}>{mergingId === candidate.lease_contract_unit_id ? '処理中…' : contract.unit_type === 'parking' ? '同一契約へ増車' : '同一契約へまとめる'}</button></td>
          </tr>)}</tbody>
        </table></div>
      </section>}

      <section>
        <div className="contract-detail-section-heading"><div><h3>同一契約の区画</h3><p>契約ヘッダーではなく、契約区画ID単位で表示しています。</p></div></div>
        <div className="contract-detail-table-wrap"><table className="contract-detail-table">
          <thead><tr><th>区画</th><th>種別</th><th>面積</th><th>賃料</th><th>共益費</th><th>契約期間</th></tr></thead>
          <tbody>{detail.contract_units.map((unit) => <tr key={unit.lease_contract_unit_id} className={unit.lease_contract_unit_id === leaseContractUnitId ? 'current' : ''}>
            <td><strong>{[unit.floor_label, unit.unit_name || unit.unit_code].filter(Boolean).join(' ')}</strong><small>{unit.unit_code}</small></td><td>{unit.unit_type}</td>
            <td className="numeric">{unit.leased_area_sqm == null ? '—' : number.format(Number(unit.leased_area_sqm))}</td><td className="numeric">{money(unit.lease_contract_unit_id === leaseContractUnitId && selectedRentTerm ? selectedRentTerm.monthly_rent_amount : unit.monthly_rent_amount)}</td><td className="numeric">{money(unit.lease_contract_unit_id === leaseContractUnitId && selectedRentTerm ? selectedRentTerm.monthly_common_charge_amount : unit.monthly_common_charge_amount)}</td><td>{date(unit.lease_start_date)} ～ {date(unit.lease_end_date)}</td>
          </tr>)}</tbody>
        </table></div>
      </section>

      <section>
        <div className="contract-detail-section-heading"><div><h3>明示的に紐づく契約</h3><p>駐車場・駐輪場・看板・アンテナ・その他を含む、主契約と関連付けた契約です。</p></div></div>
        <RelatedContractRows rows={detail.related_contracts ?? detail.related_parking_contracts ?? []} canEditParking={capabilities.canEditParkingContract} />
      </section>

      {detail.parking_candidates.length > 0 && <section className="contract-detail-candidates">
        <div className="contract-detail-section-heading"><div><h3>同一テナント・同一物件の未紐付け候補</h3><p>名称一致だけでは関連契約と確定しません。確認対象として分離表示しています。</p></div></div>
        <RelatedContractRows rows={detail.parking_candidates.map((item) => ({ ...item, unit_type: item.unit_type || 'parking' }))} candidate canEditParking={capabilities.canEditParkingContract} />
      </section>}
      </>}
    </div>}
    {parkingEditorRow && <ParkingDetailModal row={parkingEditorRow} canManage={capabilities.canEditParkingContract} onClose={() => setParkingEditorRow(null)} onSaved={async () => { setParkingEditorRow(null); await load(); onChanged?.(); }} />}
  </Dialog>;
}
