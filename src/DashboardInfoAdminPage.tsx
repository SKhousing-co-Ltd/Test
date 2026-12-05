import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import { supabase } from './lib/supabase';
import './DashboardInfoAdminPage.css';

const INFO_BUCKET = 'dashboard-info-files';
const MAX_FILES = 5;
const MAX_FILE_SIZE = 10 * 1024 * 1024;
const MAX_TITLE_LENGTH = 150;
const MAX_CONTENT_LENGTH = 10000;

const MIME_BY_EXTENSION: Record<string, string> = {
  pdf: 'application/pdf',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
};

type InfoAttachment = {
  id: string;
  storage_path: string;
  file_name: string;
  content_type: string;
  file_size: number;
};

type InfoPost = {
  id: string;
  title: string;
  content: string;
  is_visible: boolean;
  created_at: string;
  attachments: InfoAttachment[];
};

type NewPost = { title: string; content: string };

function contentTypeFor(file: File) {
  const parts = file.name.split('.');
  const extension = parts[parts.length - 1]?.toLowerCase() ?? '';
  return MIME_BY_EXTENSION[extension] ?? null;
}

function formatSize(bytes: number) {
  return bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const emptyDraft = (): NewPost => ({ title: '', content: '' });

export function DashboardInfoAdminPage() {
  const [posts, setPosts] = useState<InfoPost[]>([]);
  const [fileUrls, setFileUrls] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [visibilityChangingId, setVisibilityChangingId] = useState('');
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [draft, setDraft] = useState<NewPost>(emptyDraft);
  const [files, setFiles] = useState<File[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const loadPosts = useCallback(async () => {
    if (!supabase) {
      setError('データベースに接続できません。');
      setLoading(false);
      return;
    }
    setLoading(true);
    const { data, error: loadError } = await supabase
      .from('dashboard_info_post')
      .select('id, title, content, is_visible, created_at, attachments:dashboard_info_post_attachment(id, storage_path, file_name, content_type, file_size)')
      .order('created_at', { ascending: false });
    if (loadError) {
      setError(`Info投稿を読み込めませんでした: ${loadError.message}`);
      setLoading(false);
      return;
    }
    const loadedPosts = (data ?? []) as InfoPost[];
    setPosts(loadedPosts);
    const paths = loadedPosts.flatMap((post) => post.attachments.map((attachment) => attachment.storage_path));
    if (paths.length) {
      const { data: signedUrls, error: signError } = await supabase.storage.from(INFO_BUCKET).createSignedUrls(paths, 3600);
      if (signError) setError(`添付ファイルのリンクを作成できませんでした: ${signError.message}`);
      else {
        const urlMap: Record<string, string> = {};
        (signedUrls ?? []).forEach((item) => { if (item.path && item.signedUrl) urlMap[item.path] = item.signedUrl; });
        setFileUrls(urlMap);
      }
    } else setFileUrls({});
    setLoading(false);
  }, []);

  const closeDialog = useCallback(() => {
    if (saving) return;
    setIsDialogOpen(false);
    setDraft(emptyDraft());
    setFiles([]);
    setError('');
  }, [saving]);

  useEffect(() => { void loadPosts(); }, [loadPosts]);

  useEffect(() => {
    if (!isDialogOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !saving) closeDialog();
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [isDialogOpen, saving, closeDialog]);

  const chooseFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.target.files ?? []);
    event.target.value = '';
    setError('');
    if (files.length + selected.length > MAX_FILES) {
      setError(`添付ファイルは1投稿につき${MAX_FILES}件までです。`);
      return;
    }
    const invalid = selected.find((file) => !contentTypeFor(file) || file.size === 0 || file.size > MAX_FILE_SIZE || file.name.length > 255);
    if (invalid) {
      setError('PDF・Excel・Word・PowerPoint・PNG・JPG/JPEGのファイルを、各10MB以内で選択してください。');
      return;
    }
    setFiles((current) => [...current, ...selected]);
  };

  const toggleVisibility = async (post: InfoPost) => {
    if (!supabase || visibilityChangingId) return;
    setVisibilityChangingId(post.id);
    setError('');
    setNotice('');
    const { data: { user } } = await supabase.auth.getUser();
    const { error: updateError } = await supabase.from('dashboard_info_post')
      .update({ is_visible: !post.is_visible, updated_at: new Date().toISOString(), updated_by: user?.id ?? null })
      .eq('id', post.id);
    setVisibilityChangingId('');
    if (updateError) setError(`表示状態を変更できませんでした: ${updateError.message}`);
    else {
      setPosts((current) => current.map((item) => item.id === post.id ? { ...item, is_visible: !post.is_visible } : item));
      setNotice(`「${post.title}」を${post.is_visible ? '非表示' : '表示'}にしました。`);
    }
  };

  const submitPost = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const title = draft.title.trim();
    const content = draft.content.trim();
    if (!supabase || saving) return;
    setError('');
    setNotice('');
    if (!title || title.length > MAX_TITLE_LENGTH || !content || content.length > MAX_CONTENT_LENGTH) {
      setError('表題は1〜150文字、内容は1〜10,000文字で入力してください。');
      return;
    }
    setSaving(true);
    const { data: { user }, error: userError } = await supabase.auth.getUser();
    if (userError || !user) {
      setError('ログイン情報を確認できません。再度ログインしてください。');
      setSaving(false);
      return;
    }

    const { data: insertedPost, error: insertError } = await supabase.from('dashboard_info_post')
      .insert({ title, content, is_visible: false, created_by: user.id, updated_by: user.id })
      .select('id')
      .single();
    if (insertError || !insertedPost) {
      setError(`投稿を作成できませんでした: ${insertError?.message ?? '投稿IDを取得できません。'}`);
      setSaving(false);
      return;
    }

    const uploadedPaths: string[] = [];
    let uploadErrorMessage = '';
    for (const file of files) {
      const contentType = contentTypeFor(file);
      if (!contentType) { uploadErrorMessage = `${file.name}の形式を確認できません。`; break; }
      const parts = file.name.split('.');
      const extension = parts[parts.length - 1]?.toLowerCase() ?? '';
      const path = `${insertedPost.id}/${crypto.randomUUID()}.${extension}`;
      const { data: uploaded, error: storageError } = await supabase.storage.from(INFO_BUCKET)
        .upload(path, file, { contentType, upsert: false });
      if (storageError || !uploaded) {
        uploadErrorMessage = `${file.name}をアップロードできませんでした: ${storageError?.message ?? '保存先を取得できません。'}`;
        break;
      }
      uploadedPaths.push(uploaded.path);
    }

    if (!uploadErrorMessage && files.length) {
      const attachmentRows = files.map((file, index) => ({
        post_id: insertedPost.id,
        storage_path: uploadedPaths[index],
        file_name: file.name,
        content_type: contentTypeFor(file)!,
        file_size: file.size,
      }));
      const { error: attachmentError } = await supabase.from('dashboard_info_post_attachment').insert(attachmentRows);
      if (attachmentError) uploadErrorMessage = `添付情報を保存できませんでした: ${attachmentError.message}`;
    }

    if (uploadErrorMessage) {
      if (uploadedPaths.length) await supabase.storage.from(INFO_BUCKET).remove(uploadedPaths);
      await supabase.from('dashboard_info_post').delete().eq('id', insertedPost.id);
      setError(uploadErrorMessage);
      setSaving(false);
      return;
    }

    const { error: publishError } = await supabase.from('dashboard_info_post')
      .update({ is_visible: true, updated_at: new Date().toISOString(), updated_by: user.id })
      .eq('id', insertedPost.id);
    if (publishError) {
      if (uploadedPaths.length) await supabase.storage.from(INFO_BUCKET).remove(uploadedPaths);
      await supabase.from('dashboard_info_post').delete().eq('id', insertedPost.id);
      setError(`投稿を公開できませんでした: ${publishError.message}`);
      setSaving(false);
      return;
    }

    setSaving(false);
    setIsDialogOpen(false);
    setDraft(emptyDraft());
    setFiles([]);
    setNotice('Infoを投稿しました。');
    await loadPosts();
  };

  return <section className="dashboard-info-admin">
    <header className="dashboard-info-admin-heading">
      <div><p className="section-kicker">DASHBOARD / INFO</p><h1>Info投稿</h1><p>ダッシュボードに周知する投稿と添付ファイルを管理します。</p></div>
      <button type="button" className="dashboard-info-primary" onClick={() => { setError(''); setNotice(''); setIsDialogOpen(true); }}>＋ 投稿を作成</button>
    </header>
    {error && !isDialogOpen && <p className="dashboard-info-message error" role="alert">{error}</p>}
    {notice && <p className="dashboard-info-message success" role="status">{notice}</p>}
    {loading ? <p className="dashboard-info-empty">読み込み中…</p> : posts.length === 0 ? <p className="dashboard-info-empty">投稿はありません。「投稿を作成」から追加できます。</p> : <div className="dashboard-info-post-list">
      {posts.map((post) => <article className={`dashboard-info-post ${post.is_visible ? '' : 'is-hidden'}`} key={post.id}>
        <header className="dashboard-info-post-header"><div><div className="dashboard-info-post-title-row"><h2>{post.title}</h2><span className={`dashboard-info-status ${post.is_visible ? 'visible' : 'hidden'}`}>{post.is_visible ? '表示中' : '非表示'}</span></div><time dateTime={post.created_at}>{new Date(post.created_at).toLocaleString('ja-JP')}</time></div>
          <label className="dashboard-info-toggle"><input type="checkbox" checked={post.is_visible} disabled={Boolean(visibilityChangingId)} onChange={() => void toggleVisibility(post)} /><span>{visibilityChangingId === post.id ? '更新中…' : '表示'}</span></label>
        </header>
        <p className="dashboard-info-post-content">{post.content}</p>
        {post.attachments.length > 0 && <ul className="dashboard-info-attachments">{post.attachments.map((attachment) => <li key={attachment.id}>
          {fileUrls[attachment.storage_path] ? <a href={fileUrls[attachment.storage_path]} target="_blank" rel="noopener noreferrer">{attachment.file_name}</a> : <span>{attachment.file_name}</span>}
          <small>{formatSize(attachment.file_size)}</small>
        </li>)}</ul>}
      </article>)}
    </div>}

    {isDialogOpen && <div className="dashboard-info-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) closeDialog(); }}>
      <section className="dashboard-info-dialog" role="dialog" aria-modal="true" aria-labelledby="dashboard-info-dialog-title">
        <header className="dashboard-info-dialog-header"><div><p>NEW INFO</p><h2 id="dashboard-info-dialog-title">Infoを投稿</h2></div><button type="button" aria-label="閉じる" onClick={closeDialog} disabled={saving}>×</button></header>
        <form onSubmit={(event) => void submitPost(event)}>
          <label className="dashboard-info-field"><span>表題</span><input type="text" value={draft.title} onChange={(event) => setDraft((current) => ({ ...current, title: event.target.value }))} maxLength={MAX_TITLE_LENGTH} required autoFocus disabled={saving} /></label>
          <label className="dashboard-info-field"><span>内容</span><textarea value={draft.content} onChange={(event) => setDraft((current) => ({ ...current, content: event.target.value }))} maxLength={MAX_CONTENT_LENGTH} rows={8} required disabled={saving} /></label>
          <div className="dashboard-info-file-area"><div><strong>添付ファイル</strong><small>PDF / Excel / Word / PowerPoint / PNG / JPG・JPEG、各10MBまで（最大5件）</small></div><label className="dashboard-info-file-button">ファイルを選択<input type="file" accept=".pdf,.xls,.xlsx,.xlsm,.doc,.docx,.ppt,.pptx,.png,.jpg,.jpeg" multiple onChange={chooseFiles} disabled={saving || files.length >= MAX_FILES} /></label></div>
          {files.length > 0 && <ul className="dashboard-info-selected-files">{files.map((file, index) => <li key={`${file.name}-${index}`}><span>{file.name}<small>{formatSize(file.size)}</small></span><button type="button" onClick={() => setFiles((current) => current.filter((_, fileIndex) => fileIndex !== index))} disabled={saving}>削除</button></li>)}</ul>}
          {error && <p className="dashboard-info-message error" role="alert">{error}</p>}
          <footer><button type="button" className="dashboard-info-secondary" onClick={closeDialog} disabled={saving}>キャンセル</button><button type="submit" className="dashboard-info-primary" disabled={saving || !draft.title.trim() || !draft.content.trim()}>{saving ? '投稿中…' : '投稿する'}</button></footer>
        </form>
      </section>
    </div>}
  </section>;
}
