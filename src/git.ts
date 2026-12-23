import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { TargetConfig } from './contracts.ts';
import { killGroup, run } from './exec.ts';
import { redact } from './store.ts';

const PROJECT_ROOT = resolve(import.meta.dirname, '..');
const GIT_TIMEOUT_MS = 2 * 60_000;
const SETUP_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_CAP = 5 * 1024 * 1024;
// Written into the worktree's git dir once setup succeeds, so a crash mid-setup reruns it.
const SETUP_MARKER = 'flakeguard-setup-done';
const ORPHAN_WAIT_MS = 10_000;
// The guard needs the whole assertion around a changed number, not just its neighbours.
const DIFF_CONTEXT = 25;

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await run(['git', ...args], { cwd, timeoutMs: GIT_TIMEOUT_MS, env: { GIT_TERMINAL_PROMPT: '0' } });
  if (result.code !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${result.timedOut ? 'timeout' : result.code}): ${result.stderr.trim()}`);
  }
  // A truncated diff or listing must never pass for the whole one.
  if (Buffer.byteLength(result.stdout) >= OUTPUT_CAP) throw new Error(`git ${args.join(' ')}: output too large`);
  return result.stdout;
}

// The shift key keeps a later shift from picking up an earlier one's branch for the same task.
function taskName(taskId: string, attempt: number, shiftKey: string): string {
  if (!/^[a-z0-9-]+$/.test(taskId)) throw new Error(`invalid task id: ${taskId}`);
  if (!/^[a-z0-9-]+$/.test(shiftKey)) throw new Error(`invalid shift key: ${shiftKey}`);
  if (!Number.isInteger(attempt) || attempt < 0) throw new Error(`invalid attempt: ${attempt}`);
  return `${taskId}-${shiftKey}-a${attempt}`;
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
  shiftKey: string,
  projectRoot = PROJECT_ROOT,
): Promise<{ path: string; branch: string; baseSha: string }> {
  const name = taskName(taskId, attempt, shiftKey);
  const path = worktreePath(projectRoot, name);
  const branch = `flakeguard/${name}`;
  // An empty config here stops a target's tsc or tsd walking up into FlakeGuard's strict tsconfig.json.
  mkdirSync(join(resolve(projectRoot), 'workspaces'), { recursive: true });
  writeFileSync(join(resolve(projectRoot), 'workspaces', 'tsconfig.json'), '{}');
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

// Only a process that names both the agent and this very worktree is ours to kill: pids get reused.
async function isOrphan(pid: number, path: string, agent: string): Promise<boolean> {
  const ps = await run(['ps', '-ww', '-o', 'command=', '-p', String(pid)], { cwd: PROJECT_ROOT, timeoutMs: GIT_TIMEOUT_MS });
  // Exit 1 without a word means no such process. Any other failure leaves the question open, and
  // resetting under an agent that may still be writing is worse than failing.
  if (ps.code !== 0 && (ps.code !== 1 || ps.stderr.trim() !== '')) {
    throw new Error(`cannot inspect pid ${pid}: ${ps.stderr.trim() || (ps.signal ?? ps.code)}`);
  }
  const paths = existsSync(path) ? [path, realpathSync(path)] : [path];
  return paths.some((own) => {
    const escaped = own.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // `…-a1` must not match `…-a10`.
    return new RegExp(`${escaped}(?![\\w-])`).test(ps.stdout) && ps.stdout.replaceAll(own, '').includes(agent);
  });
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

// A Tirion left running by a killed shift would keep writing into the worktree being reset.
async function killOrphan(path: string, agent: string): Promise<boolean> {
  const pidFile = join(path, '.flakeguard', 'tirion.pid');
  if (!existsSync(pidFile)) return false;
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  // Group 1 and below would signal far more than one child.
  const orphan = Number.isSafeInteger(pid) && pid > 1 && (await isOrphan(pid, path, agent));
  if (orphan) {
    killGroup(pid, 'SIGKILL');
    for (const deadline = Date.now() + ORPHAN_WAIT_MS; groupAlive(pid); await delay(20)) {
      if (Date.now() > deadline) throw new Error(`orphaned process group ${pid} did not exit`);
    }
  }
  rmSync(pidFile, { force: true });
  return orphan;
}

// The branch ref lives in the common git dir, where every other ref and lock belongs to someone else.
async function removeBranchLock(repo: string, branch: string): Promise<number> {
  const common = (await git(repo, 'rev-parse', '--git-common-dir')).trim();
  const lock = `${join(resolve(repo, common), 'refs', 'heads', branch)}.lock`;
  if (!existsSync(lock)) return 0;
  rmSync(lock, { force: true });
  return 1;
}

export async function reconcileWorktree(
  target: TargetConfig,
  taskId: string,
  attempt: number,
  shiftKey: string,
  checkpointSha: string | null,
  projectRoot = PROJECT_ROOT,
  agent = 'tirion',
): Promise<{ removedLocks: number; dirtyFiles: number; resetTo: string; killedOrphan: boolean }> {
  const name = taskName(taskId, attempt, shiftKey);
  const path = worktreePath(projectRoot, name);
  if (checkpointSha !== null && !/^[0-9a-f]{7,64}$/.test(checkpointSha)) {
    throw new Error(`invalid checkpoint sha: ${checkpointSha}`);
  }
  const killedOrphan = await killOrphan(path, agent);
  const branchLocks = await removeBranchLock(target.path, `flakeguard/${name}`);
  if (!(await isWorktree(path, `flakeguard/${name}`))) {
    // Nothing usable to repair: createWorktree rebuilds it.
    await git(target.path, 'worktree', 'prune');
    const base = checkpointSha ?? (await git(target.path, 'rev-parse', target.baseBranch)).trim();
    return { removedLocks: branchLocks, dirtyFiles: 0, resetTo: base, killedOrphan };
  }
  const removedLocks = branchLocks + removeLocks(await gitDir(path));
  await git(target.path, 'worktree', 'prune');
  const dirtyFiles = await countDirty(path);
  const resetTo = checkpointSha ?? (await mergeBase(path, target.baseBranch));
  await git(path, 'reset', '--hard', resetTo);
  await git(path, 'clean', '-fd', '-e', 'node_modules', '-e', 'dist');
  return { removedLocks, dirtyFiles, resetTo, killedOrphan };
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
  // Only here: -U would add patch text to the numstat listing.
  const patch = await diff(`--unified=${DIFF_CONTEXT}`, '--src-prefix=a/', '--dst-prefix=b/');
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

function ghOptions(cwd: string) {
  return { cwd, timeoutMs: GIT_TIMEOUT_MS, env: { GH_CONFIG_DIR: ghConfigDir(), GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' } };
}

const OpenPrs = z.array(z.object({ headRefName: z.string(), url: z.string() }));

export async function openPrBranches(target: TargetConfig, runner: typeof run = run): Promise<{ branch: string; url: string }[]> {
  if (target.prRepo === null) return [];
  const listed = await runner(
    ['gh', 'pr', 'list', '--repo', target.prRepo, '--state', 'open', '--limit', '200', '--json', 'headRefName,url'],
    ghOptions(target.path),
  );
  if (listed.code !== 0) throw new Error(`gh pr list failed: ${redact(listed.stderr.trim())}`);
  return OpenPrs.parse(JSON.parse(listed.stdout)).map(({ headRefName, url }) => ({ branch: headRefName, url }));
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
  const execOpts = ghOptions(path);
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
