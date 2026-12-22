import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { functionModel } from '@future-agi/omega-core/testing';
import type { ModelRequest, ModelResponse } from '@future-agi/omega-core';
import { demoModel, fallbackModel } from '../src/agents.ts';
import type { TargetConfig, TaskRecord } from '../src/contracts.ts';
import { runAttempt } from '../src/workflow.ts';
import type { Ctx, Deps } from '../src/workflow.ts';

const effectsFile = (dir: string) => join(dir, 'effects.log');
const effects = (dir: string): string[] => (existsSync(effectsFile(dir)) ? readFileSync(effectsFile(dir), 'utf8').trim().split('\n') : []);
const count = (dir: string, name: string) => effects(dir).filter((line) => line === name).length;

interface Fakes {
  hang?: boolean;
  /** Guard verdicts per attempt; the last one repeats. */
  guard?: ('pass' | 'fail')[];
  prompts?: string[];
  modelDown?: boolean;
}

function fakeModel(dir: string, fakes: Fakes) {
  if (fakes.modelDown) return fallbackModel([]);
  const demo = demoModel();
  return functionModel({
    id: demo.id,
    respond: async (request: ModelRequest) => {
      const system = String(request.messages[0]?.content);
      const role = ['strategist', 'supervisor', 'adversarial auditor'].find((name) => system.includes(`You are the ${name}`) || system.includes(`You are an ${name}`));
      appendFileSync(effectsFile(dir), `${role}\n`);
      if (role === 'strategist') fakes.prompts?.push(String(request.messages.at(-1)?.content));
      const response: ModelResponse = await demo.generate(request);
      return String(response.content);
    },
  });
}

function fakeDeps(dir: string, fakes: Fakes): Deps {
  const effect = (name: string) => appendFileSync(effectsFile(dir), `${name}\n`);
  const lessons: string[] = [];
  const guard = [...(fakes.guard ?? ['pass'])];
  return {
    model: fakeModel(dir, fakes),
    now: () => new Date(),
    soakOnce: (_target, _root, seed) => {
      effect('soak');
      return { seed, results: [{ file: 'test/order.test.ts', name: 'ships', passed: true }], crashed: false };
    },
    classify: () => [],
    fetchIssues: () => [],
    runSonarGate: () => ({ name: 'sonar', status: 'pass', detail: 'ok' }),
    git: () => '',
    createWorktree: (_target, taskId, attempt) => {
      effect('worktree');
      return { path: join(dir, 'wt'), branch: `flakeguard/${taskId}-a${attempt}`, baseSha: 'base' };
    },
    reconcileWorktree: () => {},
    commitAll: () => {
      effect('commit');
      return 'abc123';
    },
    diffFor: () => ({ patch: '+fixed', files: [{ path: 'src/order.ts', added: 1, removed: 1 }] }),
    openDraftPr: () => {
      effect('pr');
      return 'https://example.invalid/pr/1';
    },
    checkDiff: () => {
      effect('guard');
      const status = guard.length > 1 ? guard.shift()! : guard[0]!;
      return { name: 'guard', status, detail: status === 'pass' ? 'clean' : 'src/order.ts:1 added a sleep' };
    },
    buildFixPrompt: () => 'fix it',
    runTirion: async () => {
      effect('tirion');
      if (fakes.hang) {
        writeFileSync(join(dir, 'hanging'), '');
        setInterval(() => {}, 1000);
        await new Promise(() => {});
      }
      return { outcome: 'patched', sessionId: 's', summary: 'fixed', filesChanged: [], inputTokens: 1, outputTokens: 1, costUsd: null, durationMs: 1 };
    },
    rememberRejection: (_finding, _attempt, reason) => {
      effect('remember');
      lessons.push(reason);
    },
    recallLessons: () => {
      effect('recall');
      return [...lessons];
    },
    writeReport: () => {},
  };
}

function targetConfig(dir: string): TargetConfig {
  return {
    name: 'demo',
    path: join(dir, 'target'),
    baseBranch: 'main',
    prRepo: 'owner/name',
    setup: [],
    runner: 'node',
    testDirs: ['.'],
    protectedPaths: [],
    sonar: null,
    jitterMs: 0,
    iterationsPerCycle: 1,
    verifyRuns: 3,
    maxAttempts: 2,
  };
}

function context(dir: string, fakes: Fakes = {}): Ctx {
  mkdirSync(join(dir, 'target', 'test'), { recursive: true });
  mkdirSync(join(dir, 'target', 'src'), { recursive: true });
  writeFileSync(join(dir, 'target', 'test', 'order.test.ts'), "import { ship } from '../src/order.ts';\n");
  writeFileSync(join(dir, 'target', 'src', 'order.ts'), 'export const ship = () => {};\n');
  return {
    deps: fakeDeps(dir, fakes),
    target: targetConfig(dir),
    runDir: join(dir, 'run'),
    sonarToken: null,
    tirion: { model: 'm', profile: 'p', timeoutS: 1 },
    baselineFailures: new Set(),
  };
}

const task = (): TaskRecord => ({
  id: 'order-ships',
  status: 'running',
  attempts: [],
  prUrl: null,
  finding: {
    id: 'order-ships',
    kind: 'flaky',
    title: 'ships is flaky',
    file: 'test/order.test.ts',
    testName: 'ships',
    line: null,
    evidence: 'lost event',
    failures: 2,
    runs: 10,
    failSeeds: [41, 42],
    rule: null,
    sonarKey: null,
  },
});

const childDir = process.env.FG_CRASH_CHILD;

if (childDir) {
  await runAttempt(context(childDir, { hang: true }), task(), 1);
} else {
  const scratch = (t: { after(fn: () => void): void }) => {
    const dir = mkdtempSync(join(tmpdir(), 'flakeguard-wf-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };

  test('a passing attempt runs every gate and opens a draft PR', async (t) => {
    const dir = scratch(t);
    const result = await runAttempt(context(dir), task(), 1);
    assert.equal(result.status, 'shipped', result.record.reason);
    assert.equal(result.prUrl, 'https://example.invalid/pr/1');
    assert.deepEqual(result.record.gates.map((g) => [g.name, g.status]), [['guard', 'pass'], ['soak', 'pass'], ['sonar', 'skipped'], ['audit', 'pass']]);
    assert.equal(count(dir, 'soak'), 3);
    assert.deepEqual(result.record.patch?.filesChanged, ['src/order.ts']);
  });

  test('a failed guard skips later gates and the auditor, and its lesson reaches the second attempt', async (t) => {
    const dir = scratch(t);
    const prompts: string[] = [];
    const ctx = context(dir, { guard: ['fail', 'pass'], prompts });
    const first = await runAttempt(ctx, task(), 1);
    assert.equal(first.status, 'rejected', first.record.reason);
    assert.deepEqual(first.record.gates.map((g) => g.name), ['guard']);
    assert.equal(count(dir, 'soak'), 0);
    assert.equal(count(dir, 'adversarial auditor'), 0);
    assert.equal(count(dir, 'pr'), 0);
    const second = await runAttempt(ctx, task(), 2);
    assert.equal(second.status, 'shipped', second.record.reason);
    assert.doesNotMatch(prompts[0]!, /added a sleep/);
    assert.match(prompts[1]!, /LESSONS FROM REJECTED ATTEMPTS\nguard gate fail: src\/order.ts:1 added a sleep/);
  });

  test('a configured Sonar gate that cannot run blocks the PR', async (t) => {
    const dir = scratch(t);
    const ctx = context(dir);
    ctx.target.sonar = { organization: 'o', projectKey: 'k' };
    const result = await runAttempt(ctx, task(), 1);
    assert.equal(result.status, 'rejected');
    assert.equal(result.record.gates.at(-1)?.status, 'skipped');
    assert.equal(count(dir, 'pr'), 0);
  });

  test('a gate that throws fails closed', async (t) => {
    const dir = scratch(t);
    const ctx = context(dir);
    ctx.deps.checkDiff = () => {
      throw new Error('boom');
    };
    const result = await runAttempt(ctx, task(), 1);
    assert.equal(result.status, 'rejected');
    assert.match(result.record.gates[0]!.detail, /fail closed: boom/);
  });

  test('no model available defers without inventing a verdict', async (t) => {
    const dir = scratch(t);
    const result = await runAttempt(context(dir, { modelDown: true }), task(), 1);
    assert.equal(result.status, 'deferred', result.record.reason);
    assert.equal(count(dir, 'tirion'), 0);
    assert.equal(count(dir, 'remember'), 0);
    // the next cycle, with a model again, continues the same attempt
    const later = await runAttempt(context(dir), task(), 1);
    assert.equal(later.status, 'shipped', later.record.reason);
    assert.equal(count(dir, 'recall'), 1);
  });

  test('SIGKILL mid tirion_fix, then resume repeats no finished step', async (t) => {
    const dir = scratch(t);
    const env: NodeJS.ProcessEnv = { ...process.env, FG_CRASH_CHILD: dir };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, [import.meta.filename], { env, stdio: 'ignore' });
    t.after(() => child.kill('SIGKILL'));
    const exited = new Promise((resolve) => child.once('exit', (_code, signal) => resolve(signal)));
    for (const started = Date.now(); !existsSync(join(dir, 'hanging')); ) {
      assert.ok(child.exitCode === null && Date.now() - started < 8000, 'child never reached tirion');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    child.kill('SIGKILL');
    assert.equal(await exited, 'SIGKILL');

    const result = await runAttempt(context(dir), task(), 1);
    assert.equal(result.status, 'shipped', result.record.reason);
    for (const name of ['recall', 'strategist', 'supervisor', 'worktree', 'commit', 'pr']) assert.equal(count(dir, name), 1, name);
    assert.equal(count(dir, 'tirion'), 2, 'only the interrupted step ran again');

    const before = effects(dir).length;
    assert.equal((await runAttempt(context(dir), task(), 1)).status, 'shipped');
    assert.equal(effects(dir).length, before, 'a decided attempt does nothing');
  });
}
