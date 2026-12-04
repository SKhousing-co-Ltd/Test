import { useEffect, useState, type FormEvent } from 'react';
import { supabase } from './lib/supabase';
import './DashboardAppLinksPage.css';

type AppLink = {
  app_key: string;
  title: string;
  description: string;
  target_url: string | null;
  is_visible: boolean;
  display_order: number;
};

type AppLinkRecord = AppLink;

const appLinkFields = 'app_key, title, description, target_url, is_visible, display_order';

function isHttpsUrl(value: string) {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

function createAppKey() {
  return `custom-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

export function DashboardAppLinksPage() {
  const [items, setItems] = useState<AppLink[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [newItem, setNewItem] = useState({ title: '', description: '', target_url: '' });

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (!supabase) {
        setError('データベースに接続できません。');
        setLoading(false);
        return;
      }
      const { data, error: loadError } = await supabase
        .from('dashboard_external_app_link')
        .select(appLinkFields)
        .order('display_order', { ascending: true })
        .order('title', { ascending: true });
      if (cancelled) return;
      if (loadError) setError(`業務アプリの設定を読み込めませんでした: ${loadError.message}`);
      else setItems((data ?? []) as AppLinkRecord[]);
      setLoading(false);
    };
    void load();
    return () => { cancelled = true; };
  }, []);

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!supabase) return;
    setError('');
    setNotice('');
    const invalid = items.find((item) => item.target_url?.trim() && !isHttpsUrl(item.target_url.trim()));
    if (invalid) {
      setError(`${invalid.title}のリンク先にはHTTPSのURLを入力してください。`);
      return;
    }
    if (items.some((item) => !item.title.trim() || item.title.trim().length > 100 || item.description.length > 300)) {
      setError('タイトルは1〜100文字、説明は300文字以内で入力してください。');
      return;
    }

    setSaving(true);
    const { data: { user } } = await supabase.auth.getUser();
    const updatedAt = new Date().toISOString();
    const { error: saveError } = await supabase.from('dashboard_external_app_link').upsert(
      items.map((item) => ({
        ...item,
        title: item.title.trim(),
        description: item.description.trim(),
        target_url: item.target_url?.trim() || null,
        updated_at: updatedAt,
        updated_by: user?.id ?? null,
      })),
      { onConflict: 'app_key' },
    );
    setSaving(false);
    if (saveError) setError(`保存に失敗しました: ${saveError.message}`);
    else setNotice('業務アプリの設定を保存しました。');
  };

  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!supabase) return;
    setError('');
    setNotice('');
    const title = newItem.title.trim();
    const description = newItem.description.trim();
    const targetUrl = newItem.target_url.trim();
    if (!title || title.length > 100 || description.length > 300) {
      setError('タイトルは1〜100文字、説明は300文字以内で入力してください。');
      return;
    }
    if (targetUrl && !isHttpsUrl(targetUrl)) {
      setError('リンク先にはHTTPSのURLを入力してください。');
      return;
    }

    setCreating(true);
    const { data: { user } } = await supabase.auth.getUser();
    const record: AppLink = {
      app_key: createAppKey(),
      title,
      description,
      target_url: targetUrl || null,
      is_visible: true,
      display_order: items.reduce((maxOrder, item) => Math.max(maxOrder, item.display_order), 0) + 10,
    };
    const { error: createError } = await supabase.from('dashboard_external_app_link').insert({
      ...record,
      updated_by: user?.id ?? null,
    });
    setCreating(false);
    if (createError) {
      setError(`追加に失敗しました: ${createError.message}`);
      return;
    }
    setItems((current) => [...current, record]);
    setNewItem({ title: '', description: '', target_url: '' });
    setNotice('業務アプリを追加しました。');
  };

  const updateItem = (key: string, changes: Partial<AppLink>) => {
    setItems((current) => current.map((item) => item.app_key === key ? { ...item, ...changes } : item));
    setNotice('');
  };

  return <section className="dashboard-app-links-settings">
    <header className="dashboard-app-links-heading">
      <div><p className="section-kicker">DASHBOARD</p><h1>業務アプリのリンク設定</h1><p>ダッシュボードに表示する業務アプリを追加・編集できます。</p></div>
    </header>
    {error && <p className="dashboard-app-links-message error" role="alert">{error}</p>}
    {notice && <p className="dashboard-app-links-message success" role="status">{notice}</p>}

    <form className="dashboard-app-links-form" onSubmit={(event) => void save(event)}>
      <div className="dashboard-app-links-form-heading"><div><h2>登録済みアプリ</h2><p>表示名・説明・リンク先を変更し、表示のオン／オフを設定します。</p></div></div>
      {loading ? <p className="dashboard-app-links-empty">読み込み中…</p> : items.length === 0 ? <p className="dashboard-app-links-empty">登録済みアプリはありません。</p> : <div className="dashboard-app-links-list">
        {items.map((item) => <article className={`dashboard-app-link-editor ${item.is_visible ? '' : 'is-hidden'}`} key={item.app_key}>
          <div className="dashboard-app-link-editor-head">
            <span className="dashboard-app-links-mark" aria-hidden="true">{item.title.slice(0, 1).toUpperCase()}</span>
            <strong>{item.title || '名称未設定'}</strong>
            <label className="dashboard-app-link-toggle"><input type="checkbox" checked={item.is_visible} disabled={saving} onChange={(event) => updateItem(item.app_key, { is_visible: event.target.checked })} /><span>{item.is_visible ? '表示中' : '非表示'}</span></label>
          </div>
          <div className="dashboard-app-link-editor-fields">
            <label><span>タイトル</span><input type="text" maxLength={100} value={item.title} onChange={(event) => updateItem(item.app_key, { title: event.target.value })} disabled={loading || saving} /></label>
            <label><span>説明</span><input type="text" maxLength={300} value={item.description} onChange={(event) => updateItem(item.app_key, { description: event.target.value })} disabled={loading || saving} /></label>
            <label className="dashboard-app-link-url"><span>リンク先 URL</span><input type="url" inputMode="url" autoComplete="url" placeholder="https://" value={item.target_url ?? ''} onChange={(event) => updateItem(item.app_key, { target_url: event.target.value })} disabled={loading || saving} /></label>
          </div>
        </article>)}
      </div>}
      <div className="dashboard-app-links-actions"><button type="submit" className="admin-console-button" disabled={loading || saving || creating}>{saving ? '保存中…' : '変更を保存'}</button></div>
    </form>

    <form className="dashboard-app-links-form dashboard-app-link-create" onSubmit={(event) => void create(event)}>
      <div className="dashboard-app-links-form-heading"><div><h2>業務アプリを新規追加</h2><p>追加するとダッシュボードに表示するレコードが作成されます。</p></div></div>
      <div className="dashboard-app-link-create-fields">
        <label><span>タイトル</span><input type="text" maxLength={100} required value={newItem.title} onChange={(event) => setNewItem((current) => ({ ...current, title: event.target.value }))} disabled={creating} /></label>
        <label><span>説明</span><input type="text" maxLength={300} value={newItem.description} onChange={(event) => setNewItem((current) => ({ ...current, description: event.target.value }))} disabled={creating} /></label>
        <label><span>リンク先 URL</span><input type="url" inputMode="url" autoComplete="url" placeholder="https://" value={newItem.target_url} onChange={(event) => setNewItem((current) => ({ ...current, target_url: event.target.value }))} disabled={creating} /></label>
      </div>
      <div className="dashboard-app-links-actions"><button type="submit" className="admin-console-button" disabled={creating}>{creating ? '追加中…' : '新規追加'}</button></div>
    </form>
    <p className="dashboard-app-links-help">リンク先はHTTPSのURLを入力してください。非表示のアプリはダッシュボードに表示されません。</p>
  </section>;
}
