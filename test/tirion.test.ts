import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Finding, FixContract, TargetConfig } from '../src/contracts.ts';
import type { RunOptions, RunResult } from '../src/exec.ts';
import { buildFixPrompt, runTirion, type TirionOptions } from '../src/tirion.ts';

const exit = (code: number | null, stdout = '', extra: Partial<RunResult> = {}): RunResult => ({
  code,
  signal: null,
  stdout,
  stderr: 'boom',
  timedOut: false,
  durationMs: 1,
  ...extra,
});

const report = (micros: number | null, status = 'completed'): string =>
  JSON.stringify({
    outcome: { status },
    session_id: 's-1',
    final_text: 'fixed it',
    usage: { turn: { input_tokens: 100, output_tokens: 20, estimated_usd_micros: micros } },
  });

function setup(t: TestContext, results: RunResult[]) {
  const cwd = mkdtempSync(join(tmpdir(), 'fg-tirion-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const calls: { argv: string[]; opts: RunOptions }[] = [];
  const sleeps: number[] = [];
  const options: TirionOptions = {
    cwd,
    prompt: 'do the fix',
    model: 'vendor:model',
    profile: 'prof',
    timeoutS: 60,
    run: async (argv, opts) => {
      calls.push({ argv, opts });
      const next = results.shift();
      if (!next) throw new Error('spawn tirion ENOENT');
      return next;
    },
    sleep: async (ms) => sleeps.push(ms),
  };
  return { cwd, calls, sleeps, options };
}

test('runs tirion headless with the prompt in an ignored file', async (t) => {
  const { cwd, calls, options } = setup(t, [exit(0, report(2500))]);
  const result = await runTirion(options);
  const promptFile = join(cwd, '.flakeguard', 'prompt.md');
  assert.deepEqual(calls[0]?.argv, [
    'tirion', '--cd', cwd, '--build-base-model', 'vendor:model', '--access', 'workspace',
    '--prompt-permission-mode', 'allow-and-record', '--no-memory-auto-save', '--timeout', '60',
    '--format', 'result-json', '--prompt', `@${promptFile}`,
  ]);
  assert.deepEqual(calls[0]?.opts.env, { TIRION_BUILD_PROVIDER_PROFILE: 'prof' });
  assert.equal(readFileSync(promptFile, 'utf8'), 'do the fix');
  assert.equal(readFileSync(join(cwd, '.flakeguard', '.gitignore'), 'utf8'), '*\n');
  const { durationMs, ...rest } = result;
  assert.ok(durationMs >= 0);
  assert.deepEqual(rest, {
    outcome: 'patched', sessionId: 's-1', commitSha: null, summary: 'fixed it', filesChanged: [],
    inputTokens: 100, outputTokens: 20, costUsd: 0.0025,
  });
});

test('unknown cost stays null', async (t) => {
  const { options } = setup(t, [exit(0, report(null))]);
  assert.equal((await runTirion(options)).costUsd, null);
});

test('retries exit 75 with backoff and sums what each attempt spent', async (t) => {
  const { options, sleeps } = setup(t, [exit(75, report(1000, 'failed')), exit(0, report(2000))]);
  const result = await runTirion(options);
  assert.deepEqual(sleeps, [5000]);
  assert.deepEqual([result.outcome, result.inputTokens, result.costUsd], ['patched', 200, 0.003]);
});

test('gives up after three retries', async (t) => {
  const { options, sleeps, calls } = setup(t, [exit(75), exit(75), exit(75), exit(75), exit(0, report(1))]);
  const result = await runTirion(options);
  assert.deepEqual(sleeps, [5000, 20_000, 60_000]);
  assert.equal(calls.length, 4);
  assert.deepEqual([result.outcome, result.costUsd], ['failed', null]);
  assert.match(result.summary, /exited 75: boom/);
});

test('maps timeouts and failures, never calling an unreadable result a patch', async (t) => {
  const cases: [RunResult, string][] = [
    [exit(143), 'timeout'],
    [exit(null, '', { timedOut: true, signal: 'SIGTERM' }), 'timeout'],
    [exit(1, report(1)), 'failed'],
    [exit(0, 'not json'), 'failed'],
    [exit(0, report(1, 'incomplete')), 'failed'],
  ];
  for (const [result, outcome] of cases) {
    const { options } = setup(t, [result]);
    assert.equal((await runTirion(options)).outcome, outcome);
  }
});

test('a runner that cannot start is a failed patch', async (t) => {
  const { options } = setup(t, []);
  const result = await runTirion(options);
  assert.deepEqual([result.outcome, result.costUsd], ['failed', null]);
  assert.match(result.summary, /ENOENT/);
});

test('records the child pid while tirion runs and removes it afterwards', async (t) => {
  const { cwd, options } = setup(t, []);
  const pidFile = join(cwd, '.flakeguard', 'tirion.pid');
  let during = '';
  await runTirion({
    ...options,
    run: async (_argv, opts) => {
      opts.onSpawn?.(4321);
      during = readFileSync(pidFile, 'utf8');
      return exit(0, report(1));
    },
  });
  assert.equal(during.trim(), '4321');
  assert.equal(existsSync(pidFile), false);
});

test('passes the OpenRouter key only to the openrouter profile', async (t) => {
  const before = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = 'sk-or-test-key';
  t.after(() => {
    if (before === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = before;
  });
  for (const [profile, key] of [['openrouter', 'sk-or-test-key'], ['prof', undefined]] as const) {
    const { options, calls } = setup(t, [exit(0, report(1))]);
    await runTirion({ ...options, profile });
    assert.equal(calls[0]?.opts.env?.OPENROUTER_API_KEY, key);
  }
});

test('the fix prompt carries cause, scope, bans and how to run the test', () => {
  const target: TargetConfig = {
    name: 'delay', path: '.', baseBranch: 'main', prRepo: null, setup: [], runner: 'node', testDirs: ['.'],
    testFiles: ['test.js'], protectedPaths: [], sonar: null, jitterMs: 40,
    iterationsPerCycle: 1, verifyRuns: 1, maxAttempts: 1,
  };
  const finding: Finding = {
    id: 'lost-event', target: 'delay', kind: 'flaky', title: 'lost event', file: 'test/orders.test.ts', testName: 'emits once',
    line: null, evidence: 'expected 1\ngot 0', failures: 3, runs: 10, failSeeds: [4], rule: null, sonarKey: null,
  };
  const contract: FixContract = {
    findingId: 'lost-event', rootCause: 'listener attached late', strategy: 'attach first',
    allowedFiles: ['src/orders.ts'], confidence: 'high',
  };
  const prompt = buildFixPrompt(finding, contract, 'mind the trap', target);
  const jitter = new URL('../src/jitter.mjs', import.meta.url).href;
  for (const part of [
    'listener attached late', '- src/orders.ts', 'mind the trap', 'setTimeout', 'NOSONAR',
    '`node --test test/orders.test.ts`',
    `NODE_OPTIONS=--import=${jitter} FLAKEGUARD_SEED=4 FLAKEGUARD_JITTER_MS=40 node --test test/orders.test.ts`,
    'widening a numeric tolerance', 'fake clock', 'awaiting the event', 'isolating state', 'adversarial gate', '    got 0', 'Failed 3 of 10',
  ]) {
    assert.ok(prompt.includes(part), part);
  }
});
