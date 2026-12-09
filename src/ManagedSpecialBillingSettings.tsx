import { useEffect, useState, type FormEvent } from 'react';
import { supabase } from './lib/supabase';
import './ManagedSpecialBillingSettings.css';

export type ManagedBillingKind = 'deposit' | 'garage_certificate' | 'security_card' | 'guarantee_fee';
type Setting = { kind: ManagedBillingKind; invoice_item_1: string; invoice_item_2: string; account_code: string; subaccount_code: string };
type Account = { account_code: string; official_name: string; short_name: string };
type Subaccount = { account_code: string; subaccount_code: string; official_name: string; short_name: string };
const labels: Record<ManagedBillingKind, string> = { deposit: '敷金', garage_certificate: '車庫証明', security_card: 'セキュリティカード', guarantee_fee: '初回保証委託料' };

export function ManagedSpecialBillingSettings({ kind }: { kind: ManagedBillingKind }) {
  const [setting, setSetting] = useState<Setting | null>(null);
  const [saved, setSaved] = useState<Setting | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [open, setOpen] = useState(false);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [subaccounts, setSubaccounts] = useState<Subaccount[]>([]);
  const [lookupError, setLookupError] = useState('');
  useEffect(() => {
    let cancelled = false;
    setSetting(null); setMessage(''); setOpen(false);
    void supabase?.from('managed_special_billing_setting').select('kind,invoice_item_1,invoice_item_2,account_code,subaccount_code').eq('kind', kind).single().then(({ data, error }) => {
      if (cancelled) return;
      if (error || !data) setMessage(`請求設定を読み込めませんでした: ${error?.message ?? '設定がありません'}`);
      else { setSetting(data as Setting); setSaved(data as Setting); }
    });
    return () => { cancelled = true; };
  }, [kind]);
  useEffect(() => {
    if (kind !== 'garage_certificate' || !supabase) return;
    let cancelled = false;
    void Promise.all([
      supabase.from('kanameisai_account').select('account_code,official_name,short_name').range(0, 1999),
      supabase.from('kanameisai_subaccount').select('account_code,subaccount_code,official_name,short_name').range(0, 1999),
    ]).then(([accountResult, subaccountResult]) => {
      if (cancelled) return;
      if (accountResult.error || subaccountResult.error) setLookupError(accountResult.error?.message ?? subaccountResult.error?.message ?? '会計コードを取得できません。');
      else { setAccounts((accountResult.data ?? []) as Account[]); setSubaccounts((subaccountResult.data ?? []) as Subaccount[]); setLookupError(''); }
    });
    return () => { cancelled = true; };
  }, [kind]);
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || busy) return;
      setSetting(saved); setMessage(''); setOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, busy, saved]);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!supabase || !setting) return;
    if (kind === 'garage_certificate' && (!accounts.some((account) => account.account_code === setting.account_code.trim()) || (setting.subaccount_code.trim() && !subaccounts.some((subaccount) => subaccount.account_code === setting.account_code.trim() && subaccount.subaccount_code === setting.subaccount_code.trim())))) { setMessage('登録済みの会計コードと補助科目コードを指定してください。'); return; }
    setBusy(true); setMessage('');
    const values = { invoice_item_1: kind === 'garage_certificate' ? 'YYYY/M/D発行分' : setting.invoice_item_1.trim(), invoice_item_2: kind === 'garage_certificate' ? 'その他' : setting.invoice_item_2.trim(), account_code: setting.account_code.trim(), subaccount_code: setting.subaccount_code.trim(), updated_at: new Date().toISOString() };
    const { error } = await supabase.from('managed_special_billing_setting').update(values).eq('kind', kind);
    setBusy(false);
    if (error) setMessage(`保存できませんでした: ${error.message}`);
    else { const next = { ...setting, ...values }; setSetting(next); setSaved(next); setOpen(false); setMessage('請求書明細・計上科目の設定を保存しました。'); }
  };
  const close = () => { if (busy) return; setSetting(saved); setMessage(''); setOpen(false); };
  const accountName = accounts.find((account) => account.account_code === setting?.account_code)?.official_name || accounts.find((account) => account.account_code === setting?.account_code)?.short_name;
  const subaccountName = subaccounts.find((subaccount) => subaccount.account_code === setting?.account_code && subaccount.subaccount_code === setting?.subaccount_code)?.official_name || subaccounts.find((subaccount) => subaccount.account_code === setting?.account_code && subaccount.subaccount_code === setting?.subaccount_code)?.short_name;
  return <>
    <div className="managed-billing-settings-action"><button type="button" onClick={() => { setSetting(saved); setMessage(''); setOpen(true); }} disabled={!saved} aria-haspopup="dialog">⚙ 請求・計上設定</button>{message && <span role="status">{message}</span>}</div>
    {open && <div className="managed-billing-settings-backdrop" onMouseDown={close}>
      <section className="managed-billing-settings" role="dialog" aria-modal="true" aria-labelledby={`managed-billing-settings-title-${kind}`} onMouseDown={(event) => event.stopPropagation()}>
        <header><div><h2 id={`managed-billing-settings-title-${kind}`}>{labels[kind]}の請求・計上設定</h2><p>{kind === 'garage_certificate' ? '会計連携時の貸方科目を設定します。' : '請求書作成に渡す明細項目と、会計連携時の貸方科目を設定します。'}</p></div><button type="button" className="managed-billing-settings-close" aria-label="閉じる" onClick={close} disabled={busy}>×</button></header>
        {setting && <form onSubmit={(event) => void save(event)}><div className="managed-billing-settings-fields">{kind !== 'garage_certificate' && <><label>明細項目１<input value={setting.invoice_item_1} required onChange={(event) => setSetting({ ...setting, invoice_item_1: event.target.value })} /></label><label>明細項目２<input value={setting.invoice_item_2} required onChange={(event) => setSetting({ ...setting, invoice_item_2: event.target.value })} /></label></>}<label>計上科目コード<input value={setting.account_code} required pattern="[0-9]+" inputMode="numeric" onChange={(event) => setSetting({ ...setting, account_code: event.target.value, subaccount_code: kind === 'garage_certificate' ? '' : setting.subaccount_code })} />{kind === 'garage_certificate' && <small>科目名：{accountName || '該当する科目がありません'}</small>}</label><label>補助科目コード<input value={setting.subaccount_code} pattern="[0-9]*" inputMode="numeric" onChange={(event) => setSetting({ ...setting, subaccount_code: event.target.value })} />{kind === 'garage_certificate' && <small>補助科目名：{setting.subaccount_code ? subaccountName || '該当する補助科目がありません' : 'なし'}</small>}</label></div>{lookupError && <p role="alert" className="managed-billing-message">会計コードを取得できませんでした: {lookupError}</p>}<footer><button type="button" className="secondary" onClick={close} disabled={busy}>キャンセル</button><button type="submit" disabled={busy || (kind === 'garage_certificate' && (Boolean(lookupError) || !accountName || Boolean(setting.subaccount_code && !subaccountName))) || JSON.stringify(setting) === JSON.stringify(saved)}>{busy ? '保存中…' : '設定を保存'}</button></footer></form>}
        {message && <p role="alert" className="managed-billing-message">{message}</p>}
      </section>
    </div>}
  </>;
}
