import { existsSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { TargetConfig } from './contracts.ts';
import { run } from './exec.ts';
import { redact } from './store.ts';

const PROJECT_ROOT = resolve(import.meta.dirname, '..');
const GIT_TIMEOUT_MS = 2 * 60_000;
const SETUP_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_CAP = 5 * 1024 * 1024;
// Written into the worktree's git dir once setup succeeds, so a crash mid-setup reruns it.
const SETUP_MARKER = 'flakeguard-setup-done';

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await run(['git', ...args], { cwd, timeoutMs: GIT_TIMEOUT_MS, env: { GIT_TERMINAL_PROMPT: '0' } });
  if (result.code !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${result.timedOut ? 'timeout' : result.code}): ${result.stderr.trim()}`);
  }
  // A truncated diff or listing must never pass for the whole one.
  if (Buffer.byteLength(result.stdout) >= OUTPUT_CAP) throw new Error(`git ${args.join(' ')}: output too large`);
  return result.stdout;
}

function taskName(taskId: string, attempt: number): string {
  if (!/^[a-z0-9-]+$/.test(taskId)) throw new Error(`invalid task id: ${taskId}`);
  if (!Number.isInteger(attempt) || attempt < 0) throw new Error(`invalid attempt: ${attempt}`);
  return `${taskId}-a${attempt}`;
}

function worktreePath(projectRoot: string, name: string): string {
  return join(resolve(projectRoot), 'workspaces', 'tasks', name);
}

// Without this check, git run in a half-made worktree would act on whichever repository encloses it.
async function isWorktree(path: string, branch: string): Promise<boolean> {
  if (!existsSync(join(path, '.git'))) return false;
  try {
    const out = await git(path, 'rev-parse', '--show-toplevel', '--abbrev-ref', 'HEAD');
    const [top = '', head] = out.split('\n');
    return realpathSync(top) === realpathSync(path) && head === branch;
  } catch {
    return false;
  }
}

async function gitDir(path: string): Promise<string> {
  return (await git(path, 'rev-parse', '--absolute-git-dir')).trim();
}

async function mergeBase(path: string, baseBranch: string): Promise<string> {
  return (await git(path, 'merge-base', 'HEAD', baseBranch)).trim();
}

async function addWorktree(target: TargetConfig, path: string, branch: string): Promise<void> {
  rmSync(path, { recursive: true, force: true });
  await git(target.path, 'worktree', 'prune');
  const existing = await git(target.path, 'branch', '--list', branch);
  const args = existing.trim() === '' ? ['-b', branch, path, target.baseBranch] : [path, branch];
  // Forced twice: a killed `worktree add` leaves its registration locked, which prune keeps.
  await git(target.path, 'worktree', 'add', '-f', '-f', ...args);
}

async function runSetup(target: TargetConfig, path: string): Promise<void> {
  for (const argv of target.setup) {
    const result = await run(argv, { cwd: path, timeoutMs: SETUP_TIMEOUT_MS });
    if (result.code !== 0) {
      const why = result.timedOut ? 'timeout' : result.code;
      throw new Error(`setup "${argv.join(' ')}" failed (${why}): ${result.stderr.slice(-1000)}`);
    }
  }
}

export async function createWorktree(
  target: TargetConfig,
  taskId: string,
  attempt: number,
  projectRoot = PROJECT_ROOT,
): Promise<{ path: string; branch: string; baseSha: string }> {
  const name = taskName(taskId, attempt);
  const path = worktreePath(projectRoot, name);
  const branch = `flakeguard/${name}`;
  // Without the marker nothing has worked in there yet, and its checkout may be partial: rebuild it.
  const ready = (await isWorktree(path, branch)) && existsSync(join(await gitDir(path), SETUP_MARKER));
  if (!ready) {
    await addWorktree(target, path, branch);
    await runSetup(target, path);
    writeFileSync(join(await gitDir(path), SETUP_MARKER), '');
  }
  return { path, branch, baseSha: await mergeBase(path, target.baseBranch) };
}

function removeLocks(dir: string): number {
  const locks = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.lock'));
  for (const lock of locks) rmSync(join(dir, lock), { force: true });
  return locks.length;
}

async function countDirty(path: string): Promise<number> {
  const out = await git(path, 'status', '--porcelain', '-z', '--no-renames', '--untracked-files=all');
  const kept = /^\?\? (?:[^\0]*\/)?(?:node_modules|dist)(?:\/|$)/;
  return out.split('\0').filter((entry) => entry !== '' && !kept.test(entry)).length;
}

export async function reconcileWorktree(
  target: TargetConfig,
  taskId: string,
  attempt: number,
  checkpointSha: string | null,
  projectRoot = PROJECT_ROOT,
): Promise<{ removedLocks: number; dirtyFiles: number; resetTo: string }> {
  const name = taskName(taskId, attempt);
  const path = worktreePath(projectRoot, name);
  if (checkpointSha !== null && !/^[0-9a-f]{7,64}$/.test(checkpointSha)) {
    throw new Error(`invalid checkpoint sha: ${checkpointSha}`);
  }
  if (!(await isWorktree(path, `flakeguard/${name}`))) {
    // Nothing usable to repair: createWorktree rebuilds it.
    await git(target.path, 'worktree', 'prune');
    const base = checkpointSha ?? (await git(target.path, 'rev-parse', target.baseBranch)).trim();
    return { removedLocks: 0, dirtyFiles: 0, resetTo: base };
  }
  const removedLocks = removeLocks(await gitDir(path));
  await git(target.path, 'worktree', 'prune');
  const dirtyFiles = await countDirty(path);
  const resetTo = checkpointSha ?? (await mergeBase(path, target.baseBranch));
  await git(path, 'reset', '--hard', resetTo);
  await git(path, 'clean', '-fd', '-e', 'node_modules', '-e', 'dist');
  return { removedLocks, dirtyFiles, resetTo };
}

export async function commitAll(path: string, message: string): Promise<string | null> {
  await git(path, 'add', '-A');
  // Scratch files and installed dependencies are never part of a fix, ignored by the target or not.
  await git(path, 'reset', '-q', '--', ':(glob)**/.flakeguard/**', ':(glob)**/node_modules', ':(glob)**/node_modules/**');
  if ((await git(path, 'diff', '--cached', '--name-only')) === '') return null;
  await git(path, 'commit', '--no-gpg-sign', '-m', message);
  return (await git(path, 'rev-parse', 'HEAD')).trim();
}

export async function diffFor(
  path: string,
  baseSha: string,
): Promise<{ patch: string; files: { path: string; added: number; removed: number }[] }> {
  // --text and the explicit prefixes keep user config and attributes from hiding lines from the guard.
  const diff = (...format: string[]): Promise<string> =>
    git(path, 'diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--text', ...format, baseSha, 'HEAD', '--');
  const patch = await diff('--src-prefix=a/', '--dst-prefix=b/');
  const numstat = await diff('--numstat', '-z');
  const files = numstat
    .split('\0')
    .filter((entry) => entry !== '')
    .map((entry) => {
      const [added = '', removed = '', ...name] = entry.split('\t');
      // Binary files report "-".
      return { path: name.join('\t'), added: Number.parseInt(added, 10) || 0, removed: Number.parseInt(removed, 10) || 0 };
    });
  return { patch, files };
}

export async function removeWorktree(target: TargetConfig, path: string): Promise<void> {
  if (existsSync(path)) await git(target.path, 'worktree', 'remove', '--force', path);
  await git(target.path, 'worktree', 'prune');
}

function ghConfigDir(): string {
  const configHome = process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
  return process.env.GH_CONFIG_DIR ?? join(configHome, 'gh');
}

export async function openDraftPr(
  opts: { target: TargetConfig; path: string; branch: string; title: string; body: string },
  runner: typeof run = run,
): Promise<string> {
  const { target, path, branch, title, body } = opts;
  if (target.prRepo === null || !/^[\w.-]+\/[\w.-]+$/.test(target.prRepo)) {
    throw new Error(`no valid prRepo for target ${target.name}`);
  }
  if (!/^flakeguard\/[a-z0-9-]+$/.test(branch)) throw new Error(`refusing to push branch: ${branch}`);
  const execOpts = {
    cwd: path,
    timeoutMs: GIT_TIMEOUT_MS,
    env: { GH_CONFIG_DIR: ghConfigDir(), GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' },
  };
  const push = await runner(['git', 'push', 'origin', `refs/heads/${branch}:refs/heads/${branch}`], execOpts);
  if (push.code !== 0) throw new Error(`git push failed: ${redact(push.stderr.trim())}`);
  const created = await runner(
    [
      'gh', 'pr', 'create', '--draft', '--repo', target.prRepo, '--head', branch, '--base', target.baseBranch,
      '--title', redact(title), '--body', redact(body),
    ],
    execOpts,
  );
  // After a crash the PR may already be open; gh then fails and names it.
  const output = created.code === 0 ? created.stdout : created.stderr;
  const url = /https:\/\/\S+\/pull\/\d+/.exec(output)?.[0];
  if (url === undefined || (created.code !== 0 && !output.includes('already exists'))) {
    throw new Error(`gh pr create failed: ${redact(created.stderr.trim())}`);
  }
  return url;
}
