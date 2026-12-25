import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { supabase } from './lib/supabase';
import './AppsuiteRequestRoutingPage.css';

type ActionType = 'contract_create' | 'contract_update' | 'contract_terminate' | 'contract_cancel' | 'other' | 'excluded';
type Classification = { appsuite_code: string; display_name: string; action_type: ActionType; is_enabled: boolean };
type Property = { asset_id: string; asset_name: string };
type Staff = { user_id: string; employee: { employee_name: string } | null };
type Assignment = { appsuite_code: string; property_id: string; assigned_to: string; updated_at: string };
type SupportRequest = {
  change_request_id: string;
  title: string;
  status: string;
  appsuite_code: string | null;
  classification_category: string | null;
  assigned_to: string | null;
  source_record: { ringi_number: string | null; property_name: string | null; tenant_name: string | null } | null;
};
type SupportRequestRow = Omit<SupportRequest, 'source_record'> & { source_record: SupportRequest['source_record'][] | null };
type ApprovalDataGap = { app_id: string; data_id: string; ringi_number: string; property_name: string | null; tenant_name: string | null; president_approval_fetched_at: string | null };

const actionLabels: Record<ActionType, string> = {
  contract_create: '新規契約',
  contract_update: '契約変更',
  contract_terminate: '解約',
  contract_cancel: 'キャンセル',
  other: 'その他',
  excluded: '対象外',
};

export function AppsuiteRequestRoutingPage() {
  const [classifications, setClassifications] = useState<Classification[]>([]);
  const [properties, setProperties] = useState<Property[]>([]);
  const [staff, setStaff] = useState<Staff[]>([]);
  const [assignments, setAssignments] = useState<Assignment[]>([]);
  const [requests, setRequests] = useState<SupportRequest[]>([]);
  const [approvalDataGaps, setApprovalDataGaps] = useState<ApprovalDataGap[]>([]);
  const [requestAssignees, setRequestAssignees] = useState<Record<string, string>>({});
  const [newCode, setNewCode] = useState('');
  const [newName, setNewName] = useState('');
  const [newAction, setNewAction] = useState<ActionType>('other');
  const [assignmentCode, setAssignmentCode] = useState('');
  const [assignmentProperty, setAssignmentProperty] = useState('');
  const [assignmentStaff, setAssignmentStaff] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const load = useCallback(async () => {
    if (!supabase) {
      setError('Supabaseに接続できません。接続設定を確認してください。');
      return;
    }
    const client = supabase;
    setError('');
    const [classificationResult, propertyResult, staffResult, assignmentResult, requestResult, approvalGapResult] = await Promise.all([
      client.from('appsuite_request_code_classification').select('appsuite_code, display_name, action_type, is_enabled').order('appsuite_code'),
      client.from('asset_master').select('asset_id, asset_name').order('asset_name'),
      client.from('user_profiles').select('user_id, employee:employee_master(employee_name)').eq('role', 'user').eq('account_status', 'active'),
      client.from('appsuite_request_assignment_rule').select('appsuite_code, property_id, assigned_to, updated_at').order('appsuite_code'),
      client.from('change_request').select('change_request_id, title, status, appsuite_code, classification_category, assigned_to, source_record:appsuite_record!source_appsuite_record_id!inner(ringi_number, property_name, tenant_name, president_approval_status)')
        .eq('source_type', 'desknets').eq('source_record.president_approval_status', '社長決裁済')
        .not('source_record.ringi_number', 'is', null).neq('source_record.ringi_number', '')
        .in('status', ['open', 'in_review', 'on_hold']).order('created_at', { ascending: false }).limit(1000),
      client.from('appsuite_record').select('app_id, data_id, ringi_number, property_name, tenant_name, president_approval_fetched_at')
        .eq('is_present', true).is('president_approval_status', null).in('approval_status', ['完了', 'completed'])
        .not('ringi_number', 'is', null).filter('ringi_number', 'match', '^SKH?-([A-Z0-9]{2,3})-')
        .order('source_updated_at', { ascending: false }).limit(100),
    ]);
    const failed = [classificationResult, propertyResult, staffResult, assignmentResult, requestResult, approvalGapResult].find((result) => result.error);
    if (failed?.error) {
      setError(`設定の読み込みに失敗しました: ${failed.error.message}`);
      return;
    }
    setClassifications((classificationResult.data ?? []) as Classification[]);
    setProperties((propertyResult.data ?? []) as Property[]);
    setStaff(((staffResult.data ?? []) as unknown as Array<{ user_id: string; employee: Array<{ employee_name: string }> | null }>).map((person) => ({ user_id: person.user_id, employee: person.employee?.[0] ?? null })));
    setAssignments((assignmentResult.data ?? []) as Assignment[]);
    const pendingRequests = ((requestResult.data ?? []) as unknown as SupportRequestRow[]).map((request) => ({ ...request, source_record: request.source_record?.[0] ?? null }));
    setRequests(pendingRequests);
    setApprovalDataGaps((approvalGapResult.data ?? []) as ApprovalDataGap[]);
    setRequestAssignees(Object.fromEntries(pendingRequests.map((request) => [request.change_request_id, request.assigned_to ?? ''])));
  }, []);

  useEffect(() => { void load(); }, [load]);

  const propertyName = useMemo(() => new Map(properties.map((property) => [property.asset_id, property.asset_name])), [properties]);
  const staffName = useMemo(() => new Map(staff.map((person) => [person.user_id, person.employee?.employee_name ?? '担当者名未設定'])), [staff]);

  const saveClassification = async (row: Classification) => {
    if (!supabase) return;
    setBusy(true); setError(''); setMessage('');
    const { error: saveError } = await supabase.rpc('save_appsuite_request_code_classification', {
      p_appsuite_code: row.appsuite_code,
      p_display_name: row.display_name,
      p_action_type: row.action_type,
      p_is_enabled: row.is_enabled,
    });
    setBusy(false);
    if (saveError) { setError(`分類を保存できませんでした: ${saveError.message}`); return; }
    setMessage(`${row.appsuite_code} の分類を保存しました。`);
    await load();
  };

  const addClassification = async (event: FormEvent) => {
    event.preventDefault();
    const code = newCode.trim().toUpperCase();
    if (!/^[A-Z0-9]{2,3}$/.test(code)) { setError('申請コードは英数字2〜3文字で入力してください。'); return; }
    await saveClassification({ appsuite_code: code, display_name: newName.trim(), action_type: newAction, is_enabled: true });
    setNewCode(''); setNewName(''); setNewAction('other');
  };

  const saveAssignment = async (event: FormEvent) => {
    event.preventDefault();
    if (!supabase || !assignmentCode || !assignmentProperty || !assignmentStaff) return;
    setBusy(true); setError(''); setMessage('');
    const { error: saveError } = await supabase.rpc('save_appsuite_request_assignment', {
      p_appsuite_code: assignmentCode,
      p_property_id: assignmentProperty,
      p_assigned_to: assignmentStaff,
    });
    setBusy(false);
    if (saveError) { setError(`担当者割当を保存できませんでした: ${saveError.message}`); return; }
    setMessage('物件と申請コードの担当者割当を保存しました。このルールは今後作成される依頼の初期担当に使われます。');
    await load();
  };

  const saveRequestAssignee = async (requestId: string) => {
    if (!supabase) return;
    setBusy(true); setError(''); setMessage('');
    const { error: saveError } = await supabase.rpc('assign_support_request', {
      p_change_request_id: requestId,
      p_assigned_to: requestAssignees[requestId] || null,
    });
    setBusy(false);
    if (saveError) { setError(`依頼の担当者を保存できませんでした: ${saveError.message}`); return; }
    setMessage('選択した対応依頼の担当者を保存しました。');
    await load();
  };

  const enabledCodes = classifications.filter((row) => row.is_enabled && row.action_type !== 'excluded');

  return <main className="appsuite-routing-page">
    <header className="appsuite-routing-heading">
      <p className="section-kicker">APPSUITE REQUEST ROUTING</p>
      <h1>対応依頼の分類・担当設定</h1>
      <p>稟議番号の申請コードで処理を分類し、物件と申請コードの組み合わせで担当者を決めます。</p>
    </header>

    {error && <p className="appsuite-routing-feedback is-error" role="alert">{error}</p>}
    {message && <p className="appsuite-routing-feedback is-success" role="status">{message}</p>}

    <section className="appsuite-routing-card appsuite-routing-gap-card" aria-labelledby="appsuite-approval-gap-title">
      <div className="appsuite-routing-card-heading"><div><h2 id="appsuite-approval-gap-title">社長決裁情報を取得できない完了済み申請</h2><p>社長決裁の押印・決裁情報を取得できず、対応依頼には自動登録していません。desknet's管理者に押印部品のAPI取得可否と、API設定で部品識別子を使う場合の識別子設定を確認してください。</p></div><span>{approvalDataGaps.length}{approvalDataGaps.length === 100 ? '件以上' : '件'}</span></div>
      {approvalDataGaps.length ? <div className="appsuite-routing-table-wrap"><table className="appsuite-routing-table"><thead><tr><th>稟議番号</th><th>物件・契約者</th><th>アプリID</th><th>詳細取得</th></tr></thead><tbody>
        {approvalDataGaps.map((record) => <tr key={`${record.app_id}:${record.data_id}`}><td><strong>{record.ringi_number}</strong></td><td>{record.property_name ?? '物件未設定'}<small>{record.tenant_name ?? ''}</small></td><td>{record.app_id}</td><td>{record.president_approval_fetched_at ? '取得済み・値なし' : '未取得'}</td></tr>)}
      </tbody></table></div> : <p className="appsuite-routing-empty">確認対象はありません。</p>}
      <p className="appsuite-routing-help">決裁状況「完了」だけでは社長決裁済みと判定しません。ワークフローの押印・決裁情報を確認できた申請だけを対応依頼として表示します。</p>
    </section>

    <section className="appsuite-routing-card">
      <div className="appsuite-routing-card-heading"><div><h2>申請コードの分類</h2><p>登録されていないコードは未分類として対応依頼に表示されます。</p></div><span>{classifications.length} コード</span></div>
      <form className="appsuite-routing-add" onSubmit={(event) => void addClassification(event)}>
        <label>申請コード<input value={newCode} onChange={(event) => setNewCode(event.target.value)} placeholder="例: XYZ" maxLength={3} required /></label>
        <label>表示名<input value={newName} onChange={(event) => setNewName(event.target.value)} placeholder="申請の名称" required /></label>
        <label>処理分類<select value={newAction} onChange={(event) => setNewAction(event.target.value as ActionType)}>{Object.entries(actionLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        <button className="primary-button" type="submit" disabled={busy}>コードを追加</button>
      </form>
      <div className="appsuite-routing-table-wrap"><table className="appsuite-routing-table"><thead><tr><th>コード</th><th>申請名</th><th>処理分類</th><th>状態</th><th /></tr></thead><tbody>
        {classifications.map((row) => <tr key={row.appsuite_code}>
          <td><strong>{row.appsuite_code}</strong></td>
          <td><input aria-label={`${row.appsuite_code}の申請名`} value={row.display_name} onChange={(event) => setClassifications((current) => current.map((item) => item.appsuite_code === row.appsuite_code ? { ...item, display_name: event.target.value } : item))} /></td>
          <td><select aria-label={`${row.appsuite_code}の処理分類`} value={row.action_type} onChange={(event) => setClassifications((current) => current.map((item) => item.appsuite_code === row.appsuite_code ? { ...item, action_type: event.target.value as ActionType } : item))}>{Object.entries(actionLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></td>
          <td><label className="appsuite-routing-toggle"><input type="checkbox" checked={row.is_enabled} onChange={(event) => setClassifications((current) => current.map((item) => item.appsuite_code === row.appsuite_code ? { ...item, is_enabled: event.target.checked } : item))} />有効</label></td>
          <td><button type="button" className="secondary-button" onClick={() => void saveClassification(row)} disabled={busy}>保存</button></td>
        </tr>)}
        {!classifications.length && <tr><td colSpan={5} className="appsuite-routing-empty">分類設定を読み込んでいます。</td></tr>}
      </tbody></table></div>
      <p className="appsuite-routing-help">対象外に設定したコードは、対応依頼を作成しません。設定の変更は未処理の依頼に反映されます。</p>
    </section>

    <section className="appsuite-routing-card">
      <div className="appsuite-routing-card-heading"><div><h2>物件ごとの担当者</h2><p>同じ申請コードでも物件ごとに担当者を設定できます。</p></div><span>{assignments.length} 割当</span></div>
      <form className="appsuite-routing-assignment-form" onSubmit={(event) => void saveAssignment(event)}>
        <label>申請コード<select value={assignmentCode} onChange={(event) => setAssignmentCode(event.target.value)} required><option value="">選択してください</option>{enabledCodes.map((row) => <option key={row.appsuite_code} value={row.appsuite_code}>{row.appsuite_code}｜{row.display_name}</option>)}</select></label>
        <label>物件<select value={assignmentProperty} onChange={(event) => setAssignmentProperty(event.target.value)} required><option value="">選択してください</option>{properties.map((property) => <option key={property.asset_id} value={property.asset_id}>{property.asset_name}</option>)}</select></label>
        <label>担当者<select value={assignmentStaff} onChange={(event) => setAssignmentStaff(event.target.value)} required><option value="">選択してください</option>{staff.map((person) => <option key={person.user_id} value={person.user_id}>{staffName.get(person.user_id)}</option>)}</select></label>
        <button className="primary-button" type="submit" disabled={busy}>割当を保存</button>
      </form>
      <div className="appsuite-routing-table-wrap"><table className="appsuite-routing-table"><thead><tr><th>申請コード</th><th>物件</th><th>担当者</th><th>最終更新</th></tr></thead><tbody>
        {assignments.map((assignment) => <tr key={`${assignment.appsuite_code}:${assignment.property_id}`}><td><strong>{assignment.appsuite_code}</strong></td><td>{propertyName.get(assignment.property_id) ?? '物件未設定'}</td><td>{staffName.get(assignment.assigned_to) ?? '担当者未設定'}</td><td>{new Date(assignment.updated_at).toLocaleString('ja-JP')}</td></tr>)}
        {!assignments.length && <tr><td colSpan={4} className="appsuite-routing-empty">担当者の割当はまだありません。</td></tr>}
      </tbody></table></div>
      {!staff.length && <p className="appsuite-routing-help">有効なユーザーアカウントがありません。アカウント管理で利用状態と従業員の紐づけを確認してください。</p>}
      <p className="appsuite-routing-help">このルールを変更しても既存の依頼担当者は変わりません。すでに作成された依頼は、下の一覧から依頼ごとに割り当ててください。</p>
    </section>

    <section className="appsuite-routing-card">
      <div className="appsuite-routing-card-heading"><div><h2>未完了依頼の個別割当</h2><p>対応依頼ごとに担当者を選んで保存します。</p></div><span>{requests.length} 件</span></div>
      <div className="appsuite-routing-table-wrap"><table className="appsuite-routing-table appsuite-routing-request-table"><thead><tr><th>稟議番号</th><th>分類</th><th>物件・契約者</th><th>担当者</th><th /></tr></thead><tbody>
        {requests.map((request) => <tr key={request.change_request_id}>
          <td><strong>{request.source_record?.ringi_number ?? request.appsuite_code ?? '稟議番号未設定'}</strong><small>{request.status === 'on_hold' ? '保留中' : request.status === 'in_review' ? '確認中' : '未対応'}</small></td>
          <td>{request.classification_category === 'unclassified' ? '未分類' : request.classification_category === 'new_contract' ? '新規契約' : request.classification_category === 'change' ? '変更' : request.classification_category === 'termination' ? '解約' : request.classification_category === 'cancel' ? 'キャンセル' : 'その他'}</td>
          <td>{request.source_record?.property_name ?? '物件未設定'}<small>{request.source_record?.tenant_name ?? request.title}</small></td>
          <td><select aria-label={`${request.source_record?.ringi_number ?? request.change_request_id}の担当者`} value={requestAssignees[request.change_request_id] ?? ''} onChange={(event) => setRequestAssignees((current) => ({ ...current, [request.change_request_id]: event.target.value }))}><option value="">未割当</option>{staff.map((person) => <option key={person.user_id} value={person.user_id}>{staffName.get(person.user_id)}</option>)}</select></td>
          <td><button type="button" className="secondary-button" onClick={() => void saveRequestAssignee(request.change_request_id)} disabled={busy}>保存</button></td>
        </tr>)}
        {!requests.length && <tr><td colSpan={5} className="appsuite-routing-empty">未完了のAppSuite対応依頼はありません。</td></tr>}
      </tbody></table></div>
      <p className="appsuite-routing-help">表示対象は未完了のAppSuite依頼です。完了済みの依頼はこの一覧には表示しません。</p>
    </section>
  </main>;
}
