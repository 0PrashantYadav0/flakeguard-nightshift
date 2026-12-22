import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { demoModel, fallbackModel } from '../src/agents.ts';
import type { Finding, ShiftState } from '../src/contracts.ts';
import { currentRunDir, readState, runShift } from '../src/shift.ts';
import type { ShiftOptions } from '../src/shift.ts';
import type { Deps } from '../src/workflow.ts';

const MINUTE = 60_000;
const finding: Finding = {
  id: 'order-ships',
  kind: 'flaky',
  title: 'ships is flaky',
  file: 'test/order.test.ts',
  testName: 'ships',
  line: null,
  evidence: 'lost event',
  failures: 1,
  runs: 2,
  failSeeds: [2],
  rule: null,
  sonarKey: null,
};

/** A clock that only soak runs move, so deadlines are reached without waiting. */
function world(dir: string, overrides: Partial<Deps> = {}) {
  const clock = { now: Date.parse('2026-01-01T00:00:00Z') };
  const calls = { soak: 0, tirion: 0, reconciled: [] as unknown[], reports: [] as ShiftState[] };
  const deps: Deps = {
    model: demoModel(),
    now: () => new Date(clock.now),
    soakOnce: (_target, _root, seed) => {
      calls.soak += 1;
      clock.now += 10 * MINUTE;
      return { seed, results: [{ file: 'test/order.test.ts', name: 'ships', passed: true }], crashed: false };
    },
    classify: () => [finding],
    fetchIssues: () => [],
    runSonarGate: () => ({ name: 'sonar', status: 'pass', detail: 'ok' }),
    git: () => '',
    createWorktree: () => ({ path: join(dir, 'wt'), branch: 'flakeguard/order-ships-a1', baseSha: 'base' }),
    reconcileWorktree: (_target, taskId, attempt, sha) => void calls.reconciled.push([taskId, attempt, sha]),
    commitAll: () => 'abc123',
    diffFor: () => ({ patch: '+fixed', files: [{ path: 'src/order.ts', added: 1, removed: 1 }] }),
    openDraftPr: () => 'https://example.invalid/pr/1',
    checkDiff: () => ({ name: 'guard', status: 'pass', detail: 'clean' }),
    buildFixPrompt: () => 'fix it',
    runTirion: () => {
      calls.tirion += 1;
      return { outcome: 'patched', sessionId: null, summary: 'fixed', filesChanged: [], inputTokens: 0, outputTokens: 0, costUsd: null, durationMs: 1 };
    },
    rememberRejection: () => {},
    recallLessons: () => [],
    writeReport: (state) => void calls.reports.push(structuredClone(state)),
    ...overrides,
  };
  return { deps, calls, clock };
}

function setup(t: { after(fn: () => void): void }): { dir: string; options: ShiftOptions } {
  const dir = mkdtempSync(join(tmpdir(), 'flakeguard-shift-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'target'));
  const target = {
    name: 'demo',
    path: join(dir, 'target'),
    baseBranch: 'main',
    prRepo: null,
    setup: [],
    runner: 'node' as const,
    testDirs: ['.'],
    protectedPaths: [],
    sonar: null,
    jitterMs: 0,
    iterationsPerCycle: 2,
    verifyRuns: 1,
    maxAttempts: 2,
  };
  const options = { target, hours: 1, demo: true, stateDir: join(dir, 'state'), sonarToken: null, tirion: { model: 'm', profile: 'p', timeoutS: 1 } };
  return { dir, options };
}

test('a shift soaks until its deadline, ships the finding and reports once', async (t) => {
  const { dir, options } = setup(t);
  const { deps, calls } = world(dir);
  const state = await runShift(options, deps);
  assert.equal(state.status, 'finished');
  assert.equal(state.tasks[0]?.status, 'shipped');
  assert.equal(calls.tirion, 1);
  // six 10-minute slots in the hour, one of them spent on the verify run
  assert.equal(state.soakRuns, 5);
  assert.equal(calls.reports.length, 1);
});

test('an unavailable model defers the task and retries it next cycle, never shipping', async (t) => {
  const { dir, options } = setup(t);
  const { deps, calls } = world(dir, { model: fallbackModel([]) });
  const state = await runShift(options, deps);
  assert.equal(state.tasks[0]?.status, 'deferred');
  assert.equal(state.tasks[0]?.attempts.length, 0);
  assert.equal(calls.tirion, 0);
  assert.ok(state.cycle > 1);
});

test('after a restart the shift resumes the task and keeps the original deadline', async (t) => {
  const { dir, options } = setup(t);
  const first = world(dir);
  // Stands in for a kill: the shift is abandoned while tirion is still working.
  let reached = (): void => {};
  const inTirion = new Promise<void>((resolve) => {
    reached = resolve;
  });
  first.deps.runTirion = () => {
    reached();
    return new Promise<never>(() => {});
  };
  void runShift(options, first.deps);
  await inTirion;
  const runDir = currentRunDir(options.stateDir)!;
  const before = readState(runDir)!;
  assert.equal(before.tasks[0]?.status, 'running');

  const second = world(dir);
  second.clock.now = first.clock.now + 5 * MINUTE;
  const after = await runShift({ ...options, hours: 9 }, second.deps);
  assert.equal(after.shiftId, before.shiftId);
  assert.equal(after.startedAt, before.startedAt);
  assert.equal(after.deadline, before.deadline);
  assert.equal(after.tasks[0]?.status, 'shipped');
  assert.deepEqual(after.recoveries.map((r) => [r.taskId, r.step, r.stepsSkipped]), [['order-ships', 'tirion_fix', 4]]);
  assert.deepEqual(second.calls.reconciled, [['order-ships', 1, 'base']]);
  assert.match(readFileSync(join(runDir, 'night-shift.log'), 'utf8'), /RECOVERED resuming order-ships at tirion_fix; 4 finished steps skipped/);
});

test('a finished shift is not resumed, and a broken soak ends early instead of spinning', async (t) => {
  const { dir, options } = setup(t);
  const done = await runShift(options, world(dir).deps);
  const broken = world(dir, {
    soakOnce: () => {
      throw new Error('no runner');
    },
    classify: () => [],
  });
  const next = await runShift(options, broken.deps);
  assert.notEqual(next.shiftId, done.shiftId);
  assert.equal(next.status, 'finished');
  assert.equal(next.soakRuns, 0);
});
