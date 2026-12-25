import { useEffect, useState } from 'react';
import { Field, contractPeriod, date, leaseTermLabel, money, statusLabels, type ContractDetail, type ContractDetailResponse } from './ContractDetailModal';
import { supabase } from './lib/supabase';
import { Dialog } from './components/Dialog';
import './ContractInformationPage.css';
import { annualPeriodLabel, annualStartMonth, annualStartOffset, annualStartYear, type BillingTerms } from './utils/billingDates';

import { ContractUtilityPricesSection } from './ContractUtilityPricesSection';
import { ContractBillingUnitsSection } from './ContractBillingUnitsSection';
import { allProductCategories, normalizeProductCategory, productCategories, type ProductCategory } from './lib/product-categories';

type PropertyOption = {
  propertyId: string;
  propertyName: string;
  shortName: string | null;
};

type ContractListRow = {
  unit_id: string;
  lease_contract_unit_id: string | null;
  unit_code: string;
  unit_name: string | null;
  floor_label: string | null;
  unit_type: string;
  contract_status: string | null;
  contract_start_date: string | null;
  contract_end_date: string | null;
  lease_term_type: 'ordinary' | 'fixed_term' | null;
  tenant_id: string | null;
  tenant_name: string | null;
  monthly_rent_amount: number | null;
  monthly_common_charge_amount: number | null;
  monthly_total_amount: number | null;
};

const today = new Date().toISOString().slice(0, 10);


export function ContractInformationPage({ canEditBillingTerms }: { canEditBillingTerms: boolean }) {
  const [properties, setProperties] = useState<PropertyOption[]>([]);
  const [propertyId, setPropertyId] = useState('');
  const [asOfDate, setAsOfDate] = useState(today);
  const [selectedProductCategories, setSelectedProductCategories] = useState<ProductCategory[]>(allProductCategories);
  const [tenantFilter, setTenantFilter] = useState('');
  const [rows, setRows] = useState<ContractListRow[]>([]);
  const [loadingProperties, setLoadingProperties] = useState(true);
  const [loadingRows, setLoadingRows] = useState(false);
  const [error, setError] = useState('');

  const [selectedLeaseContractUnitId, setSelectedLeaseContractUnitId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ContractDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');

  const [billingTerms, setBillingTerms] = useState<BillingTerms | null>(null);
  const [additionalBillingTerms, setAdditionalBillingTerms] = useState({ prorate_on_move_out: false, garage_certificate_fee_amount: 10000 });
  const [garageFeeDraft, setGarageFeeDraft] = useState('10000');
  const [billingLoading, setBillingLoading] = useState(false);
  const [billingError, setBillingError] = useState('');
  const [savingBillingTerms, setSavingBillingTerms] = useState(false);
  const [billingUnitsEnabled, setBillingUnitsEnabled] = useState(false);
  const [crossBillingDraft, setCrossBillingDraft] = useState(false);
  const [selectedMainContractId, setSelectedMainContractId] = useState('');
  const [mainContractPickerOpen, setMainContractPickerOpen] = useState(false);
  const [mainContractOptions, setMainContractOptions] = useState<Array<{ id: string; label: string }>>([]);
  const [savingMainContract, setSavingMainContract] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const loadProperties = async () => {
      setLoadingProperties(true);
      setError('');
      if (!supabase) {
        setError('Supabaseの接続設定が見つかりません。');
        setLoadingProperties(false);
        return;
      }
      const { data, error: loadError } = await supabase
        .from('asset_master')
        .select('asset_id, asset_name, short_name')
        .eq('is_rent_roll_visible', true)
        .order('asset_code');
      if (cancelled) return;
      if (loadError) {
        setError(`物件の取得に失敗しました: ${loadError.message}`);
        setLoadingProperties(false);
        return;
      }
      const options = ((data ?? []) as Array<{ asset_id: string; asset_name: string; short_name: string | null }>).map((asset) => ({
        propertyId: asset.asset_id,
        propertyName: asset.asset_name,
        shortName: asset.short_name,
      }));
      setProperties(options);
      setPropertyId((current) => current || options[0]?.propertyId || '');
      setLoadingProperties(false);
    };
    void loadProperties();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    setSelectedLeaseContractUnitId(null);
    setTenantFilter('');
    if (!propertyId) {
      setRows([]);
      return;
    }
    let cancelled = false;
    const loadRows = async () => {
      setLoadingRows(true);
      setError('');
      if (!supabase) {
        setError('Supabaseの接続設定が見つかりません。');
        setLoadingRows(false);
        return;
      }
      const { data, error: loadError } = await supabase.rpc('rent_roll_list_with_terms_at_date', {
        p_property_id: propertyId,
        p_as_of_date: asOfDate,
      });
      if (cancelled) return;
      if (loadError) {
        setRows([]);
        setError(`契約一覧の取得に失敗しました: ${loadError.message}`);
      } else {
        setRows(((data ?? []) as ContractListRow[]).filter((row) => row.lease_contract_unit_id));
      }
      setLoadingRows(false);
    };
    void loadRows();
    return () => { cancelled = true; };
  }, [propertyId, asOfDate]);

  const tenantOptions = rows
    .filter((row) => row.tenant_id && row.tenant_name)
    .reduce<Array<{ id: string; name: string }>>((options, row) => {
      if (!options.some((option) => option.id === row.tenant_id)) options.push({ id: row.tenant_id!, name: row.tenant_name! });
      return options;
    }, [])
    .sort((left, right) => left.name.localeCompare(right.name, 'ja'));
  const filteredRows = rows.filter((row) => selectedProductCategories.includes(normalizeProductCategory(row.unit_type)) && (!tenantFilter || row.tenant_id === tenantFilter));

  useEffect(() => {
    if (!selectedLeaseContractUnitId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    const loadDetail = async () => {
      setDetailLoading(true);
      setDetailError('');
      if (!supabase) {
        setDetailError('Supabaseの接続設定が見つかりません。');
        setDetailLoading(false);
        return;
      }
      const { data, error: loadError } = await supabase.rpc('contract_term_detail_for_audit', {
        p_lease_contract_unit_id: selectedLeaseContractUnitId,
        p_as_of_date: asOfDate,
      });
      if (cancelled) return;
      if (loadError) {
        setDetail(null);
        setDetailError(`契約情報を取得できませんでした: ${loadError.message}`);
      } else {
        setDetail(data as ContractDetailResponse);
      }
      setDetailLoading(false);
    };
    void loadDetail();
    return () => { cancelled = true; };
  }, [selectedLeaseContractUnitId, asOfDate]);

  // 請求条件（入金期日・請求期間）は契約が持ちます。請求コードはテナント請求で作成し、契約を乗せます。
  useEffect(() => {
    const leaseContractId = detail?.contract.lease_contract_id;
    if (!leaseContractId) {
      setBillingTerms(null);
      return;
    }
    let cancelled = false;
    const loadBilling = async () => {
      setBillingLoading(true);
      setBillingError('');
      if (!supabase) {
        setBillingError('Supabaseの接続設定が見つかりません。');
        setBillingLoading(false);
        return;
      }
      const { data, error: loadError } = await supabase
        .from('lease_contract')
        .select('due_month_offset, due_day_of_month, due_holiday_adjustment, period_month_offset, is_annual_billing, annual_billing_month, annual_start_offset, recognize_on_invoice, prorate_on_move_out, garage_certificate_fee_amount')
        .eq('lease_contract_id', leaseContractId)
        .maybeSingle();
      if (cancelled) return;
      if (loadError) setBillingError(`請求条件を読み込めませんでした: ${loadError.message}`);
      setBillingTerms((data as BillingTerms | null) ?? null);
      if (data) {
        const fee = Number(data.garage_certificate_fee_amount ?? 10000);
        setAdditionalBillingTerms({ prorate_on_move_out: data.prorate_on_move_out === true, garage_certificate_fee_amount: fee });
        setGarageFeeDraft(String(fee));
      }
      setBillingLoading(false);
    };
    void loadBilling();
    return () => { cancelled = true; };
  }, [detail?.contract.lease_contract_id]);

  useEffect(() => {
    const source = detail?.contract;
    if (!source?.lease_contract_id || !supabase) { setCrossBillingDraft(false); setSelectedMainContractId(''); setMainContractPickerOpen(false); setMainContractOptions([]); return; }
    const client = supabase;
    let cancelled = false;
    const load = async () => {
      const [link, contracts] = await Promise.all([
        client.from('lease_contract_cross_asset_billing').select('main_lease_contract_id').eq('lease_contract_id', source.lease_contract_id).maybeSingle(),
        client.from('lease_contract').select('lease_contract_id,contract_status,lease_contract_unit(lease_start_date,lease_end_date,unit:unit_master(property_id,unit_code,unit_type,is_active))').eq('tenant_id', source.tenant_id),
      ]);
      if (link.error || contracts.error) throw link.error || contracts.error;
      const options: Array<{ id: string; label: string }> = [];
      for (const candidate of contracts.data ?? []) {
        if (candidate.lease_contract_id === source.lease_contract_id) continue;
        if (!['active', 'scheduled'].includes(candidate.contract_status ?? '')) continue;
        const units = candidate.lease_contract_unit as unknown as Array<{ lease_start_date: string | null; lease_end_date: string | null; unit: { property_id: string; unit_code: string; is_active: boolean } | null }>;
        const eligibleUnits = (units ?? []).filter((entry) => entry.unit?.is_active && entry.unit.property_id !== source.property_id
          && (!entry.lease_start_date || entry.lease_start_date <= asOfDate)
          && (!entry.lease_end_date || entry.lease_end_date >= asOfDate));
        if (!eligibleUnits.length) continue;
        const property = properties.find((item) => item.propertyId === eligibleUnits[0].unit!.property_id);
        const unitCodes = [...new Set(eligibleUnits.map((entry) => entry.unit!.unit_code))];
        options.push({ id: candidate.lease_contract_id, label: `${property?.shortName || property?.propertyName || '別ビル'}・${unitCodes.join('・')}` });
      }
      if (!cancelled) { setCrossBillingDraft(Boolean(link.data?.main_lease_contract_id)); setSelectedMainContractId(link.data?.main_lease_contract_id ?? ''); setMainContractPickerOpen(false); setMainContractOptions(options); }
    };
    void load().catch((reason) => { if (!cancelled) setBillingError(reason instanceof Error ? reason.message : '主契約を読み込めませんでした'); });
    return () => { cancelled = true; };
  }, [detail?.contract.lease_contract_id, detail?.contract.tenant_id, detail?.contract.property_id, asOfDate, properties]);

  const updateMainContract = async (id: string) => {
    if (!supabase || !detail?.contract.lease_contract_id || !canEditBillingTerms || savingMainContract) return;
    setSavingMainContract(true); setBillingError('');
    const { error: saveError } = await supabase.rpc('set_lease_contract_cross_asset_billing', {
      p_lease_contract_id: detail.contract.lease_contract_id, p_main_lease_contract_id: id || null,
    });
    setSavingMainContract(false);
    if (saveError) setBillingError(`主契約への請求紐づけを保存できませんでした: ${saveError.message}`);
    else { setCrossBillingDraft(Boolean(id)); setSelectedMainContractId(id); setMainContractPickerOpen(false); }
  };

  const updateBillingTerms = async (patch: Partial<BillingTerms>) => {
    const leaseContractId = detail?.contract.lease_contract_id;
    if (!supabase || !canEditBillingTerms || !billingTerms || !leaseContractId) return;
    const next = { ...billingTerms, ...patch };
    // 年払いに切り替えたときは、請求月（既定は今月）と翌月開始の12か月分を初期値にします。
    if (next.is_annual_billing) {
      next.annual_billing_month = next.annual_billing_month ?? new Date().getMonth() + 1;
      next.annual_start_offset = next.annual_start_offset ?? 1;
    } else {
      next.annual_billing_month = null;
      next.annual_start_offset = null;
    }
    setSavingBillingTerms(true);
    setBillingError('');
    const { error: saveError } = await supabase.rpc('update_lease_contract_billing_terms', {
      p_lease_contract_id: leaseContractId,
      p_due_month_offset: next.due_month_offset,
      p_due_day_of_month: next.due_day_of_month,
      p_due_holiday_adjustment: next.due_holiday_adjustment,
      p_period_month_offset: next.period_month_offset,
      p_is_annual_billing: next.is_annual_billing,
      p_annual_billing_month: next.annual_billing_month,
      p_annual_start_offset: next.annual_start_offset,
    });
    setSavingBillingTerms(false);
    if (saveError) {
      setBillingError(`請求条件を更新できませんでした: ${saveError.message}`);
      return;
    }
    setBillingTerms(next);
  };

  const updateRecognitionTiming = async (enabled: boolean) => {
    const leaseContractId = detail?.contract.lease_contract_id;
    if (!supabase || !canEditBillingTerms || !billingTerms || !leaseContractId) return;
    setSavingBillingTerms(true);
    setBillingError('');
    const { error: saveError } = await supabase.rpc('set_lease_contract_recognize_on_invoice', {
      p_lease_contract_id: leaseContractId, p_recognize_on_invoice: enabled,
    });
    setSavingBillingTerms(false);
    if (saveError) setBillingError(`売上計上設定を更新できませんでした: ${saveError.message}`);
    else setBillingTerms({ ...billingTerms, recognize_on_invoice: enabled });
  };

  const updateAdditionalBillingTerms = async (patch: Partial<typeof additionalBillingTerms>) => {
    const leaseContractId = detail?.contract.lease_contract_id;
    if (!supabase || !canEditBillingTerms || !leaseContractId || savingBillingTerms) return;
    const next = { ...additionalBillingTerms, ...patch };
    setSavingBillingTerms(true); setBillingError('');
    const { error: saveError } = await supabase.rpc('update_lease_contract_additional_billing_terms', {
      p_lease_contract_id: leaseContractId,
      p_prorate_on_move_out: next.prorate_on_move_out,
      p_garage_certificate_fee_amount: next.garage_certificate_fee_amount,
    });
    setSavingBillingTerms(false);
    if (saveError) {
      setBillingError(`請求条件を更新できませんでした: ${saveError.message}`);
      setGarageFeeDraft(String(additionalBillingTerms.garage_certificate_fee_amount));
    }
    else setAdditionalBillingTerms(next);
  };

  const selectedProperty = properties.find((property) => property.propertyId === propertyId);
  const contract = detail?.contract;
  const selectedUnitType = normalizeProductCategory(detail?.contract_units.find((unit) => unit.lease_contract_unit_id === selectedLeaseContractUnitId)?.unit_type ?? contract?.unit_type ?? rows.find((row) => row.lease_contract_unit_id === selectedLeaseContractUnitId)?.unit_type);
  const isParkingContract = selectedUnitType === 'parking' || Boolean(detail?.contract_units.some((unit) => normalizeProductCategory(unit.unit_type) === 'parking'));
  const isParkingOrBicycleContract = selectedUnitType === 'parking' || selectedUnitType === 'bicycle_parking';

  return <section className="contract-information-page">
    <div className="contract-information-heading">
      <div>
        <p className="section-kicker">CONTRACT INFORMATION</p>
        <h2>契約情報</h2>
        <p>物件を選択して契約を確認し、テナント請求の支払期日・請求スパンを確認・設定できます。</p>
      </div>
    </div>

    <div className="contract-information-toolbar">
      <label>基準日
        <input type="date" value={asOfDate} onChange={(event) => setAsOfDate(event.target.value)} />
      </label>
      <label>物件
        <select value={propertyId} onChange={(event) => setPropertyId(event.target.value)} disabled={loadingProperties}>
          {properties.map((property) => <option key={property.propertyId} value={property.propertyId}>{property.shortName || property.propertyName}</option>)}
        </select>
      </label>
      <label>テナント名
        <select value={tenantFilter} onChange={(event) => setTenantFilter(event.target.value)} disabled={!propertyId || loadingRows}>
          <option value="">すべて</option>
          {tenantOptions.map((tenant) => <option key={tenant.id} value={tenant.id}>{tenant.name}</option>)}
        </select>
      </label>
    </div>

    <section className="contract-information-product-filter" aria-label="商品区分">
      <div className="contract-information-product-filter-heading"><div><h3>商品区分</h3><p>表示する商品区分を複数選択できます。</p></div><div className="contract-information-product-filter-actions"><button type="button" onClick={() => setSelectedProductCategories(allProductCategories)}>全選択</button><button type="button" onClick={() => setSelectedProductCategories([])}>全解除</button></div></div>
      <div className="contract-information-product-options">
        {productCategories.map(({ code, label }) => <label key={code} className={selectedProductCategories.includes(code) ? 'selected' : ''}><input type="checkbox" checked={selectedProductCategories.includes(code)} onChange={() => setSelectedProductCategories((current) => current.includes(code) ? current.filter((item) => item !== code) : [...current, code])} /><span>{label}</span></label>)}
      </div>
    </section>

    {error && <p className="contract-information-notice">{error}</p>}
    {!loadingProperties && properties.length === 0 && !error && <p className="contract-information-notice">対象の物件がありません。</p>}

    <div className="contract-information-panel">
      <div className="contract-information-panel-heading"><div><h3>{selectedProperty?.propertyName ?? '物件を選択'}</h3><p>{loadingRows ? '読み込み中…' : `${filteredRows.length} / ${rows.length} 件の契約`}</p></div></div>
      <div className="contract-information-table-wrap">
        <table className="contract-information-table">
          <thead><tr><th>テナント名</th><th>区画</th><th>契約形態</th><th>契約期間</th><th>賃料</th><th>共益費</th><th>月額合計</th></tr></thead>
          <tbody>
            {loadingRows && <tr><td colSpan={7} className="contract-information-empty">契約情報を読み込んでいます。</td></tr>}
            {!loadingRows && filteredRows.length === 0 && <tr><td colSpan={7} className="contract-information-empty">条件に一致する契約はありません。</td></tr>}
            {!loadingRows && filteredRows.map((row) => <tr key={row.lease_contract_unit_id} className={row.lease_contract_unit_id === selectedLeaseContractUnitId ? 'current' : ''} onClick={() => setSelectedLeaseContractUnitId(row.lease_contract_unit_id)}>
              <td><strong>{row.tenant_name || '—'}</strong></td>
              <td>{[row.floor_label, row.unit_name || row.unit_code].filter(Boolean).join(' ')}</td>
              <td>{leaseTermLabel(row.lease_term_type)}</td>
              <td>{contractPeriod(row as unknown as ContractDetail)}</td>
              <td className="numeric">{money(row.monthly_rent_amount)}</td>
              <td className="numeric">{money(row.monthly_common_charge_amount)}</td>
              <td className="numeric">{money(row.monthly_total_amount)}</td>
            </tr>)}
          </tbody>
        </table>
      </div>
    </div>

    {selectedLeaseContractUnitId && <Dialog title="契約詳細" onClose={() => setSelectedLeaseContractUnitId(null)} className="contract-information-dialog">
      <div className="contract-information-dialog-body">
      {detailLoading && <p className="contract-information-empty">契約情報を読み込んでいます。</p>}
      {detailError && <p className="contract-information-notice">{detailError}</p>}
      {!detailLoading && contract && <>
        <div className="contract-information-section-heading"><div><h3>契約詳細</h3><p>{contract.tenant_name}｜{contract.property_name}</p></div></div>
        <div className="contract-detail-grid">
          <Field label="契約名義" value={contract.tenant_name} />
          <Field label="物件" value={contract.property_name} />
          <Field label="区画" value={[contract.floor_label, contract.unit_name || contract.unit_code].filter(Boolean).join(' ') || '—'} />
          <Field label="契約形態" value={leaseTermLabel(contract.lease_term_type)} />
          <Field label="契約期間" value={contractPeriod(contract)} />
          <Field label="賃料" value={money(contract.monthly_rent_amount)} />
          <Field label="共益費" value={money(contract.monthly_common_charge_amount)} />
          <Field label="敷金" value={money(contract.deposit_amount)} />
          <Field label="保証金" value={money(contract.security_deposit_amount)} />
          <Field label="礼金" value={money(contract.key_money_amount)} />
          <Field label="更新料" value={money(contract.renewal_fee_amount)} />
          <Field label="契約状態" value={statusLabels[contract.contract_status] ?? contract.contract_status} />
          <Field label="備考" value={contract.notes || '—'} />
          <Field label="最終更新" value={date(contract.updated_at.slice(0, 10))} />
        </div>

        <div className="contract-information-section-heading"><div><h3>請求条件</h3></div></div>
        <div className="contract-billing-conditions">
        {!canEditBillingTerms && <p className="contract-information-notice muted">編集は総務経理部の担当者のみ行えます。</p>}
        {billingError && <p className="contract-information-notice">{billingError}</p>}
        {billingLoading && <p className="contract-information-empty">読み込み中…</p>}
        {!billingLoading && billingTerms && (() => {
          const terms = billingTerms;
          const disabled = !canEditBillingTerms || savingBillingTerms;
          return <div className="billing-terms-grid">
            <div className="billing-terms-field">
              <span className="billing-terms-label">入金期日</span>
              <div className="billing-terms-controls">
                <select aria-label="入金期日の月" value={terms.due_month_offset} disabled={disabled} onChange={(event) => void updateBillingTerms({ due_month_offset: Number(event.target.value) })}>
                  <option value={0}>当月</option><option value={1}>翌月</option>
                </select>
                <select aria-label="入金期日の日" value={terms.due_day_of_month} disabled={disabled} onChange={(event) => void updateBillingTerms({ due_day_of_month: Number(event.target.value) })}>
                  {Array.from({ length: 31 }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1}日</option>)}
                  <option value={0}>末日</option>
                </select>
                <label>土日祝の場合
                  <select value={terms.due_holiday_adjustment} disabled={disabled} onChange={(event) => void updateBillingTerms({ due_holiday_adjustment: event.target.value as 'previous' | 'next' })}>
                    <option value="previous">前日</option><option value="next">翌日</option>
                  </select>
                </label>
              </div>
            </div>
            <div className="billing-terms-field">
              <span className="billing-terms-label">請求期間</span>
              <div className="billing-terms-controls">
                <select aria-label="請求期間" value={terms.period_month_offset} disabled={disabled || terms.is_annual_billing} onChange={(event) => void updateBillingTerms({ period_month_offset: Number(event.target.value) })}>
                  <option value={-1}>前月分</option><option value={0}>当月分</option><option value={1}>翌月分</option>
                </select>
                <label className="billing-terms-check"><input type="checkbox" checked={terms.is_annual_billing} disabled={disabled} onChange={(event) => void updateBillingTerms({ is_annual_billing: event.target.checked })} />年払い</label>
                {terms.is_annual_billing && <>
                  <label>請求月
                    <select value={terms.annual_billing_month ?? ''} disabled={disabled} onChange={(event) => void updateBillingTerms({ annual_billing_month: Number(event.target.value) })}>
                      {Array.from({ length: 12 }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1}月</option>)}
                    </select>
                  </label>
                  <label>開始年
                    <select aria-label="年払いの開始年" value={annualStartYear(terms.annual_billing_month ?? new Date().getMonth() + 1, terms.annual_start_offset ?? 1)} disabled={disabled} onChange={(event) => { const billingMonth = terms.annual_billing_month ?? new Date().getMonth() + 1; void updateBillingTerms({ annual_start_offset: annualStartOffset(billingMonth, Number(event.target.value), annualStartMonth(billingMonth, terms.annual_start_offset ?? 1)) }); }}>
                      <option value={-1}>前年</option><option value={0}>当年</option><option value={1}>翌年</option>
                    </select>
                  </label>
                  <label>開始月
                    <select aria-label="年払いの開始月" value={annualStartMonth(terms.annual_billing_month ?? new Date().getMonth() + 1, terms.annual_start_offset ?? 1)} disabled={disabled} onChange={(event) => { const billingMonth = terms.annual_billing_month ?? new Date().getMonth() + 1; void updateBillingTerms({ annual_start_offset: annualStartOffset(billingMonth, annualStartYear(billingMonth, terms.annual_start_offset ?? 1), Number(event.target.value)) }); }}>
                      {Array.from({ length: 12 }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1}月</option>)}
                    </select>
                  </label>
                  <span>～{annualPeriodLabel(terms.annual_billing_month ?? new Date().getMonth() + 1, terms.annual_start_offset ?? 1).split('～')[1]}（12か月）</span>
                </>}
              </div>
            </div>
            <div className="billing-terms-field">
              <label className="billing-terms-label" htmlFor="move-out-proration">解約月の日割り</label>
              <select id="move-out-proration" value={additionalBillingTerms.prorate_on_move_out ? 'yes' : 'no'} disabled={disabled} onChange={(event) => void updateAdditionalBillingTerms({ prorate_on_move_out: event.target.value === 'yes' })}>
                <option value="no">しない</option><option value="yes">する</option>
              </select>
            </div>
            <div className="billing-terms-field">
              <span className="billing-terms-label">売上計上</span>
              <label className="billing-terms-check"><input type="checkbox" checked={terms.recognize_on_invoice === true} disabled={disabled} onChange={(event) => void updateRecognitionTiming(event.target.checked)} />請求月に一括で売上計上する</label>
            </div>
            {isParkingContract && <div className="billing-terms-field">
              <label className="billing-terms-label" htmlFor="garage-certificate-fee">車庫証明発行手数料（税抜）</label>
              <div className="billing-terms-controls"><input id="garage-certificate-fee" type="number" min="0" step="1" value={garageFeeDraft} disabled={disabled} onChange={(event) => setGarageFeeDraft(event.target.value)} onBlur={() => { const fee = Number(garageFeeDraft); if (!garageFeeDraft || !Number.isFinite(fee) || fee < 0) { setBillingError('車庫証明発行手数料は0円以上の金額を入力してください。'); setGarageFeeDraft(String(additionalBillingTerms.garage_certificate_fee_amount)); return; } if (fee !== additionalBillingTerms.garage_certificate_fee_amount) void updateAdditionalBillingTerms({ garage_certificate_fee_amount: fee }); }} />円</div>
            </div>}
          </div>;
        })()}

        <label className="billing-terms-check"><input type="checkbox" checked={crossBillingDraft || mainContractPickerOpen} disabled={!canEditBillingTerms || savingMainContract} onChange={(event) => { if (!event.target.checked) { if (crossBillingDraft) void updateMainContract(''); else setMainContractPickerOpen(false); return; } if (mainContractOptions.length === 1) void updateMainContract(mainContractOptions[0].id); else if (mainContractOptions.length > 1) { setBillingError(''); setMainContractPickerOpen(true); } else setBillingError('紐づけられる他ビルの主契約がありません。'); }} />他ビルの主契約と一緒に請求する</label>
        {(mainContractPickerOpen || crossBillingDraft && mainContractOptions.length > 1) && <label className="billing-terms-main-contract">請求先の主契約<select value={selectedMainContractId} disabled={!canEditBillingTerms || savingMainContract} onChange={(event) => { if (event.target.value) void updateMainContract(event.target.value); }}><option value="">ビル・区画を選択してください</option>{mainContractOptions.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}</select></label>}

        <ContractBillingUnitsSection leaseContractId={contract.lease_contract_id} propertyId={propertyId} canEdit={canEditBillingTerms} showUtilityPrices={!isParkingOrBicycleContract} onEnabledChange={setBillingUnitsEnabled} />
        </div>
        {!isParkingOrBicycleContract && !billingUnitsEnabled && selectedLeaseContractUnitId && propertyId && <ContractUtilityPricesSection leaseContractUnitId={selectedLeaseContractUnitId} propertyId={propertyId} canEdit={canEditBillingTerms} />}
      </>}
      </div>
    </Dialog>}
  </section>;
}
