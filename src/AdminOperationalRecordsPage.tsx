import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from './lib/supabase';
import { ManagedSpecialBillingSettings } from './ManagedSpecialBillingSettings';
import './AdminOperationalRecordsPage.css';

type Kind = 'garage' | 'card';
type Row = Record<string, string | number | null> & { id: string };
type Price = { building_name: string; issue_unit_price: number | null; cancellation_unit_price: number | null };
type GarageAsset = { asset_id: string; asset_name: string; short_name: string | null };
type GarageContract = { lease_contract_id: string; unit_id: string; parking_type_name: string; space_number: string; tenant_name: string; vehicle_information: string; fee: number };
type GarageItem = { id: string; contractKey: string; vehicle_information: string; quantity: string };
type GarageDraft = { issued_on: string; asset_id: string; contact_name: string; phone_number: string; notes: string; items: GarageItem[] };
const emptyGarageItem = (): GarageItem => ({ id: crypto.randomUUID(), contractKey: '', vehicle_information: '', quantity: '1' });
const emptyGarageDraft = (): GarageDraft => ({ issued_on: '', asset_id: '', contact_name: '', phone_number: '', notes: '', items: [emptyGarageItem()] });
const contractKey = (contract: GarageContract) => `${contract.lease_contract_id}:${contract.unit_id}`;
const garageFields = [
  ['issued_on', '発行日', 'date'], ['building_name', 'ビル名', 'text'], ['tenant_name', 'テナント名', 'text'],
  ['contact_name', '先方担当者', 'text'], ['parking_number', '枠番号', 'text'], ['vehicle_information', '車両情報', 'text'],
  ['phone_number', '電話番号', 'tel'], ['quantity', '部数', 'number'], ['billing_amount', '請求金額（税抜）', 'text'], ['notes', '備考', 'text'],
] as const;
const cardFields = [
  ['building_name', 'ビル名', 'text'], ['ordered_on', '発注日', 'date'], ['tenant_name', 'テナント名', 'text'],
  ['order_type', '発行・抹消', 'select'], ['quantity', '枚数', 'number'], ['vendor_invoice', 'カード会社よりの請求', 'text'],
  ['tenant_billed_on', 'テナント様への請求日', 'date'], ['notes', '備考', 'text'],
  ['vendor_payment', 'カード会社への支払', 'text'], ['receipt_created', '預り証作成', 'text'], ['receipt_collected', '預り証回収', 'text'],
] as const;
const empty = (kind: Kind) => Object.fromEntries((kind === 'garage' ? garageFields : cardFields).map(([key]) => [key, ''])) as Record<string, string>;

export function AdminOperationalRecordsPage({ kind, userId, userName }: { kind: Kind; userId: string; userName: string }) {
  const garage = kind === 'garage';
  const table = garage ? 'garage_certificate_records' : 'security_card_orders';
  const fields = garage ? garageFields : cardFields;
  const [rows, setRows] = useState<Row[]>([]);
  const [prices, setPrices] = useState<Price[]>([]);
  const [garageAssets, setGarageAssets] = useState<GarageAsset[]>([]);
  const [garageContracts, setGarageContracts] = useState<GarageContract[]>([]);
  const [garageContractsLoading, setGarageContractsLoading] = useState(false);
  const [garageDraft, setGarageDraft] = useState<GarageDraft | null>(null);
  const [draft, setDraft] = useState<Record<string, string> | null>(null);
  const [invoiceId, setInvoiceId] = useState<string | null>(null);
  const [invoiceDate, setInvoiceDate] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const load = async () => {
    if (!supabase) return;
    const [records, priceRows] = await Promise.all([
      supabase.from(table).select('*').order(garage ? 'issued_on' : 'ordered_on', { ascending: false }).limit(500),
      garage ? Promise.resolve({ data: [] as Price[], error: null }) : supabase.from('security_card_prices').select('building_name,issue_unit_price,cancellation_unit_price').order('building_name'),
    ]);
    if (records.error || priceRows.error) setError(records.error?.message ?? priceRows.error?.message ?? '読み込みに失敗しました。');
    else { setRows((records.data ?? []) as Row[]); setPrices((priceRows.data ?? []) as Price[]); setError(''); }
  };
  useEffect(() => { void load(); }, [kind]);
  useEffect(() => {
    if (!garage || !supabase) return;
    void supabase.from('asset_master').select('asset_id,asset_name,short_name').eq('is_parking_ledger_visible', true).order('asset_code').then(({ data, error: loadError }) => {
      if (loadError) setError(`ビルを読み込めませんでした: ${loadError.message}`);
      else setGarageAssets((data ?? []) as GarageAsset[]);
    });
  }, [garage]);
  useEffect(() => {
    if (!garageDraft?.asset_id || !garageDraft.issued_on || !supabase) { setGarageContracts([]); setGarageContractsLoading(false); return; }
    let cancelled = false;
    setGarageContracts([]);
    setGarageContractsLoading(true);
    void (async () => {
      const { data, error: listError } = await supabase.rpc('parking_list_at_date', { p_property_id: garageDraft.asset_id, p_as_of_date: garageDraft.issued_on });
      if (listError) throw listError;
      const rows = (data ?? []) as Array<{ space_status: string; lease_contract_id: string | null; unit_id: string; parking_type_name: string | null; space_number: string; tenant_name: string | null; vehicle_model: string | null; registration_number: string | null; chassis_number: string | null }>;
      const occupiedRows = rows.filter((row) => row.space_status === 'occupied' && row.lease_contract_id);
      const parkingUnits = occupiedRows.length
        ? await supabase.from('unit_master').select('unit_id').eq('unit_type', 'parking').in('unit_id', [...new Set(occupiedRows.map((row) => row.unit_id))])
        : { data: [], error: null };
      if (parkingUnits.error) throw parkingUnits.error;
      const parkingUnitIds = new Set((parkingUnits.data ?? []).map((row) => row.unit_id));
      const occupied = occupiedRows.filter((row) => parkingUnitIds.has(row.unit_id));
      const ids = [...new Set(occupied.map((row) => row.lease_contract_id!))];
      const fees = ids.length ? await supabase.from('lease_contract').select('lease_contract_id,garage_certificate_fee_amount').in('lease_contract_id', ids) : { data: [], error: null };
      if (fees.error) throw fees.error;
      const feeById = new Map((fees.data ?? []).map((row) => [row.lease_contract_id, Number(row.garage_certificate_fee_amount)]));
      if (!cancelled) setGarageContracts(occupied.filter((row) => feeById.has(row.lease_contract_id!)).map((row) => ({ lease_contract_id: row.lease_contract_id!, unit_id: row.unit_id, parking_type_name: row.parking_type_name || '種別未設定', space_number: row.space_number, tenant_name: row.tenant_name || 'テナント名未設定', vehicle_information: [row.vehicle_model, row.registration_number, row.chassis_number].filter(Boolean).join(' / '), fee: feeById.get(row.lease_contract_id!)! })));
    })().catch((reason) => { if (!cancelled) setError(`駐車場契約を読み込めませんでした: ${reason instanceof Error ? reason.message : String(reason)}`); }).finally(() => { if (!cancelled) setGarageContractsLoading(false); });
    return () => { cancelled = true; };
  }, [garageDraft?.asset_id, garageDraft?.issued_on]);
  const selectedPrice = prices.find((price) => price.building_name === draft?.building_name);
  const unitPrice = draft?.order_type === '発行' ? selectedPrice?.issue_unit_price : null;
  const total = unitPrice == null || !draft?.quantity ? null : Number(draft.quantity) * unitPrice;
  const garageTotal = garageDraft?.items.reduce((sum, item) => {
    const contract = garageContracts.find((candidate) => contractKey(candidate) === item.contractKey);
    return sum + (contract ? Number(item.quantity || 0) * contract.fee : 0);
  }, 0) ?? 0;
  const updateGarageItem = (id: string, patch: Partial<GarageItem>) => setGarageDraft((current) => current && ({ ...current, items: current.items.map((item) => item.id === id ? { ...item, ...patch } : item) }));
  const saveGarage = async (event: FormEvent) => {
    event.preventDefault();
    if (!supabase || !garageDraft) return;
    const asset = garageAssets.find((item) => item.asset_id === garageDraft.asset_id);
    const selected = garageDraft.items.map((item) => ({ item, contract: garageContracts.find((candidate) => contractKey(candidate) === item.contractKey) }));
    if (!asset || !garageDraft.issued_on || !garageDraft.contact_name.trim() || !garageDraft.phone_number.trim()) { setError('発行日、ビル、先方担当者、電話番号を入力してください。'); return; }
    if (!selected.length || selected.some(({ item, contract }) => !contract || !Number.isInteger(Number(item.quantity)) || Number(item.quantity) < 1 || !item.vehicle_information.trim())) { setError('各契約と車両情報、1以上の部数を入力してください。'); return; }
    if (new Set(selected.map(({ item }) => item.contractKey)).size !== selected.length) { setError('同じ駐車場契約は重複して追加できません。'); return; }
    setSaving(true); setError('');
    const batchId = crypto.randomUUID();
    const payload = selected.map(({ item, contract }) => ({
      batch_id: batchId, lease_contract_id: contract!.lease_contract_id, issued_on: garageDraft.issued_on,
      building_name: asset.short_name || asset.asset_name, tenant_name: contract!.tenant_name,
      contact_name: garageDraft.contact_name.trim(), phone_number: garageDraft.phone_number.trim(),
      parking_number: contract!.space_number, vehicle_information: item.vehicle_information.trim(),
      quantity: Number(item.quantity), unit_fee_amount: contract!.fee,
      billing_amount: String(Number(item.quantity) * contract!.fee), notes: garageDraft.notes.trim(),
      invoice_issued_on: null, created_by: userId, person_in_charge: userName,
    }));
    const { error: saveError } = await supabase.from('garage_certificate_records').insert(payload);
    setSaving(false);
    if (saveError) setError(saveError.message); else { setGarageDraft(null); await load(); }
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!supabase || !draft) return;
    if (draft.order_type === '発行' && total == null) { setError('このビルの発行単価を登録してください。'); return; }
    setSaving(true); setError('');
    const { error: saveError } = await supabase.from('security_card_orders').insert({ ...draft, ordered_on: draft.ordered_on || null, tenant_billed_on: draft.tenant_billed_on || null, quantity: Number(draft.quantity), tenant_billing_amount: total, unit_price_at_order: unitPrice ?? null, created_by: userId, person_in_charge: userName });
    setSaving(false);
    if (saveError) setError(saveError.message); else { setDraft(null); await load(); }
  };
  const setIssuedDate = async () => {
    if (!supabase || !invoiceId || !invoiceDate) return;
    setSaving(true);
    const { error: saveError } = await supabase.from(table).update({ invoice_issued_on: invoiceDate }).eq('id', invoiceId);
    setSaving(false);
    if (saveError) setError(saveError.message); else { setInvoiceId(null); await load(); }
  };
  return <section className="admin-development-page operational-page">
    <header className="admin-console-page-heading"><p className="section-kicker">DEVELOPMENT</p><h1>{garage ? '車庫証明発行管理' : 'セキュリティカード発注管理'}</h1><p>{garage ? 'H29 の管理票に沿って発行記録を管理します。' : '発注履歴と物件別の請求単価を管理します。'}</p></header>
    <ManagedSpecialBillingSettings kind={garage ? 'garage_certificate' : 'security_card'} />
    <div className="operational-actions"><Link to="/admin/development">← 開発中の機能</Link><button type="button" onClick={() => { if (garage) setGarageDraft(emptyGarageDraft()); else setDraft(empty(kind)); setError(''); }}>＋ {garage ? '発行記録' : '発注履歴'}を追加</button></div>
    {error && <p className="operational-error" role="alert">{error}</p>}
    {!garage && <details className="operational-prices"><summary>カード料金一覧（税抜）</summary><div className="operational-price-grid">{prices.map((price) => <div key={price.building_name}><strong>{price.building_name}</strong><span>発行 {price.issue_unit_price?.toLocaleString() ?? '未設定'} 円</span><span>抹消 {price.cancellation_unit_price?.toLocaleString() ?? '未設定'} 円</span></div>)}</div></details>}
    <div className="operational-table-wrap"><table><thead><tr><th>担当者</th>{fields.map(([, label]) => <th key={label}>{label}</th>)}{garage ? <th>請求日</th> : <th>テナント請求額（税抜）</th>}</tr></thead><tbody>{rows.map((row) => <tr key={row.id}><td>{row.person_in_charge}</td>{fields.map(([key]) => <td key={key}>{row[key] == null ? '' : String(row[key])}</td>)}<td>{garage ? <>{row.invoice_issued_on || <button type="button" onClick={() => { setInvoiceId(row.id); setInvoiceDate(''); }}>請求日を登録</button>}</> : row.tenant_billing_amount == null ? '—' : `¥${Number(row.tenant_billing_amount).toLocaleString()}`}</td></tr>)}</tbody></table>{rows.length === 0 && !error && <p>登録済みの記録はありません。</p>}</div>
    {garageDraft && <div className="operational-backdrop" onMouseDown={() => !saving && setGarageDraft(null)}><section className="operational-modal operational-garage-modal" role="dialog" aria-modal="true" aria-label="車庫証明の発行記録を追加" onMouseDown={(event) => event.stopPropagation()}><header><h2>車庫証明の発行記録を追加</h2><button type="button" onClick={() => setGarageDraft(null)} aria-label="閉じる">×</button></header><form onSubmit={(event) => void saveGarage(event)}>
      <div className="operational-form-grid"><label>発行日<input type="date" value={garageDraft.issued_on} required onChange={(event) => setGarageDraft({ ...garageDraft, issued_on: event.target.value, items: [emptyGarageItem()] })} /></label><label>ビル名<select value={garageDraft.asset_id} required onChange={(event) => setGarageDraft({ ...garageDraft, asset_id: event.target.value, items: [emptyGarageItem()] })}><option value="">ビルを選択してください</option>{garageAssets.map((asset) => <option key={asset.asset_id} value={asset.asset_id}>{asset.short_name || asset.asset_name}</option>)}</select></label><label>先方担当者<input value={garageDraft.contact_name} required onChange={(event) => setGarageDraft({ ...garageDraft, contact_name: event.target.value })} /></label><label>電話番号<input type="tel" value={garageDraft.phone_number} required onChange={(event) => setGarageDraft({ ...garageDraft, phone_number: event.target.value })} /></label></div>
      <div className="operational-garage-items"><div className="operational-garage-items-heading"><h3>駐車場契約と車両情報</h3><button type="button" onClick={() => setGarageDraft({ ...garageDraft, items: [...garageDraft.items, emptyGarageItem()] })}>＋ 契約を追加</button></div>{garageDraft.items.map((item, index) => { const contract = garageContracts.find((candidate) => contractKey(candidate) === item.contractKey); return <div className="operational-garage-item" key={item.id}><div className="operational-garage-item-title"><strong>契約 {index + 1}</strong>{garageDraft.items.length > 1 && <button type="button" onClick={() => setGarageDraft({ ...garageDraft, items: garageDraft.items.filter((current) => current.id !== item.id) })}>削除</button>}</div><div className="operational-form-grid"><label className="operational-garage-contract">駐車場契約<select value={item.contractKey} required disabled={!garageDraft.asset_id || !garageDraft.issued_on || garageContractsLoading} onChange={(event) => { const selected = garageContracts.find((candidate) => contractKey(candidate) === event.target.value); updateGarageItem(item.id, { contractKey: event.target.value, vehicle_information: selected?.vehicle_information || '' }); }}><option value="">{garageContractsLoading ? '契約を読み込み中…' : garageDraft.asset_id && garageDraft.issued_on ? '契約を選択してください' : '発行日とビルを選択してください'}</option>{[...new Set(garageContracts.map((candidate) => candidate.parking_type_name))].map((type) => <optgroup key={type} label={type}>{garageContracts.filter((candidate) => candidate.parking_type_name === type).map((candidate) => <option key={contractKey(candidate)} value={contractKey(candidate)} disabled={garageDraft.items.some((other) => other.id !== item.id && other.contractKey === contractKey(candidate))}>{candidate.space_number}・{candidate.tenant_name}</option>)}</optgroup>)}</select></label><label>車両情報<input value={item.vehicle_information} required onChange={(event) => updateGarageItem(item.id, { vehicle_information: event.target.value })} /></label><label>部数<input type="number" min="1" step="1" value={item.quantity} required onChange={(event) => updateGarageItem(item.id, { quantity: event.target.value })} /></label><div className="operational-garage-fee">手数料（税抜）<strong>{contract ? `¥${contract.fee.toLocaleString()} × ${item.quantity || '0'}部 = ¥${(contract.fee * Number(item.quantity || 0)).toLocaleString()}` : '契約を選択してください'}</strong></div></div></div>; })}{garageDraft.asset_id && garageDraft.issued_on && !garageContractsLoading && !garageContracts.length && <p>発行日に有効な駐車場契約がありません。</p>}</div>
      <div className="operational-form-grid"><label className="operational-garage-notes">備考<input value={garageDraft.notes} onChange={(event) => setGarageDraft({ ...garageDraft, notes: event.target.value })} /></label></div><div className="operational-garage-total"><span>合計 {garageDraft.items.reduce((sum, item) => sum + Number(item.quantity || 0), 0)}部</span><strong>請求金額（税抜） ¥{garageTotal.toLocaleString()}</strong></div><p>担当者: {userName}</p>{error && <p className="operational-error" role="alert">{error}</p>}<footer><button type="button" onClick={() => setGarageDraft(null)}>キャンセル</button><button type="submit" disabled={saving}>{saving ? '保存中…' : 'まとめて追加する'}</button></footer>
    </form></section></div>}
    {draft && !garage && <div className="operational-backdrop" onMouseDown={() => !saving && setDraft(null)}><section className="operational-modal" role="dialog" aria-modal="true" aria-label="カード発注履歴を追加" onMouseDown={(event) => event.stopPropagation()}><header><h2>カード発注履歴を追加</h2><button type="button" onClick={() => setDraft(null)} aria-label="閉じる">×</button></header><form onSubmit={(event) => void save(event)}><div className="operational-form-grid">{cardFields.map(([key, label, type]) => <label key={key}>{label}{type === "select" ? <select value={draft[key]} required onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}><option value="">選択してください</option><option>発行</option><option>抹消</option></select> : key === "building_name" ? <select value={draft[key]} required onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}><option value="">ビルを選択</option>{prices.map((price) => <option key={price.building_name}>{price.building_name}</option>)}</select> : <input type={type} value={draft[key]} min={type === "number" ? 1 : undefined} required={["ordered_on", "tenant_name", "quantity"].includes(key)} onChange={(event) => setDraft({ ...draft, [key]: event.target.value })} />}</label>)}</div><p>担当者: {userName}　テナント請求額（税抜）: {total == null ? "単価未設定" : `¥${total.toLocaleString()}`}</p>{error && <p className="operational-error" role="alert">{error}</p>}<footer><button type="button" onClick={() => setDraft(null)}>キャンセル</button><button type="submit" disabled={saving}>{saving ? "保存中…" : "追加する"}</button></footer></form></section></div>}
    {invoiceId && <div className="operational-backdrop" onMouseDown={() => !saving && setInvoiceId(null)}><section className="operational-modal operational-date-modal" role="dialog" aria-modal="true" aria-label="請求日を登録" onMouseDown={(event) => event.stopPropagation()}><header><h2>請求日を登録</h2><button type="button" onClick={() => setInvoiceId(null)} aria-label="閉じる">×</button></header><p>請求書を発行した日を入力してください。</p><input type="date" value={invoiceDate} onChange={(event) => setInvoiceDate(event.target.value)} /><footer><button type="button" onClick={() => setInvoiceId(null)}>キャンセル</button><button type="button" disabled={!invoiceDate || saving} onClick={() => void setIssuedDate()}>保存</button></footer></section></div>}
  </section>;
}
