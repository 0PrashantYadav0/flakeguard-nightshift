import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Finding } from '../src/contracts.ts';
import { REPLAY, findPatch, patchedFiles, prepareDemoTarget, replayTirion, tirionUsable } from '../src/demo.ts';

const finding: Finding = {
  id: 'demo-ships-an-order-0123abcd', target: 'demo', kind: 'flaky', title: 'flaky', file: 'test/order.test.ts',
  testName: 'ships an order', line: null, evidence: 'e', failures: 1, runs: 2, failSeeds: [1], rule: null, sonarKey: null,
};

function scratch(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'flakeguard-demo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(root: string): void {
  const dir = join(root, 'fixtures', 'demo-target');
  mkdirSync(dir, { recursive: true });
  const config = {
    name: 'demo', path: '.', baseBranch: 'main', prRepo: 'o/r', setup: [], runner: 'node', testDirs: ['.'],
    testFiles: ['test/**/*.test.ts'], protectedPaths: [], sonar: { organization: 'o', projectKey: 'k' },
    jitterMs: 0, iterationsPerCycle: 1, verifyRuns: 1, maxAttempts: 2,
  };
  writeFileSync(join(dir, 'flakeguard.json'), JSON.stringify(config));
  writeFileSync(join(dir, 'order.ts'), 'export const wait = 1;\n');
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });

test('the demo target is its own one-commit repository, offline, and is prepared once', async (t) => {
  const root = scratch(t);
  fixture(root);
  const target = await prepareDemoTarget(root);
  assert.equal(target.path, join(root, 'workspaces', 'demo-target'));
  assert.deepEqual([target.prRepo, target.sonar], [null, null]);
  writeFileSync(join(target.path, 'kept.txt'), 'x');
  await prepareDemoTarget(root);
  assert.equal(git(target.path, 'rev-list', '--count', 'main').trim(), '1');
  assert.equal(readFileSync(join(target.path, 'kept.txt'), 'utf8'), 'x');
});

test('a recorded patch is found by label and attempt, applied, and called a replay', async (t) => {
  const root = scratch(t);
  fixture(root);
  const { path: cwd } = await prepareDemoTarget(root);
  const patches = join(root, 'patches');
  mkdirSync(patches);
  writeFileSync(join(patches, 'ships-an-order-a1.patch'), '--- a/order.ts\n+++ b/order.ts\n@@ -1 +1 @@\n-export const wait = 1;\n+export const wait = 2;\n');
  assert.equal(findPatch(patches, finding, 1), join(patches, 'ships-an-order-a1.patch'));
  assert.deepEqual(patchedFiles(patches, finding), ['order.ts']);

  const replay = replayTirion(patches);
  const call = { cwd, prompt: '', model: 'm', profile: 'p', timeoutS: 1, finding };
  const applied = await replay({ ...call, attempt: 1 });
  assert.equal(applied.outcome, 'patched');
  assert.ok(applied.summary.startsWith(REPLAY));
  assert.equal(readFileSync(join(cwd, 'order.ts'), 'utf8'), 'export const wait = 2;\n');

  const missing = await replay({ ...call, attempt: 2 });
  assert.equal(missing.outcome, 'failed');
  assert.match(missing.summary, /REPLAY .*no recorded patch/);
});

test('a patch may be named after the test file', (t) => {
  const patches = scratch(t);
  writeFileSync(join(patches, 'order-a2.patch'), '');
  assert.equal(findPatch(patches, finding, 2), join(patches, 'order-a2.patch'));
  assert.equal(findPatch(patches, finding, 1), null);
});

test('Tirion is usable only when its auth status succeeds', async () => {
  const result = { signal: null, stdout: '', stderr: '', timedOut: false, durationMs: 1 };
  assert.equal(await tirionUsable('.', async () => ({ ...result, code: 0 })), true);
  assert.equal(await tirionUsable('.', async () => ({ ...result, code: 1 })), false);
  assert.equal(
    await tirionUsable('.', async () => {
      throw new Error('spawn tirion ENOENT');
    }),
    false,
  );
});
