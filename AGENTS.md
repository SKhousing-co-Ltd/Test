# Git 運用

- GitHubへのリモート操作は、Windows Credential Manager を参照できるホスト権限で実行する。隔離環境のみで `git push` や `git ls-remote` を実行すると、`SEC_E_NO_CREDENTIALS` になる場合がある。
- ステージングは `git add .` を使わず、実装対象のファイルを明示して行う。診断ログ・生成物は `.gitignore` の対象とする。
- コミット前に `git diff --cached --check` を実行し、必要に応じてビルドを確認する。
- 通常の手順は「変更を確認 → 対象ファイルのみステージング → コミット → 現在のブランチを origin へプッシュ」とする。

## DB 構成確認

- DB、Supabase、Migration、テーブル、カラム、RLS、関数、ビュー、インデックスなどに関係する調査・実装を開始する前に、必ず [`docs/database-current-schema.md`](docs/database-current-schema.md) を読む。
- 現在のDB構成はリモートDBを正とし、`supabase/migrations/` は変更履歴として扱う。古いMigrationだけから現行の名称や構造を推測しない。

## Repository and worktree selection

- `C:\Users\本庄幸人\source\repos\kikan-system` is the registered Git base. It is not automatically the code-editing target; Orca task worktrees are linked worktrees of this repository.
- Treat the registered Git base as repository-registration and shared Git metadata location. Do not edit source files or start the local development server there unless it is explicitly selected as the active worktree.
- The active editing target is the exact worktree reported by `orca worktree current --json`. Do not infer the target from the registered Git base or from a previous task.
- Before editing or running Git commands, confirm `git rev-parse --show-toplevel`, `git branch --show-current`, and `git status --short --branch` in the selected worktree.
- Scope Git commands to the selected worktree. Preserve unrelated changes and stage only named implementation files.
- For GitHub remote operations, use a host environment that can access Windows Credential Manager. A sandbox filesystem permission does not provide Git credentials.

## Local development server

- Start the server from the selected worktree with `npm run dev` (port 5173) or `npm run dev:pr` (port 5174). Do not start it from the registered Git base unless that is the selected worktree.
- The launcher prints the resolved repository root, branch, commit, and URL. It refuses to start if the requested port is already in use; identify the owning process and confirm its worktree before opening the browser.
- The launcher uses Vite's strict port mode so it cannot silently move to another port and leave the browser pointed at a different worktree's server.
- `npm run dev` and `npm run dev:pr` load local Vite variables from `C:\Users\本庄幸人\orca\workspaces\kikan-system\.local-config`, shared by sibling task worktrees. Keep `.env.local` there; it is outside the Git repository and is not committed.
- The dev launcher sets this shared env directory automatically. Production/build commands continue using Vite's default environment loading from the selected repository.
