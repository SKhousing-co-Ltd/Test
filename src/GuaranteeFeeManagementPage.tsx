import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from './lib/supabase';
import { ManagedSpecialBillingSettings } from './ManagedSpecialBillingSettings';
import { initialGuaranteeFee, linkedParkingGross } from './utils/initialGuaranteeFee';
import './AdminDevelopmentPage.css';
import './GuaranteeFeeManagementPage.css';

type ContractUnit = { lease_contract_unit_id: string; lease_contract_id: string; monthly_rent_amount: number | null; unit: { unit_type: string; asset: { asset_id: string; asset_name: string } | null } | null; contract: { tenant_id: string; contract_start_date: string | null; tenant: { tenant_name: string } | null } | null };
type ParkingLink = { lease_contract_id: string; main_lease_contract_id: string | null };
type Code = { property_id: string; tenant_id: string | null; issue_code: string; is_primary: boolean; is_active: boolean };
type Deposit = { lease_contract_unit_id: string; payment_due_date: string | null };
type Fee = { initial_guarantee_fee_id: string; lease_contract_id: string; property_id: string; tenant_id: string; guarantee_company_name: string; rent_gross_amount: number; parking_gross_amount: number; fee_amount: number; payment_due_date: string | null; invoice_record_id: string | null; invoiced_at: string | null; received_at: string | null; received_amount: number | null; payment_to_guarantor_date: string | null; payment_to_guarantor_amount: number | null; code_before: string; code_after: string; switch_approved_at: string | null; switch_declined_at: string | null; code_switched_at: string | null };
const yen = (value: number | null | undefined) => `${Number(value ?? 0).toLocaleString('ja-JP')}円`;
const gross = (net: number) => Math.round(net * 1.1);

export function GuaranteeFeeManagementPage() {
  const [units, setUnits] = useState<ContractUnit[]>([]);
  const [parkingLinks, setParkingLinks] = useState<ParkingLink[]>([]);
  const [codes, setCodes] = useState<Code[]>([]);
  const [deposits, setDeposits] = useState<Deposit[]>([]);
  const [fees, setFees] = useState<Fee[]>([]);
  const [selectedContract, setSelectedContract] = useState('');
  const [company, setCompany] = useState('');
  const [rentGross, setRentGross] = useState('');
  const [parkingGross, setParkingGross] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const load = async () => {
    if (!supabase) return;
    const [unitResult, parkingResult, codeResult, depositResult, feeResult] = await Promise.all([
      supabase.from('lease_contract_unit').select('lease_contract_unit_id,lease_contract_id,monthly_rent_amount,unit:unit_master(unit_type,asset:asset_master!property_id(asset_id,asset_name)),contract:lease_contract(tenant_id,contract_start_date,tenant:tenant_master(tenant_name))'),
      supabase.from('parking_contract_detail').select('lease_contract_id,main_lease_contract_id').not('main_lease_contract_id','is',null),
      supabase.from('billing_code').select('property_id,tenant_id,issue_code,is_primary,is_active').eq('is_primary',true).eq('is_active',true),
      supabase.from('tenant_deposit_management').select('lease_contract_unit_id,payment_due_date'),
      supabase.from('initial_guarantee_fee_management').select('*').order('created_at',{ ascending:false }),
    ]);
    const failed = [unitResult,parkingResult,codeResult,depositResult,feeResult].find((result) => result.error);
    if (failed?.error) { setError(`管理表を読み込めませんでした: ${failed.error.message}`); return; }
    setUnits((unitResult.data ?? []) as unknown as ContractUnit[]);
    setParkingLinks((parkingResult.data ?? []) as ParkingLink[]);
    setCodes((codeResult.data ?? []) as Code[]);
    setDeposits((depositResult.data ?? []) as Deposit[]);
    setFees((feeResult.data ?? []) as Fee[]);
    setError('');
  };
  useEffect(() => { void load(); }, []);
  const officeContracts = useMemo(() => [...new Set(units.filter((row) => row.unit?.unit_type === 'office').map((row) => row.lease_contract_id))].filter((id) => !fees.some((fee) => fee.lease_contract_id === id)), [units,fees]);
  const selectedUnits = units.filter((row) => row.lease_contract_id === selectedContract && row.unit?.unit_type === 'office');
  const selected = selectedUnits[0];
  const selectedCode = codes.find((code) => code.property_id === selected?.unit?.asset?.asset_id && code.tenant_id === selected?.contract?.tenant_id);
  const suggest = (id: string) => {
    const office = units.filter((row) => row.lease_contract_id === id && row.unit?.unit_type === 'office');
    setSelectedContract(id);
    setRentGross(String(gross(office.reduce((sum,row) => sum + Number(row.monthly_rent_amount ?? 0),0))));
    setParkingGross(String(linkedParkingGross(id,parkingLinks,units)));
    setDueDate(deposits.find((item) => office.some((row) => row.lease_contract_unit_id === item.lease_contract_unit_id))?.payment_due_date ?? '');
  };
  const add = async () => {
    if (!supabase || !selected?.contract || !selected.unit?.asset || !selectedCode) { setError('契約と請求コードを選択してください。'); return; }
    if (!dueDate) { setError('敷金と同じ請求期日を入力してください。'); return; }
    try { if (initialGuaranteeFee(Number(rentGross),Number(parkingGross)) <= 0) throw new Error('賃料と駐車場料金を確認してください。'); }
    catch (reason) { setError(reason instanceof Error ? reason.message : '金額を確認してください。'); return; }
    setBusy(true); setError(''); setNotice('');
    const { error: saveError } = await supabase.from('initial_guarantee_fee_management').insert({ lease_contract_id:selectedContract, property_id:selected.unit.asset.asset_id, tenant_id:selected.contract.tenant_id, guarantee_company_name:company.trim(), rent_gross_amount:Number(rentGross), parking_gross_amount:Number(parkingGross), payment_due_date:dueDate, code_before:selectedCode.issue_code });
    setBusy(false);
    if (saveError) setError(`登録できませんでした: ${saveError.message}`);
    else { setNotice('保証委託料を登録しました。'); setSelectedContract(''); setCompany(''); await load(); }
  };
  const update = async (fee: Fee, patch: Partial<Fee>, message: string) => {
    if (!supabase) return;
    setBusy(true); setError(''); setNotice('');
    const { error: saveError } = await supabase.from('initial_guarantee_fee_management').update(patch).eq('initial_guarantee_fee_id',fee.initial_guarantee_fee_id);
    setBusy(false);
    if (saveError) setError(`保存できませんでした: ${saveError.message}`); else { setNotice(message); await load(); }
  };
  const switchCode = async (fee: Fee) => {
    if (!supabase || !window.confirm(`${fee.code_before} → ${fee.code_after} に主請求コードを切り替えます。発行済みの請求書は変更されません。よろしいですか？`)) return;
    setBusy(true); setError(''); setNotice('');
    const { error: switchError } = await supabase.rpc('switch_guarantee_tenant_code',{ p_fee_id:fee.initial_guarantee_fee_id,p_after_code:fee.code_after });
    setBusy(false);
    if (switchError) setError(`切り替えできませんでした: ${switchError.message}`); else { setNotice('主請求コードを切り替えました。'); await load(); }
  };
  const declineSwitch = async (fee: Fee) => {
    if (!supabase || !window.confirm('営業部の判断として、テナントコードを切り替えず対応依頼を完了しますか？')) return;
    setBusy(true); setError(''); setNotice('');
    const {error:declineError} = await supabase.rpc('decline_guarantee_tenant_code_switch',{p_fee_id:fee.initial_guarantee_fee_id});
    setBusy(false);
    if (declineError) setError(`判断を保存できませんでした: ${declineError.message}`); else { setNotice('切替不要として対応依頼を完了しました。'); await load(); }
  };
  return <section className="admin-development-page"><header className="admin-console-page-heading"><p className="section-kicker">DEVELOPMENT / GUARANTEE FEES</p><h1>初回保証委託料管理表</h1><p>保証会社利用を稟議で確認し、初回請求、入金、保証会社への支払とコード切替を管理します。</p></header>
    <ManagedSpecialBillingSettings kind="guarantee_fee" />
    {error && <p role="alert" className="deposit-error">{error}</p>}{notice && <p role="status" className="deposit-notice">{notice}</p>}
    <section className="guarantee-registration-settings"><div><h2>保証会社利用契約を登録</h2><p>税込賃料・紐づく駐車場料金の80%を四捨五入して算出します。金額は登録前に確認・修正できます。</p></div><div><label>契約<select value={selectedContract} onChange={(event) => suggest(event.target.value)}><option value="">選択してください</option>{officeContracts.map((id) => { const row=units.find((item) => item.lease_contract_id===id); return <option key={id} value={id}>{row?.unit?.asset?.asset_name} / {row?.contract?.tenant?.tenant_name} / {row?.contract?.contract_start_date}</option>; })}</select></label><label>保証会社<input value={company} onChange={(event) => setCompany(event.target.value)} /></label><label>税込貸室賃料<input type="number" min="0" value={rentGross} onChange={(event) => setRentGross(event.target.value)} /></label><label>税込駐車場料金<input type="number" min="0" value={parkingGross} onChange={(event) => setParkingGross(event.target.value)} /></label><label>敷金と同じ請求期日<input type="date" value={dueDate} onChange={(event) => setDueDate(event.target.value)} /></label><strong>初回保証委託料 {yen(Math.round(((Number(rentGross)||0)+(Number(parkingGross)||0))*0.8))}</strong><button type="button" disabled={busy||!selectedContract} onClick={() => void add()}>管理表に登録</button></div></section>
    <div className="deposit-table-scroll"><table className="deposit-table"><thead><tr><th>ビル・テナント</th><th>保証会社</th><th>保証委託料</th><th>請求・入金</th><th>保証会社への支払</th><th>切替前／後コード</th><th>営業部の判断</th></tr></thead><tbody>{fees.map((fee) => { const row=units.find((item) => item.lease_contract_id===fee.lease_contract_id); return <tr key={fee.initial_guarantee_fee_id}><td>{row?.unit?.asset?.asset_name ?? '—'}<br />{row?.contract?.tenant?.tenant_name ?? '—'}</td><td>{fee.guarantee_company_name || '—'}</td><td>{yen(fee.fee_amount)}<small>賃料 {yen(fee.rent_gross_amount)} / 駐車場 {yen(fee.parking_gross_amount)}</small></td><td>{fee.invoiced_at ? '請求済み' : fee.invoice_record_id ? '請求書作成済み' : '請求待ち'}<br />{fee.received_at ? `入金済み ${fee.received_at}` : '入金未確認'}</td><td><input type="date" aria-label="保証会社支払日" defaultValue={fee.payment_to_guarantor_date ?? ''} id={`pay-date-${fee.initial_guarantee_fee_id}`} /><input type="number" min="0" aria-label="保証会社支払金額" defaultValue={fee.payment_to_guarantor_amount ?? ''} id={`pay-amount-${fee.initial_guarantee_fee_id}`} /><button type="button" disabled={busy} onClick={() => { const date=(document.getElementById(`pay-date-${fee.initial_guarantee_fee_id}`) as HTMLInputElement).value; const amount=(document.getElementById(`pay-amount-${fee.initial_guarantee_fee_id}`) as HTMLInputElement).value; if (!date||!amount) { setError('支払日と金額を入力してください。'); return; } void update(fee,{ payment_to_guarantor_date:date,payment_to_guarantor_amount:Number(amount) },'保証会社への支払を記録しました。'); }}>支払を記録</button></td><td>{fee.code_before} → <input aria-label="切替後コード" defaultValue={fee.code_after} disabled={Boolean(fee.switch_approved_at)} onBlur={(event) => { if (event.target.value !== fee.code_after) void update(fee,{ code_after:event.target.value.trim() },'切替後コードを保存しました。'); }} /></td><td>{fee.code_switched_at ? '切替済み' : fee.switch_declined_at ? '切替不要' : <><button type="button" disabled={busy||Boolean(fee.switch_approved_at)||!fee.code_after} onClick={() => void update(fee,{ switch_approved_at:new Date().toISOString() },'営業部の切替可を記録しました。')}>{fee.switch_approved_at ? '切替可' : '切替可と判断'}</button><button type="button" disabled={busy||!fee.switch_approved_at||!fee.code_after} onClick={() => void switchCode(fee)}>コードを切替</button><button type="button" disabled={busy||Boolean(fee.switch_approved_at)} onClick={() => void declineSwitch(fee)}>切替不要と判断</button></>}</td></tr>; })}{!fees.length && <tr><td colSpan={7}>登録はありません。</td></tr>}</tbody></table></div><Link to="/admin/development">開発中の機能へ戻る</Link></section>;
}
