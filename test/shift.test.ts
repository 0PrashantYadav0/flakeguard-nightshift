import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  target: 'demo',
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

// A soak has to stay within the two minutes past which a silence counts as sleep.
/** A clock that only soak runs move, so deadlines are reached without waiting. */
function world(dir: string, overrides: Partial<Deps> = {}) {
  const clock = { now: Date.parse('2026-01-01T00:00:00Z') };
  const calls = { soak: 0, tirion: 0, seeds: [] as string[], reconciled: [] as unknown[], reports: [] as ShiftState[] };
  const deps: Deps = {
    model: demoModel(),
    now: () => new Date(clock.now),
    addRun: (tallies, target, run) => {
      for (const { file, name, passed } of run.results) {
        let tally = tallies.find((item) => item.target === target && item.file === file && item.name === name);
        if (!tally) tallies.push((tally = { target, file, name, runs: 0, failures: 0, failSeeds: [], message: '' }));
        tally.runs += 1;
        tally.failures += passed ? 0 : 1;
      }
    },
    scanBase: () => {},
    soakOnce: (target, _root, seed) => {
      calls.seeds.push(`${target.name}:${seed}`);
      calls.soak += 1;
      clock.now += 2 * MINUTE;
      return { seed, results: [{ file: 'test/order.test.ts', name: 'ships', passed: true }], crashed: false };
    },
    classify: () => [finding],
    fetchIssues: () => [],
    runSonarGate: () => ({ name: 'sonar', status: 'pass', detail: 'ok' }),
    git: () => '',
    createWorktree: () => ({ path: join(dir, 'wt'), branch: 'flakeguard/order-ships-a1', baseSha: 'base' }),
    reconcileWorktree: (_target, taskId, attempt, shiftKey, sha) => {
      calls.reconciled.push([taskId, attempt, shiftKey, sha]);
      return { removedLocks: 2, dirtyFiles: 3, resetTo: 'base', killedOrphan: true };
    },
    commitAll: () => 'abc123',
    diffFor: () => ({ patch: '+fixed', files: [{ path: 'src/order.ts', added: 1, removed: 1 }] }),
    openDraftPr: () => 'https://example.invalid/pr/1',
    openPrBranches: () => [],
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
    testFiles: ['test/**/*.test.*'],
    protectedPaths: [],
    sonar: null,
    jitterMs: 0,
    iterationsPerCycle: 2,
    verifyRuns: 1,
    maxAttempts: 2,
  };
  const options: ShiftOptions = {
    targets: [target],
    hours: 0.2,
    demo: true,
    stateDir: join(dir, 'state'),
    runsDir: join(dir, 'runs'),
    sonarToken: null,
    tirion: { model: 'm', profile: 'p', timeoutS: 1 },
  };
  return { dir, options };
}

test('a shift soaks until its deadline, ships the finding and reports once', async (t) => {
  const { dir, options } = setup(t);
  const { deps, calls } = world(dir);
  const state = await runShift(options, deps);
  assert.equal(state.status, 'finished');
  assert.equal(state.tasks[0]?.status, 'shipped');
  assert.equal(calls.tirion, 1);
  // six 2-minute slots in the 12 minutes, one of them spent on the verify run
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

const three = ['first', 'second', 'third'].map((id) => ({ ...finding, id, title: `${id} is flaky` }));
const logOf = (options: ShiftOptions, state: ShiftState): string =>
  readFileSync(join(options.runsDir, state.shiftId, 'night-shift.log'), 'utf8');
const attempted = (log: string): string[] => [...log.matchAll(/(\w+) attempt \d+: \1 is flaky/g)].map((match) => match[1]!);

test('no model pauses the queue, and until-idle ends after a cycle without progress', async (t) => {
  const { dir, options } = setup(t);
  const { deps } = world(dir, { model: fallbackModel([]), classify: () => three });
  const state = await runShift({ ...options, untilIdle: true }, deps);
  assert.equal(state.cycle, 1);
  assert.deepEqual(state.tasks.map((task) => task.status), ['deferred', 'queued', 'queued']);
  const log = logOf(options, state);
  assert.deepEqual(attempted(log), ['first']);
  assert.match(log, /no model answered, 3 tasks wait\n/);
});

test('a paused queue goes on after progress, and fresh tasks go before deferred ones', async (t) => {
  const { dir, options } = setup(t);
  const demo = demoModel();
  const model: Deps['model'] = {
    ...demo,
    generate: (request) => {
      const down = request.agent.id === 'strategist' && JSON.stringify(request.messages).includes('second is flaky');
      return down ? fallbackModel([]).generate(request) : demo.generate(request);
    },
  };
  const { deps } = world(dir, { model, classify: () => three });
  const state = await runShift({ ...options, hours: 0.6, untilIdle: true }, deps);
  assert.equal(state.cycle, 2);
  assert.deepEqual(attempted(logOf(options, state)), ['first', 'second', 'third', 'second']);
  assert.deepEqual(Object.fromEntries(state.tasks.map((task) => [task.id, task.status])), {
    first: 'shipped',
    second: 'deferred',
    third: 'shipped',
  });
});

test('a task that fails for another reason does not stop the queue', async (t) => {
  const { dir, options } = setup(t);
  const { deps } = world(dir, {
    classify: () => three,
    rememberRejection: () => {
      throw new Error('disk full');
    },
    checkDiff: () => ({ name: 'guard', status: 'fail', detail: 'no' }),
  });
  const state = await runShift({ ...options, hours: 0.6, untilIdle: true }, deps);
  assert.deepEqual(state.tasks.map((task) => task.status), ['quarantined', 'quarantined', 'quarantined']);
  assert.doesNotMatch(logOf(options, state), /no model answered/);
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
  second.clock.now = first.clock.now + MINUTE;
  const after = await runShift({ ...options, hours: 9 }, second.deps);
  assert.equal(after.shiftId, before.shiftId);
  assert.equal(after.startedAt, before.startedAt);
  assert.equal(after.deadline, before.deadline);
  assert.equal(after.tasks[0]?.status, 'shipped');
  assert.deepEqual(after.recoveries.map((r) => [r.taskId, r.step, r.stepsSkipped]), [['order-ships', 'tirion_fix', 4]]);
  assert.deepEqual(second.calls.reconciled, [['order-ships', 1, before.shiftId.slice(-8), 'base']]);
  const logDir = join(options.runsDir, after.shiftId);
  assert.match(
    readFileSync(join(logDir, 'night-shift.log'), 'utf8'),
    /RECOVERED resuming order-ships at tirion_fix; 4 finished steps skipped, 2 stale locks removed, 3 dirty files reset, orphaned Tirion stopped\n/,
  );
  assert.ok(!existsSync(join(runDir, 'night-shift.log')), 'logs live under runs/, state under state/');
});

test('one shift watches a fleet, and a seed tallied before a crash is not counted again', async (t) => {
  const { dir, options } = setup(t);
  const other = { ...options.targets[0]!, name: 'other', iterationsPerCycle: 1 };
  const fleet = { ...options, targets: [options.targets[0]!, other], untilIdle: true };
  const first = world(dir, { classify: () => [] });
  // Dies after the tallies of seed 1 are saved for both targets, before the shift state moves on.
  let reached = (): void => {};
  const stuck = new Promise<void>((resolve) => {
    reached = resolve;
  });
  first.deps.soakOnce = (target, _root, seed) => {
    if (seed === 2) {
      reached();
      return new Promise<never>(() => {});
    }
    return { seed, results: [{ file: 'test/order.test.ts', name: target.name, passed: false }], crashed: false };
  };
  void runShift(fleet, first.deps);
  await stuck;
  const runDir = currentRunDir(options.stateDir)!;
  const state = readState(runDir)!;
  writeFileSync(join(runDir, 'state.json'), JSON.stringify({ ...state, nextSeed: 1 }));

  const second = world(dir, { classify: () => [{ ...finding, target: 'other', id: 'other-ships' }] });
  second.clock.now = first.clock.now;
  const after = await runShift(fleet, second.deps);
  assert.equal(after.shiftId, state.shiftId);
  assert.deepEqual(after.targets, ['demo', 'other']);
  // Seed 1 was tallied for both targets before the crash, so the resumed shift starts at seed 2.
  assert.deepEqual(second.calls.seeds.slice(0, 2), ['demo:2', 'other:2']);
  const saved = JSON.parse(readFileSync(join(runDir, 'tallies.json'), 'utf8')) as { tallies: { target: string; name: string; runs: number }[] };
  assert.equal(saved.tallies.find((tally) => tally.name === 'other')?.runs, 1);
  const lines = readFileSync(join(runDir, 'runs.jsonl'), 'utf8').trim().split('\n');
  assert.deepEqual(Object.keys(JSON.parse(lines[0]!)), ['target', 'seed', 'tests', 'failed', 'crashed', 'durationMs']);
  assert.equal(after.tasks[0]?.status, 'shipped');
  assert.equal(after.status, 'finished');
});

test('with until-idle a shift finishes once its queue is worked, not at the deadline', async (t) => {
  const { dir, options } = setup(t);
  const { deps, calls } = world(dir);
  const state = await runShift({ ...options, untilIdle: true }, deps);
  assert.equal(state.cycle, 1);
  assert.equal(calls.soak, 3, 'two soak runs and one verify run');
  assert.equal(state.status, 'finished');
});

test('a shift on other targets starts fresh', async (t) => {
  const { dir, options } = setup(t);
  const first = world(dir);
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
  const before = readState(currentRunDir(options.stateDir)!)!;
  const targets = [{ ...options.targets[0]!, name: 'other' }];
  const after = await runShift({ ...options, targets }, world(dir, { classify: () => [] }).deps);
  assert.notEqual(after.shiftId, before.shiftId);
});

test('time asleep moves the deadline and is logged, mid-shift and across a restart', async (t) => {
  const { dir, options } = setup(t);
  const { deps, clock } = world(dir, { classify: () => [] });
  const soak = deps.soakOnce;
  let soaks = 0;
  deps.soakOnce = (target, root, seed, opts) => {
    if (++soaks === 2) clock.now += 425 * MINUTE; // on top of the soak's own two
    return soak(target, root, seed, opts);
  };
  const state = await runShift(options, deps);
  assert.equal(state.asleepMs, 427 * MINUTE);
  assert.equal(Date.parse(state.deadline) - Date.parse(state.startedAt), (12 + 427) * MINUTE);
  // the long silence counts in full, the two minutes of that soak included: one slot more than six
  assert.equal(state.soakRuns, 7);
  assert.match(logOf(options, state), /the machine was off for 427 min; the deadline moves to 2026-01-01T07:19:00\.000Z\n/);

  const first = world(dir);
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
  const before = readState(currentRunDir(options.stateDir)!)!;
  const second = world(dir);
  second.clock.now = first.clock.now + 60 * MINUTE;
  const after = await runShift(options, second.deps);
  assert.equal(after.asleepMs, 60 * MINUTE);
  assert.equal(Date.parse(after.deadline), Date.parse(before.deadline) + 60 * MINUTE);
});

test('an open pull request stops a second one, and a failed listing does not', async (t) => {
  const { dir, options } = setup(t);
  const url = 'https://example.invalid/pr/9';
  const open = world(dir, { openPrBranches: () => [{ branch: 'flakeguard/order-ships-0a1b2c3d-a1', url }] });
  const state = await runShift(options, open.deps);
  assert.deepEqual(state.tasks, []);
  assert.equal(open.calls.tirion, 0);
  assert.ok(state.cycle > 1);
  assert.equal(logOf(options, state).split(`order-ships: ${url}\n`).length, 2, 'logged once');

  const failing = world(dir, {
    openPrBranches: () => {
      throw new Error('no auth');
    },
  });
  const next = await runShift(options, failing.deps);
  assert.equal(next.tasks[0]?.status, 'shipped');
  assert.match(logOf(options, next), /demo: no auth\n/);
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
