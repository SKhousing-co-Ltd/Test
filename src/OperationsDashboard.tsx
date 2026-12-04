import { useEffect, useState } from 'react';
import { NavLink } from 'react-router-dom';
import { supabase } from './lib/supabase';

type PropertySummary = {
  id: string;
  name: string;
  shortName: string | null;
  officeUnits: number;
  occupiedOfficeUnits: number;
  monthlyTotal: number;
};

type PropertySummaryRecord = {
  property_id: string;
  property_name: string;
  short_name: string | null;
  office_unit_count: number;
  occupied_office_unit_count: number;
  monthly_total_amount: number | string;
};

type AppKey = 'desknet' | 'jinjer' | 'line' | 'bill_one';
type AppLinkRecord = { app_key: AppKey; target_url: string | null };
type DashboardInfoAttachment = { id: string; file_name: string; storage_path: string; file_size: number };
type DashboardInfoPost = { id: string; title: string; content: string; created_at: string; attachments: DashboardInfoAttachment[] };

const externalServices = [
  { key: 'desknet', name: "desknet's NEO", description: '社内ポータル・ワークフロー', mark: 'D', tone: 'blue' },
  { key: 'jinjer', name: 'ジンジャー', description: '人事・勤怠', mark: 'J', tone: 'orange' },
  { key: 'line', name: 'LINE', description: '社内連絡', mark: 'L', tone: 'green' },
  { key: 'bill_one', name: 'Bill One', description: '請求書管理', mark: 'B', tone: 'purple' },
] as const;

const yen = new Intl.NumberFormat('ja-JP', { style: 'currency', currency: 'JPY', maximumFractionDigits: 0 });
const dateLabel = new Intl.DateTimeFormat('ja-JP', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });

function tokyoDate(date: Date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

export function OperationsDashboard({ userName }: { userName: string }) {
  const [properties, setProperties] = useState<PropertySummary[]>([]);
  const [appLinks, setAppLinks] = useState<Partial<Record<AppKey, string | null>>>({});
  const [infoPosts, setInfoPosts] = useState<DashboardInfoPost[]>([]);
  const [infoFileUrls, setInfoFileUrls] = useState<Record<string, string>>({});
  const [infoLoading, setInfoLoading] = useState(true);
  const [infoError, setInfoError] = useState('');
  const [requestCount, setRequestCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [requestLoading, setRequestLoading] = useState(true);
  const [error, setError] = useState('');
  const [requestError, setRequestError] = useState('');

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (!supabase) {
        setError('データベースに接続できません。');
        setRequestError('データベースに接続できません。');
        setLoading(false);
        setRequestLoading(false);
        setInfoLoading(false);
        return;
      }

      const [summaryResult, linksResult, teamResult, infoResult] = await Promise.all([
        supabase.rpc('rent_roll_dashboard_summary', { p_as_of_date: tokyoDate(new Date()) }),
        supabase.from('dashboard_external_app_link').select('app_key, target_url'),
        supabase.rpc('current_account_department_user_ids'),
        supabase.from('dashboard_info_post')
          .select('id, title, content, created_at, attachments:dashboard_info_post_attachment(id, file_name, storage_path, file_size)')
          .eq('is_visible', true)
          .order('created_at', { ascending: false })
          .limit(5),
      ]);
      if (cancelled) return;
      if (summaryResult.error) {
        setError('レントロールを読み込めませんでした。');
      } else {
        setProperties(((summaryResult.data ?? []) as PropertySummaryRecord[]).map((property) => ({
          id: property.property_id,
          name: property.property_name,
          shortName: property.short_name,
          officeUnits: Number(property.office_unit_count),
          occupiedOfficeUnits: Number(property.occupied_office_unit_count),
          monthlyTotal: Number(property.monthly_total_amount),
        })));
      }

      if (linksResult.error) setError((current) => current ? `${current} 業務アプリのリンク設定も読み込めませんでした。` : '業務アプリのリンク設定を読み込めませんでした。');
      else setAppLinks(Object.fromEntries(((linksResult.data ?? []) as AppLinkRecord[]).map((link) => [link.app_key, link.target_url])));

      if (infoResult.error) setInfoError('Info投稿を読み込めませんでした。');
      else {
        const posts = (infoResult.data ?? []) as DashboardInfoPost[];
        setInfoPosts(posts);
        const paths = [...new Set(posts.flatMap((post) => post.attachments.map((attachment) => attachment.storage_path)))];
        if (paths.length) {
          const { data: signedFiles, error: signedError } = await supabase.storage.from('dashboard-info-files').createSignedUrls(paths, 3600);
          if (cancelled) return;
          if (signedError) setInfoError('Info投稿の添付ファイルを読み込めませんでした。');
          else {
            const urlMap: Record<string, string> = {};
            (signedFiles ?? []).forEach((file) => { if (file.path && file.signedUrl) urlMap[file.path] = file.signedUrl; });
            setInfoFileUrls(urlMap);
          }
        }
      }
      setInfoLoading(false);

      if (teamResult.error) {
        setRequestError('部署の担当依頼件数を取得できませんでした。');
      } else {
        const assigneeIds = [...new Set(((teamResult.data ?? []) as Array<{ assignee_user_id: string }>).map((row) => row.assignee_user_id).filter(Boolean))];
        if (!assigneeIds.length) {
          setRequestCount(0);
        } else {
          const statuses = ['open', 'in_review', 'on_hold'];
          const otherRequests = supabase.from('change_request')
            .select('change_request_id', { count: 'exact', head: true })
            .in('status', statuses)
            .neq('source_type', 'desknets')
            .in('assigned_to', assigneeIds);
          const approvedAppSuiteRequests = supabase.from('change_request')
            .select('change_request_id, source_record:appsuite_record!source_appsuite_record_id!inner(appsuite_record_id)', { count: 'exact', head: true })
            .in('status', statuses)
            .eq('source_type', 'desknets')
            .eq('source_record.president_approval_status', '社長決裁済')
            .not('source_record.ringi_number', 'is', null)
            .neq('source_record.ringi_number', '')
            .in('assigned_to', assigneeIds);
          const [otherResult, appSuiteResult] = await Promise.all([otherRequests, approvedAppSuiteRequests]);
          if (cancelled) return;
          if (otherResult.error || appSuiteResult.error) setRequestError('部署の対応依頼件数を取得できませんでした。');
          else setRequestCount((otherResult.count ?? 0) + (appSuiteResult.count ?? 0));
        }
      }
      setLoading(false);
      setRequestLoading(false);
    };
    void load();
    return () => { cancelled = true; };
  }, []);

  const totalOfficeUnits = properties.reduce((total, property) => total + property.officeUnits, 0);
  const occupiedOfficeUnits = properties.reduce((total, property) => total + property.occupiedOfficeUnits, 0);
  const monthlyTotal = properties.reduce((total, property) => total + property.monthlyTotal, 0);
  const totalOccupancy = totalOfficeUnits ? Math.round((occupiedOfficeUnits / totalOfficeUnits) * 1000) / 10 : 0;

  return <section className="operations-dashboard dashboard-mock">
    <header className="dashboard-mock-welcome">
      <div>
        <p className="dashboard-mock-date">{dateLabel.format(new Date())}</p>
        <h2>{userName}さん、お疲れさまです</h2>
        <p>今日の業務と、全体のお知らせを確認できます。</p>
      </div>
    </header>
    {error && <p className="notice">{error}</p>}
    {requestError && <p className="notice">{requestError}</p>}

    <div className="dashboard-mock-top-grid">
      <article className="dashboard-mock-card dashboard-task-card">
        <div className="dashboard-mock-card-heading">
          <div className="dashboard-mock-heading-icon task-icon">✓</div>
          <div><p className="dashboard-mock-eyebrow">YOUR TEAM</p><h3>部署の対応依頼</h3></div>
          <span className="dashboard-task-count">{requestLoading ? '…' : requestCount ?? '—'}<small>件</small></span>
        </div>
        <p className="dashboard-mock-description">部署に割り当てられた未完了の依頼件数を表示します。</p>
        <NavLink className="dashboard-mock-action" to="/change-requests">対応依頼を開く <span>→</span></NavLink>
      </article>

      <article className="dashboard-mock-card dashboard-announcements-card">
        <div className="dashboard-mock-section-heading">
          <div><p className="dashboard-mock-eyebrow">FOR EVERYONE</p><h3>Info</h3></div>
          <span className="dashboard-mock-top-five">最新5件</span>
        </div>
        {infoLoading ? <p className="dashboard-info-placeholder">Infoを読み込んでいます…</p> : infoError ? <p className="dashboard-info-placeholder">{infoError}</p> : infoPosts.length === 0 ? <p className="dashboard-info-placeholder">現在、周知事項はありません。</p> : <div className="dashboard-info-feed">
          {infoPosts.map((post) => <article className="dashboard-info-feed-item" key={post.id}>
            <div className="dashboard-info-feed-heading"><strong>{post.title}</strong><time dateTime={post.created_at}>{new Date(post.created_at).toLocaleDateString('ja-JP')}</time></div>
            <p>{post.content}</p>
            {post.attachments.length > 0 && <ul>{post.attachments.map((attachment) => <li key={attachment.id}>{infoFileUrls[attachment.storage_path]
              ? <a href={infoFileUrls[attachment.storage_path]} target="_blank" rel="noopener noreferrer">{attachment.file_name}</a>
              : <span>{attachment.file_name}</span>}</li>)}</ul>}
          </article>)}
        </div>}
      </article>
    </div>

    <article className="dashboard-mock-card dashboard-links-card">
      <div className="dashboard-mock-section-heading">
        <div><p className="dashboard-mock-eyebrow">QUICK LINKS</p><h3>業務アプリ</h3></div>
      </div>
      <div className="dashboard-service-grid">
        {externalServices.map((service) => {
          const targetUrl = appLinks[service.key];
          const contents = <><span className={`dashboard-service-mark ${service.tone}`}>{service.mark}</span><span className="dashboard-service-copy"><strong>{service.name}</strong><small>{targetUrl ? service.description : 'リンク先未設定'}</small></span><span className="dashboard-service-open" aria-hidden="true">↗</span></>;
          return targetUrl
            ? <a className="dashboard-service-link" href={targetUrl} target="_blank" rel="noopener noreferrer" key={service.key}>{contents}</a>
            : <div className="dashboard-service-link is-unconfigured" key={service.key} aria-label={`${service.name}のリンク先は管理者が設定します`}>{contents}</div>;
        })}
      </div>
      <p className="dashboard-mock-footnote">リンク先は管理者コンソールで設定します。</p>
    </article>

    <article className="dashboard-mock-card dashboard-rent-roll-card">
      <div className="dashboard-mock-section-heading dashboard-rent-roll-heading">
        <div><p className="dashboard-mock-eyebrow">RENT ROLL</p><h3>レントロールのサマリ</h3><p className="dashboard-mock-description">事務所区画のみ。月額総計は賃料・共益費・駐車場代・その他月額分を含みます。</p></div>
        <NavLink className="dashboard-mock-text-link" to="/rent-roll">レントロールを見る <span>→</span></NavLink>
      </div>
      <div className="dashboard-rent-roll-table-wrap">
        <table className="dashboard-rent-roll-table">
          <thead><tr><th>ビル</th><th>事務所稼働率</th><th>入居区画</th><th>月額総計</th></tr></thead>
          <tbody>
            <tr className="dashboard-rent-roll-total">
              <th scope="row">全体</th>
              <td><div className="dashboard-occupancy-cell"><span className="dashboard-occupancy-track"><i style={{ width: `${totalOccupancy}%` }} /></span><strong>{totalOccupancy}%</strong></div></td>
              <td>{occupiedOfficeUnits}<span className="dashboard-unit-total"> / {totalOfficeUnits}区画</span></td>
              <td className="dashboard-yen-cell">{yen.format(monthlyTotal)}</td>
            </tr>
            {loading && <tr><td colSpan={4} className="dashboard-rent-roll-empty">レントロールを読み込んでいます…</td></tr>}
            {!loading && properties.map((property) => {
              const occupancy = property.officeUnits
                ? Math.round((property.occupiedOfficeUnits / property.officeUnits) * 1000) / 10
                : null;
              return <tr key={property.id}>
                <th scope="row">{property.shortName || property.name}</th>
                <td><div className="dashboard-occupancy-cell"><span className="dashboard-occupancy-track"><i style={{ width: `${occupancy ?? 0}%` }} /></span><strong>{occupancy == null ? '—' : `${occupancy}%`}</strong></div></td>
                <td>{property.occupiedOfficeUnits}<span className="dashboard-unit-total"> / {property.officeUnits}区画</span></td>
                <td className="dashboard-yen-cell">{yen.format(property.monthlyTotal)}</td>
              </tr>;
            })}
            {!loading && !properties.length && <tr><td colSpan={4} className="dashboard-rent-roll-empty">表示対象のビルがありません。</td></tr>}
          </tbody>
        </table>
      </div>
      <p className="dashboard-mock-footnote">稼働率 ＝ 入居中・退去予定の事務所区画 ÷ 事務所区画数</p>
    </article>
  </section>;
}
