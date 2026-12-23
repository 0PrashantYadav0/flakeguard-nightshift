import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Finding, FixContract, GateResult, PatchResult, ShiftState, TargetConfig } from '../src/contracts.ts';

const finding = {
  id: 'orders-lost-event',
  target: 'demo',
  kind: 'flaky',
  title: 'emits an event',
  file: 'test/orders.test.ts',
  testName: 'emits an event',
  line: null,
  evidence: 'timed out',
  failures: 3,
  runs: 10,
  failSeeds: [1, 4, 9],
  rule: null,
  sonarKey: null,
};

test('Finding accepts a full record and rejects unsafe ids and oversized evidence', () => {
  assert.deepEqual(Finding.parse(finding), finding);
  assert.equal(Finding.safeParse({ ...finding, id: '../escape' }).success, false);
  assert.equal(Finding.safeParse({ ...finding, evidence: 'x'.repeat(1501) }).success, false);
});

test('FixContract allows one to four files', () => {
  const contract = { findingId: 'a', rootCause: 'r', strategy: 's', confidence: 'low' };
  const accepts = (n: number): boolean =>
    FixContract.safeParse({ ...contract, allowedFiles: Array.from({ length: n }, () => 'src/a.ts') }).success;
  assert.deepEqual([0, 1, 4, 5].map(accepts), [false, true, true, false]);
});

test('PatchResult keeps an unknown cost as null and requires the field', () => {
  const patch = {
    outcome: 'patched',
    sessionId: null,
    commitSha: null,
    summary: '',
    filesChanged: [],
    inputTokens: 0,
    outputTokens: 0,
    durationMs: 1,
  };
  assert.equal(PatchResult.parse({ ...patch, costUsd: null }).costUsd, null);
  assert.equal(PatchResult.safeParse(patch).success, false);
});

test('GateResult rejects unknown statuses', () => {
  assert.equal(GateResult.safeParse({ name: 'soak', status: 'passed', detail: '' }).success, false);
});

test('ShiftState round-trips through JSON', () => {
  const state = {
    shiftId: 'shift-1',
    mode: 'demo',
    targets: ['demo'],
    startedAt: '2026-01-01T00:00:00.000Z',
    deadline: '2026-01-01T06:00:00.000Z',
    status: 'running',
    cycle: 0,
    nextSeed: 1,
    soakRuns: 0,
    testExecutions: 0,
    recoveries: [{ at: '2026-01-01T01:00:00.000Z', taskId: null, step: null, stepsSkipped: 0 }],
    tasks: [{ id: finding.id, finding, status: 'queued', attempts: [], prUrl: null }],
    endedAt: null,
  };
  // A state file saved before sleep was tracked still parses.
  assert.deepEqual(ShiftState.parse(JSON.parse(JSON.stringify(state))), { ...state, asleepMs: 0, lastSeenAt: null });
});

test('TargetConfig requires a suite and non-empty setup commands', () => {
  const config = {
    name: 'demo',
    path: '.',
    baseBranch: 'main',
    prRepo: null,
    setup: [['npm', 'ci']],
    runner: 'node',
    testDirs: ['.'],
    testFiles: ['test/**/*.test.ts'],
    protectedPaths: [],
    sonar: null,
    jitterMs: 25,
    iterationsPerCycle: 10,
    verifyRuns: 20,
    maxAttempts: 2,
  };
  assert.deepEqual(TargetConfig.parse(config), config);
  assert.equal(TargetConfig.safeParse({ ...config, testDirs: [] }).success, false);
  assert.equal(TargetConfig.safeParse({ ...config, setup: [[]] }).success, false);
  assert.equal(TargetConfig.safeParse({ ...config, verifyRuns: 0 }).success, false);
});
