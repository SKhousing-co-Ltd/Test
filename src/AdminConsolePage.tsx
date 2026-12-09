import { Suspense, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { RouteLoadingFallback } from './RouteLoadingFallback';
import './AdminConsolePage.css';
import type { AccountRole } from './lib/contract-capabilities';

type AdminConsoleProfile = {
  email: string;
  role: AccountRole;
  employee?: { employee_name: string } | null;
};

const adminItems = [
  { to: '/admin/accounting-codes', icon: '¥', title: '会計コード', description: 'KANAMEISAI連携用の勘定科目・科目別補助コードを管理します。', category: '会計連携' },
  { to: '/admin/development', icon: '◇', title: '開発中の機能', description: '仕様確認中の業務機能を管理者コンソール内で確認します。', category: '開発・検証' },
  { to: '/appsuite-sync', icon: '⇄', title: 'AppSuite同期', description: 'AppSuiteのアプリ情報を確認し、取得内容を確認してから同期します。', category: '外部サービス連携' },
  { to: '/admin/appsuite-request-routing', icon: '⇄', title: '対応依頼の分類・担当設定', description: '稟議コードの分類と物件ごとの担当者割当を管理します。', category: '対応依頼' },
  { to: '/accounts', icon: '♙', title: 'アカウント管理', description: '利用者、担当者、権限、利用状態を管理します。', category: 'ユーザー・権限' },
  { to: '/admin/user-feedback', icon: '✉', title: '利用者の意見', description: '利用者から寄せられた意見と添付画像を確認します。', category: '利用者サポート' },
  { to: '/admin/assets', icon: '⌂', title: '物件登録', description: '物件の基本情報を登録・更新します。', category: '物件マスタ' },
  { to: '/settings/tenant-billing', icon: '⚙', title: 'テナント請求設定', description: 'テナント請求に関するシステム設定を管理します。', category: '請求設定' },
  { to: '/admin/dashboard-app-links', icon: '↗', title: '業務アプリのリンク設定', description: 'ダッシュボードに表示する業務アプリの接続先を設定します。', category: 'ダッシュボード' },
  { to: '/admin/dashboard-info', icon: 'ℹ', title: 'Info投稿', description: 'ダッシュボードに表示する周知投稿と添付ファイルを管理します。', category: 'ダッシュボード' },
  { to: '/admin/schema-explorer', icon: '◎', title: 'スキーマ探索', description: 'データベースのテーブル構成と関連を確認します。', category: 'システム情報' },
  { to: '/admin/case-progress-migration', icon: '⇄', title: '案件移行検証', description: '案件移行データの確認と検証を行います。', category: 'データ移行' },
  { to: '/admin/parking-fee-cleanup', icon: '¥', title: '駐車料金一括整備', description: '駐車料金や契約終了日をまとめて整備します。', category: 'データ整備' },
  { to: '/rent-roll/reconciliation', icon: '◎', title: 'レントロール整合性確認', description: '取込データとレントロールの整合性を確認します。', category: 'データ整備' },
];

const routeTitles = new Map([
  ...adminItems.map((item) => [item.to, item.title] as const),
  ['/admin/development/deposits', '敷金管理'],
  ['/admin/development/brokerage-fees', '仲介料管理'],
  ['/admin/development/garage-certificates', '車庫証明発行管理'],
  ['/admin/development/security-cards', 'セキュリティカード発注管理'],
  ['/admin/development/vending-machines', '自販機管理'],
  ['/admin/development/utility-trends', '公共料金推移'],
  ['/admin/development/utility-balance', '公共料金収支'],
]);

export function AdminConsoleLayout({ profile, onSignOut }: { profile: AdminConsoleProfile; onSignOut: () => Promise<void> }) {
  const [sidebarPinned, setSidebarPinned] = useState(() => localStorage.getItem('admin-sidebar-pinned') !== 'false');
  const location = useLocation();
  const navigate = useNavigate();
  const pageTitle = location.pathname === '/admin-console' ? 'コンソール概要' : routeTitles.get(location.pathname) ?? '管理者コンソール';
  const userName = profile.employee?.employee_name ?? profile.email;
  const visibleItems = adminItems;
  const roleName = 'システム管理者';

  const logout = async () => {
    await onSignOut();
    navigate('/login', { replace: true });
  };
  const updateSidebarPinned = (next: boolean) => { setSidebarPinned(next); localStorage.setItem('admin-sidebar-pinned', String(next)); };

  return (
    <div className={`admin-console-shell ${sidebarPinned ? 'admin-sidebar-pinned' : 'admin-sidebar-unpinned'}`}>
      <aside className="admin-console-sidebar">
        <button type="button" className={`admin-console-pin ${sidebarPinned ? 'is-pinned' : 'is-unpinned'}`} aria-pressed={sidebarPinned} aria-label={sidebarPinned ? 'サイドバーのピン留めを解除' : 'サイドバーをピン留め'} title={sidebarPinned ? 'ピン留め中（クリックで解除）' : 'ピン留めする'} onClick={() => updateSidebarPinned(!sidebarPinned)}><span aria-hidden="true">📌</span></button>
        <NavLink to="/admin-console" className="admin-console-brand">
          <span className="admin-console-brand-mark">要</span><span>KANAME</span>
        </NavLink>
        <p className="admin-console-nav-label">ADMINISTRATION</p>
        <nav className="admin-console-nav" aria-label="管理者メニュー">
          <NavLink to="/admin-console" end className={({ isActive }) => `admin-console-nav-item${isActive ? ' active' : ''}`}><span>▦</span>コンソール概要</NavLink>
          {visibleItems.map((item) => (
            <NavLink key={item.to} to={item.to} className={({ isActive }) => `admin-console-nav-item${isActive ? ' active' : ''}`}>
              <span>{item.icon}</span>{item.title}
            </NavLink>
          ))}
        </nav>
        <div className="admin-console-sidebar-footer">
          <NavLink to="/dashboard" className="admin-console-portal-link">← 業務画面へ戻る</NavLink>
          <div className="admin-console-user"><span className="admin-console-avatar">{userName.slice(0, 1)}</span><span><strong>{userName}</strong><small>{roleName}</small></span></div>
          <button type="button" className="admin-console-logout" onClick={() => void logout()}>ログアウト</button>
        </div>
      </aside>

      <div className="admin-console-workspace">
        <header className="admin-console-topbar">
          <p>管理者コンソール <span>/</span> <strong>{pageTitle}</strong></p>
          <span className="admin-console-role">● {roleName}権限</span>
        </header>
        <main className="admin-console-content"><Suspense fallback={<RouteLoadingFallback />}><Outlet /></Suspense></main>
      </div>
    </div>
  );
}

export function AdminConsoleHomePage({ role = 'admin' }: { role?: AccountRole }) {
  const visibleItems = adminItems;
  return (
    <section className="admin-console-home">
      <header className="admin-console-page-heading">
        <p className="section-kicker">ADMINISTRATION</p>
        <h1>管理者コンソール</h1>
        <p>システムの設定とアカウントを管理します。</p>
      </header>

      <section className="admin-console-welcome">
        <div><p className="admin-console-kicker">ADMIN WORKSPACE</p><h2>管理業務の入口</h2><p>管理項目を選択して、各設定・管理画面へ進んでください。</p></div>
        <div className="admin-console-summary"><strong>{visibleItems.length} 項目</strong><span>{role === 'admin' ? '管理者専用メニュー' : '利用可能な管理機能'}</span></div>
      </section>

      <div className="admin-console-section-heading"><div><h2>設定・管理</h2><p>管理者権限で利用できる項目です。</p></div><span>ADMIN TOOLS</span></div>
      <div className="admin-console-cards">
        {visibleItems.map((item) => (
          <NavLink key={item.to} to={item.to} className="admin-console-card">
            <span className="admin-console-card-top"><span className="admin-console-card-icon">{item.icon}</span><span className="admin-console-card-arrow">↗</span></span>
            <strong>{item.title}</strong>
            <span className="admin-console-card-description">{item.description}</span>
            <span className="admin-console-card-category"><i />{item.category}</span>
          </NavLink>
        ))}
      </div>
      <p className="admin-console-info"><span>ⓘ</span> 業務上の所属・役割は、システム権限とは別に管理します。</p>
    </section>
  );
}
