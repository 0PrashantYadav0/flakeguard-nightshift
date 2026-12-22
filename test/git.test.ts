import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import type { TargetConfig } from '../src/contracts.ts';
import type { run, RunResult } from '../src/exec.ts';
import { commitAll, createWorktree, diffFor, git, openDraftPr, reconcileWorktree, removeWorktree } from '../src/git.ts';
import { checkDiff } from '../src/guard.ts';

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'flakeguard-git-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  const root = join(dir, 'project');
  mkdirSync(repo);
  await git(repo, 'init', '-q', '-b', 'main');
  await git(repo, 'config', 'user.name', 'Test');
  await git(repo, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-q', '--no-gpg-sign', '-m', 'base');
  const target: TargetConfig = {
    name: 'demo',
    path: repo,
    baseBranch: 'main',
    prRepo: 'acme/demo',
    // Appends, so a rerun of setup is visible.
    setup: [[process.execPath, '-e', "require('node:fs').appendFileSync('.git-setup.log', 'x')"]],
    runner: 'node',
    testDirs: ['.'],
    protectedPaths: [],
    sonar: null,
    jitterMs: 0,
    iterationsPerCycle: 1,
    verifyRuns: 1,
    maxAttempts: 1,
  };
  return { repo, root, target };
}

const setupLog = (path: string): string => readFileSync(join(path, '.git-setup.log'), 'utf8');

test('git throws on a non-zero exit', async () => {
  await assert.rejects(git(tmpdir(), 'not-a-command'), /git not-a-command failed/);
});

test('createWorktree branches from base, runs setup once and reuses the worktree', async (t) => {
  const { repo, root, target } = await fixture(t);
  const first = await createWorktree(target, 'lost-event', 1, root);
  assert.equal(first.path, join(root, 'workspaces', 'tasks', 'lost-event-a1'));
  assert.equal(first.branch, 'flakeguard/lost-event-a1');
  assert.equal(first.baseSha, (await git(repo, 'rev-parse', 'main')).trim());
  assert.deepEqual(await createWorktree(target, 'lost-event', 1, root), first);
  assert.equal(setupLog(first.path), 'x');

  await removeWorktree(target, first.path);
  assert.equal(existsSync(first.path), false);
  await createWorktree(target, 'lost-event', 1, root);
  assert.equal(setupLog(first.path), 'x');
});

test('a failing setup throws and is retried on the next call', async (t) => {
  const { root, target } = await fixture(t);
  const broken = { ...target, setup: [[process.execPath, '-e', 'process.exit(2)']] };
  await assert.rejects(createWorktree(broken, 'a', 1, root), /setup .* failed \(2\)/);
  const { path } = await createWorktree(target, 'a', 1, root);
  assert.equal(setupLog(path), 'x');
});

test('createWorktree rebuilds a locked worktree left by a killed add', async (t) => {
  const { repo, root, target } = await fixture(t);
  const first = await createWorktree({ ...target, setup: [] }, 'a', 1, root);
  const adminDir = (await git(first.path, 'rev-parse', '--absolute-git-dir')).trim();
  rmSync(join(adminDir, 'flakeguard-setup-done'));
  await git(repo, 'worktree', 'lock', first.path);
  rmSync(join(first.path, 'a.ts'));
  await createWorktree(target, 'a', 1, root);
  assert.equal(existsSync(join(first.path, 'a.ts')), true);
  assert.equal(setupLog(first.path), 'x');
});

test('unsafe task ids are rejected before touching paths', async (t) => {
  const { root, target } = await fixture(t);
  for (const id of ['../x', 'A', 'a/b', '']) {
    await assert.rejects(createWorktree(target, id, 1, root), /invalid task id/);
    await assert.rejects(reconcileWorktree(target, id, 1, null, root), /invalid task id/);
  }
});

test('commitAll and diffFor report the change and skip scratch and dependencies', async (t) => {
  const { root, target } = await fixture(t);
  const { path, baseSha } = await createWorktree({ ...target, setup: [] }, 'a', 1, root);
  for (const dir of ['.flakeguard', 'node_modules/x']) {
    mkdirSync(join(path, dir), { recursive: true });
    writeFileSync(join(path, dir, 'f'), 'scratch\n');
  }
  assert.equal(await commitAll(path, 'nothing'), null);

  writeFileSync(join(path, 'a.ts'), 'export const a = 2;\n');
  writeFileSync(join(path, 'b.ts'), 'export const b = 1;\n');
  const sha = await commitAll(path, 'fix');
  assert.match(sha ?? '', /^[0-9a-f]{40}$/);

  const diff = await diffFor(path, baseSha);
  assert.deepEqual(diff.files, [
    { path: 'a.ts', added: 1, removed: 1 },
    { path: 'b.ts', added: 1, removed: 0 },
  ]);
  const contract = { findingId: 'a', rootCause: 'r', strategy: 's', allowedFiles: ['a.ts', 'b.ts'], confidence: 'low' as const };
  assert.equal(checkDiff({ ...diff, contract, protectedPaths: [] }).status, 'pass');
});

test('reconcileWorktree clears locks and dirt and resets to the checkpoint', async (t) => {
  const { root, target } = await fixture(t);
  const { path, baseSha } = await createWorktree(target, 'a', 1, root);
  writeFileSync(join(path, 'a.ts'), 'export const a = 2;\n');
  const checkpoint = await commitAll(path, 'fix');
  writeFileSync(join(path, 'a.ts'), 'half written');
  writeFileSync(join(path, 'junk.ts'), 'junk');
  mkdirSync(join(path, 'node_modules'));
  writeFileSync(join(path, 'node_modules', 'dep'), 'keep');
  const adminDir = (await git(path, 'rev-parse', '--absolute-git-dir')).trim();
  writeFileSync(join(adminDir, 'index.lock'), '');

  const result = await reconcileWorktree(target, 'a', 1, checkpoint, root);
  assert.deepEqual(result, { removedLocks: 1, dirtyFiles: 2, resetTo: checkpoint });
  assert.equal(readFileSync(join(path, 'a.ts'), 'utf8'), 'export const a = 2;\n');
  assert.equal(existsSync(join(path, 'junk.ts')), false);
  assert.equal(existsSync(join(path, 'node_modules', 'dep')), true);

  assert.equal((await reconcileWorktree(target, 'a', 1, null, root)).resetTo, baseSha);
  assert.equal(readFileSync(join(path, 'a.ts'), 'utf8'), 'export const a = 1;\n');
});

test('reconcileWorktree never resets a repository that merely encloses a broken worktree', async (t) => {
  const { repo, target } = await fixture(t);
  // The project root is the repository itself, and the task folder is not a worktree.
  mkdirSync(join(repo, 'workspaces', 'tasks', 'a-a1'), { recursive: true });
  writeFileSync(join(repo, 'a.ts'), 'uncommitted work');
  const result = await reconcileWorktree(target, 'a', 1, null, repo);
  assert.equal(result.removedLocks, 0);
  assert.equal(readFileSync(join(repo, 'a.ts'), 'utf8'), 'uncommitted work');
});

function fakeRunner(replies: Partial<RunResult>[]) {
  const calls: { argv: string[]; env: Record<string, string> | undefined }[] = [];
  const runner: typeof run = async (argv, opts) => {
    calls.push({ argv, env: opts.env });
    return { code: 0, signal: null, stdout: '', stderr: '', timedOut: false, durationMs: 1, ...replies[calls.length - 1] };
  };
  return { calls, runner };
}

test('openDraftPr pushes the task branch and opens a draft with the real gh config', async (t) => {
  const { repo, target } = await fixture(t);
  const url = 'https://github.com/acme/demo/pull/7';
  const { calls, runner } = fakeRunner([{}, { stdout: `${url}\n` }]);
  const pr = { target, path: repo, branch: 'flakeguard/a-a1', title: 'Fix', body: 'token ghp_abcdefghij' };
  assert.equal(await openDraftPr(pr, runner), url);
  assert.deepEqual(calls[0]?.argv, ['git', 'push', 'origin', 'refs/heads/flakeguard/a-a1:refs/heads/flakeguard/a-a1']);
  assert.deepEqual(calls[1]?.argv.slice(0, 6), ['gh', 'pr', 'create', '--draft', '--repo', 'acme/demo']);
  assert.equal(calls[1]?.argv.at(-1), 'token [redacted]');
  assert.ok(calls[1]?.env?.GH_CONFIG_DIR);
});

test('openDraftPr returns an already open PR and fails on anything else', async (t) => {
  const { repo, target } = await fixture(t);
  const pr = { target, path: repo, branch: 'flakeguard/a-a1', title: 'Fix', body: '' };
  const url = 'https://github.com/acme/demo/pull/7';
  const exists = fakeRunner([{}, { code: 1, stderr: `a pull request for branch "x" already exists:\n${url}` }]);
  assert.equal(await openDraftPr(pr, exists.runner), url);
  await assert.rejects(openDraftPr(pr, fakeRunner([{ code: 1 }]).runner), /git push failed/);
  await assert.rejects(openDraftPr(pr, fakeRunner([{}, { code: 1, stderr: 'no auth' }]).runner), /no auth/);
  const none = fakeRunner([]);
  await assert.rejects(openDraftPr({ ...pr, branch: 'main' }, none.runner), /refusing/);
  await assert.rejects(openDraftPr({ ...pr, target: { ...target, prRepo: null } }, none.runner), /prRepo/);
  assert.equal(none.calls.length, 0);
});
