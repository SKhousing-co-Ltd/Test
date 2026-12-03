import { useEffect, useState, type FormEvent } from 'react';
import { supabase } from './lib/supabase';
import './DashboardAppLinksPage.css';

type AppKey = 'desknet' | 'jinjer' | 'line' | 'bill_one';
type AppLinkRecord = { app_key: AppKey; target_url: string | null };

const appLinks: Array<{ key: AppKey; name: string; description: string; mark: string }> = [
  { key: 'desknet', name: "desknet's NEO", description: '社内ポータル・ワークフロー', mark: 'D' },
  { key: 'jinjer', name: 'ジンジャー', description: '人事・勤怠', mark: 'J' },
  { key: 'line', name: 'LINE', description: '社内連絡', mark: 'L' },
  { key: 'bill_one', name: 'Bill One', description: '請求書管理', mark: 'B' },
];

const emptyValues = (): Record<AppKey, string> => ({ desknet: '', jinjer: '', line: '', bill_one: '' });

function isHttpsUrl(value: string) {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

export function DashboardAppLinksPage() {
  const [urls, setUrls] = useState<Record<AppKey, string>>(emptyValues);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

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
        .select('app_key, target_url');
      if (cancelled) return;
      if (loadError) setError(`業務アプリのリンク設定を読み込めませんでした: ${loadError.message}`);
      else {
        const next = emptyValues();
        for (const row of (data ?? []) as AppLinkRecord[]) next[row.app_key] = row.target_url ?? '';
        setUrls(next);
      }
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
    const invalid = appLinks.find((item) => urls[item.key].trim() && !isHttpsUrl(urls[item.key].trim()));
    if (invalid) {
      setError(`${invalid.name}のリンク先はHTTPSのURLを入力してください。`);
      return;
    }

    setSaving(true);
    const { data: { user } } = await supabase.auth.getUser();
    const updatedAt = new Date().toISOString();
    const { error: saveError } = await supabase.from('dashboard_external_app_link').upsert(
      appLinks.map(({ key }) => ({
        app_key: key,
        target_url: urls[key].trim() || null,
        updated_at: updatedAt,
        updated_by: user?.id ?? null,
      })),
      { onConflict: 'app_key' },
    );
    setSaving(false);
    if (saveError) setError(`保存に失敗しました: ${saveError.message}`);
    else setNotice('業務アプリのリンク先を保存しました。ダッシュボードに反映されます。');
  };

  return <section className="dashboard-app-links-settings">
    <header className="dashboard-app-links-heading">
      <div><p className="section-kicker">DASHBOARD</p><h1>業務アプリのリンク設定</h1><p>ダッシュボードに表示する業務アプリの接続先を設定します。</p></div>
    </header>
    {error && <p className="dashboard-app-links-message error" role="alert">{error}</p>}
    {notice && <p className="dashboard-app-links-message success" role="status">{notice}</p>}
    <form className="dashboard-app-links-form" onSubmit={(event) => void save(event)}>
      <div className="dashboard-app-links-form-heading"><div><h2>リンク先</h2><p>未設定のアプリはダッシュボードでリンクを無効にして表示します。</p></div></div>
      <div className="dashboard-app-links-fields">
        {appLinks.map((item) => <label className="dashboard-app-links-field" htmlFor={`dashboard-app-link-${item.key}`} key={item.key}>
          <span className="dashboard-app-links-mark">{item.mark}</span>
          <span className="dashboard-app-links-label"><strong>{item.name}</strong><small>{item.description}</small></span>
          <input
            id={`dashboard-app-link-${item.key}`}
            type="url"
            inputMode="url"
            autoComplete="url"
            placeholder="https://"
            value={urls[item.key]}
            onChange={(event) => setUrls((current) => ({ ...current, [item.key]: event.target.value }))}
            disabled={loading || saving}
          />
        </label>)}
      </div>
      <p className="dashboard-app-links-help">HTTPSのURLを設定してください。空欄にすると、ダッシュボードのリンクは無効になります。</p>
      <div className="dashboard-app-links-actions"><button type="submit" className="admin-console-button" disabled={loading || saving}>{saving ? '保存中…' : '設定を保存'}</button></div>
    </form>
  </section>;
}
