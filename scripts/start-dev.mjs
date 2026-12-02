import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sharedEnvDir = path.resolve(repoRoot, '..', '.local-config');
const args = process.argv.slice(2);
let port = 5173;
let expectedBranch;

for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === '--help' || arg === '-h') {
    console.log('Usage: node scripts/start-dev.mjs [--port <port>] [--expect-branch <branch>]');
    process.exit(0);
  }
  if (arg === '--port') {
    port = Number(args[index + 1]);
    index += 1;
    continue;
  }
  if (arg === '--expect-branch') {
    expectedBranch = args[index + 1];
    index += 1;
    continue;
  }
  console.error(`Unknown argument: ${arg}`);
  process.exit(2);
}

if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  console.error(`Invalid port: ${port}. Use an integer from 1024 to 65535.`);
  process.exit(2);
}

function gitValue(...gitArgs) {
  const result = spawnSync('git', ['-C', repoRoot, ...gitArgs], { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || `git ${gitArgs.join(' ')} failed`);
  }
  return result.stdout.trim();
}

function isPortAvailable(candidatePort) {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', (error) => {
      if (error.code === 'EADDRINUSE') resolve(false);
      else reject(error);
    });
    probe.listen(candidatePort, '127.0.0.1', () => {
      probe.close((error) => error ? reject(error) : resolve(true));
    });
  });
}

try {
  const gitRoot = path.resolve(gitValue('rev-parse', '--show-toplevel'));
  const normalize = (value) => process.platform === 'win32' ? value.toLowerCase() : value;
  if (normalize(gitRoot) !== normalize(repoRoot)) {
    throw new Error(`Launcher root does not match Git root. Launcher: ${repoRoot}; Git: ${gitRoot}`);
  }

  const branch = gitValue('branch', '--show-current') || '(detached HEAD)';
  const commit = gitValue('rev-parse', '--short', 'HEAD');
  console.log(`Repository: ${gitRoot}`);
  console.log(`Branch:     ${branch}`);
  console.log(`Commit:     ${commit}`);
  console.log(`URL:        http://127.0.0.1:${port}`);
  console.log(`Local env:  ${sharedEnvDir} (shared by sibling worktrees)`);

  if (expectedBranch && branch !== expectedBranch) {
    throw new Error(`Expected branch "${expectedBranch}", but this worktree is on "${branch}".`);
  }

  if (!await isPortAvailable(port)) {
    throw new Error(`Port ${port} is already in use. Check its owning process before opening the browser. On Windows: Get-NetTCPConnection -LocalPort ${port} -State Listen`);
  }

  const viteCli = path.join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!existsSync(viteCli)) {
    throw new Error(`Vite is not installed in this worktree. Run npm install in ${gitRoot}.`);
  }

  const server = spawn(process.execPath, [viteCli, '--host', '127.0.0.1', '--open', '--port', String(port), '--strictPort'], {
    cwd: gitRoot,
    env: { ...process.env, KANAME_ENV_DIR: sharedEnvDir },
    stdio: 'inherit',
  });

  server.once('error', (error) => {
    console.error(`Could not start Vite: ${error.message}`);
    process.exitCode = 1;
  });
  server.once('exit', (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0);
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
