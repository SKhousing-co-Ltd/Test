import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from './lib/supabase';
import './AccountingCodesPage.css';

type Account = { account_code: string; official_name: string; short_name: string };
type Subaccount = Account & { subaccount_code: string };
const subcode = (row: Account | Subaccount) => 'subaccount_code' in row ? String(row.subaccount_code) : '';

export function AccountingCodesPage() {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [subaccounts, setSubaccounts] = useState<Subaccount[]>([]);
  const [tab, setTab] = useState<'account' | 'subaccount'>('account');
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState<Subaccount>({ account_code: '', subaccount_code: '', official_name: '', short_name: '' });
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    if (!supabase) return;
    const [a, s] = await Promise.all([
      supabase.from('kanameisai_account').select('account_code,official_name,short_name').order('account_code').range(0, 1999),
      supabase.from('kanameisai_subaccount').select('account_code,subaccount_code,official_name,short_name').order('account_code').order('subaccount_code').range(0, 1999),
    ]);
    if (a.error || s.error) { setError(a.error?.message ?? s.error?.message ?? '読み込みに失敗しました。'); return; }
    setAccounts((a.data ?? []) as Account[]);
    setSubaccounts((s.data ?? []) as Subaccount[]);
    setError('');
  }, []);
  useEffect(() => { void load(); }, [load]);
  const rows = useMemo(() => (tab === 'account' ? accounts : subaccounts).filter((row) =>
    [row.account_code, row.official_name, row.short_name, subcode(row)].some((value) => value.includes(query.trim()))
  ), [accounts, subaccounts, query, tab]);
  const save = async () => {
    if (!supabase) return;
    const value = { ...draft, account_code: draft.account_code.trim(), subaccount_code: draft.subaccount_code.trim(), official_name: draft.official_name.trim(), short_name: draft.short_name.trim() };
    if (!/^\d+$/.test(value.account_code) || (tab === 'subaccount' && !/^\d+$/.test(value.subaccount_code)) || !value.short_name) { setError('コードは数字で、簡略名は必須です。'); return; }
    if (tab === 'subaccount' && !accounts.some((item) => item.account_code === value.account_code)) { setError('登録済みの勘定科目コードを指定してください。'); return; }
    setBusy(true); setError(''); setNotice('');
    const result = tab === 'account'
      ? await supabase.from('kanameisai_account').upsert({ account_code: value.account_code, official_name: value.official_name, short_name: value.short_name, updated_at: new Date().toISOString() }, { onConflict: 'account_code' })
      : await supabase.from('kanameisai_subaccount').upsert({ account_code: value.account_code, subaccount_code: value.subaccount_code, official_name: value.official_name, short_name: value.short_name, updated_at: new Date().toISOString() }, { onConflict: 'account_code,subaccount_code' });
    setBusy(false);
    if (result.error) { setError(result.error.message); return; }
    setNotice('保存しました。'); setDraft({ account_code: '', subaccount_code: '', official_name: '', short_name: '' }); void load();
  };
  return <section className="accounting-codes-page">
    <header className="admin-console-page-heading"><p className="section-kicker">KANAMEISAI</p><h1>会計コード</h1><p>勘定科目と科目別補助科目を管理します。</p></header>
    <div className="accounting-codes-tabs"><button type="button" aria-pressed={tab === 'account'} onClick={() => { setTab('account'); setQuery(''); setError(''); }}>勘定科目（{accounts.length}）</button><button type="button" aria-pressed={tab === 'subaccount'} onClick={() => { setTab('subaccount'); setQuery(''); setError(''); }}>科目別補助（{subaccounts.length}）</button></div>
    <div className="accounting-codes-toolbar"><input aria-label="コード・科目名で検索" placeholder="コード・科目名で検索" value={query} onChange={(event) => setQuery(event.target.value)} /><span>{rows.length}件</span></div>
    <div className="accounting-codes-table-wrap"><table><thead><tr><th>科目コード</th>{tab === 'subaccount' && <th>科目別補助コード</th>}<th>正式名</th><th>簡略名</th><th>操作</th></tr></thead><tbody>{rows.map((row) => <tr key={row.account_code + `:${subcode(row)}`}><td>{row.account_code}</td>{tab === 'subaccount' && <td>{subcode(row)}</td>}<td>{row.official_name || '—'}</td><td>{row.short_name}</td><td><button type="button" onClick={() => setDraft({ account_code: row.account_code, subaccount_code: subcode(row), official_name: row.official_name, short_name: row.short_name })}>編集</button></td></tr>)}</tbody></table></div>
    <div className="accounting-codes-form"><h2>{draft.account_code ? '登録・編集' : '新規登録'}</h2><label>科目コード<input inputMode="numeric" value={draft.account_code} onChange={(event) => setDraft({ ...draft, account_code: event.target.value })} /></label>{tab === 'subaccount' && <label>科目別補助コード<input inputMode="numeric" value={draft.subaccount_code} onChange={(event) => setDraft({ ...draft, subaccount_code: event.target.value })} /></label>}<label>正式名<input value={draft.official_name} onChange={(event) => setDraft({ ...draft, official_name: event.target.value })} /></label><label>簡略名<input value={draft.short_name} onChange={(event) => setDraft({ ...draft, short_name: event.target.value })} /></label><button type="button" disabled={busy} onClick={() => void save()}>{busy ? '保存中…' : '保存'}</button><button type="button" onClick={() => setDraft({ account_code: '', subaccount_code: '', official_name: '', short_name: '' })}>クリア</button>{error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}</div>
    <Link to="/admin-console">管理者コンソールへ戻る</Link>
  </section>;
}
