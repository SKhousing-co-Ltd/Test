import { useEffect, useMemo, useState } from 'react';
import { MainContractEditor } from './MainContractEditor';
import type { ContractDetailResponse } from './ContractDetailModal';
import { supabase } from './lib/supabase';
import './ContractDetailModal.css';

type ContractUnitOption = {
  lease_contract_unit_id: string;
  lease_contract_id: string;
  unit: { unit_code: string; unit_name: string | null; floor_label: string | null; unit_type: string | null } | null;
};

type Props = {
  request: { change_request_id: string; row_version: number; lease_contract_id: string; status: string };
  contractUnits: ContractUnitOption[];
  onSaved: () => Promise<void>;
};

function localDateString(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function ChangeRequestContractEditCard({ request, contractUnits, onSaved }: Props) {
  const eligibleUnits = useMemo(() => contractUnits.filter((item) =>
    item.lease_contract_id === request.lease_contract_id && item.unit?.unit_type !== 'parking',
  ), [contractUnits, request.lease_contract_id]);
  const [unitId, setUnitId] = useState('');
  const [detail, setDetail] = useState<ContractDetailResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(true);
  const editable = ['open', 'in_review', 'on_hold'].includes(request.status);

  useEffect(() => {
    setUnitId((current) => eligibleUnits.some((item) => item.lease_contract_unit_id === current)
      ? current
      : eligibleUnits[0]?.lease_contract_unit_id ?? '');
  }, [eligibleUnits]);

  useEffect(() => {
    if (!supabase || !unitId) { setDetail(null); return; }
    let cancelled = false;
    setLoading(true);
    setError('');
    void supabase.rpc('contract_term_detail_for_audit', {
      p_lease_contract_unit_id: unitId,
      p_as_of_date: localDateString(),
    }).then(({ data, error: loadError }) => {
      if (cancelled) return;
      setLoading(false);
      if (loadError) { setError(`契約情報を読み込めませんでした: ${loadError.message}`); return; }
      setDetail(data as ContractDetailResponse);
    });
    return () => { cancelled = true; };
  }, [unitId]);

  const unitLabel = (item: ContractUnitOption) => [
    item.unit?.floor_label,
    item.unit?.unit_name || item.unit?.unit_code,
  ].filter(Boolean).join(' ') || '区画未設定';
  const selectedUnit = eligibleUnits.find((item) => item.lease_contract_unit_id === unitId);

  return <article className="cr-preview-card cr-preview-contract-edit-card">
    <h3>契約レコードの確認・変更</h3>
    <p>契約書や確認資料に基づいて契約情報を変更します。変更理由を入力し、変更前後を確認して確定してください。</p>
    {eligibleUnits.length > 1 && <label className="cr-preview-contract-unit-select">変更対象の区画
      <select value={unitId} onChange={(event) => setUnitId(event.target.value)}>
        {eligibleUnits.map((item) => <option key={item.lease_contract_unit_id} value={item.lease_contract_unit_id}>{unitLabel(item)}</option>)}
      </select>
    </label>}
    {!eligibleUnits.length && <p className="cr-preview-empty">この契約に編集可能な主契約区画がありません。</p>}
    {loading && <p className="cr-preview-empty">契約情報を読み込んでいます…</p>}
    {error && <p className="cr-preview-contract-edit-error" role="alert">{error}</p>}
    {!loading && detail && editable && editing && <MainContractEditor
      key={`${request.change_request_id}:${unitId}:${detail.contract.contract_row_version}`}
      contract={detail.contract}
      asOfDate={localDateString()}
      rentTerms={[]}
      onCancel={() => setEditing(false)}
      onApplied={onSaved}
      changeRequest={{ changeRequestId: request.change_request_id, rowVersion: request.row_version }}
    />}
    {!loading && detail && editable && !editing && <div className="cr-preview-contract-edit-summary">
      <p><strong>{detail.contract.tenant_name}</strong>　/　{detail.contract.property_name}　/　{selectedUnit ? unitLabel(selectedUnit) : '区画未設定'}</p>
      <p>契約形態：{detail.contract.lease_term_type === 'ordinary' ? '普通賃貸借' : detail.contract.lease_term_type === 'fixed_term' ? '定期賃貸借' : '未確認'}</p>
      <button type="button" className="secondary-button" onClick={() => setEditing(true)}>契約情報を編集</button>
    </div>}
    {!editable && <p className="cr-preview-empty">この依頼は編集できない状態です。状態を確認してください。</p>}
  </article>;
}
