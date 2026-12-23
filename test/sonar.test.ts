import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Finding, type TargetConfig } from '../src/contracts.ts';
import type { RunResult } from '../src/exec.ts';
import { fetchIssues, runGate, scanBase, type GateOptions } from '../src/sonar.ts';

const target: TargetConfig = {
  name: 'demo', path: '.', baseBranch: 'main', prRepo: null, setup: [], runner: 'node', testDirs: ['.'],
  testFiles: ['test.js'],
  protectedPaths: [], sonar: { organization: 'org', projectKey: 'proj' }, jitterMs: 0,
  iterationsPerCycle: 1, verifyRuns: 1, maxAttempts: 1,
};

const issue = (key: string, file: string) => ({
  key, rule: 'typescript:S1', component: `proj:${file}`, message: 'broken', line: 3,
});

type Route = (url: URL) => unknown;

function fakeFetch(route: Route, seen: URL[] = []): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    seen.push(url);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer tok-123456789');
    const body = route(url);
    return typeof body === 'number' ? new Response('', { status: body }) : Response.json(body);
  };
}

test('fetches reliability and security issues outside tests and protected files, at most 20', async () => {
  const issues = [
    issue('t1', 'test/a.ts'),
    issue('t2', 'src/a.spec.ts'),
    issue('t3', 'test.js'),
    issue('t4', 'packages/a/test.mjs'),
    issue('p1', 'package.json'),
    issue('p2', '.github/workflows/main.yml'),
    ...Array.from({ length: 25 }, (_, i) => issue(`k${i}`, `src/f${i}.ts`)),
  ];
  const seen: URL[] = [];
  const found = await fetchIssues(target, 'tok-123456789', fakeFetch(() => ({ total: 27, issues }), seen));
  assert.equal(found.length, 20);
  assert.equal(found[0]?.file, 'src/f0.ts');
  assert.equal(seen[0]?.searchParams.get('impactSoftwareQualities'), 'RELIABILITY,SECURITY');
  for (const finding of found) Finding.parse(finding);
  assert.ok(found.every((f) => f.target === 'demo' && f.id.startsWith('demo-sonar-')));
  assert.equal(new Set(found.map((f) => f.id)).size, 20);
});

test('falls back to issue types on HTTP 400 and throws on other errors', async () => {
  const route: Route = (url) => (url.searchParams.has('types') ? { total: 1, issues: [issue('k', 'src/a.ts')] } : 400);
  assert.equal((await fetchIssues(target, 'tok-123456789', fakeFetch(route))).length, 1);
  await assert.rejects(fetchIssues(target, 'tok-123456789', fakeFetch(() => 500)), /HTTP 500/);
});

interface Scenario {
  ce?: string;
  gate?: string;
  issues?: ReturnType<typeof issue>[];
  scanCode?: number;
  writeReport?: boolean;
}

function setup(t: TestContext, scenario: Scenario = {}) {
  const { ce = 'SUCCESS', gate = 'OK', issues = [], scanCode = 0, writeReport = true } = scenario;
  const root = mkdtempSync(join(tmpdir(), 'fg-sonar-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const calls: { argv: string[]; env: Record<string, string> | undefined }[] = [];
  const route: Route = (url) => {
    if (url.pathname === '/api/ce/task') return { task: { status: ce } };
    if (url.pathname === '/api/issues/search') return { total: issues.length, issues };
    const condition = { status: 'ERROR', metricKey: 'new_bugs', actualValue: '1', errorThreshold: '0' };
    return { projectStatus: { status: gate, conditions: gate === 'OK' ? [] : [condition] } };
  };
  const options: GateOptions = {
    target, root, token: 'tok-123456789', changeKey: '7', branch: 'flakeguard/x-a1',
    fetch: fakeFetch(route),
    sleep: async () => {},
    run: async (argv, opts): Promise<RunResult> => {
      calls.push({ argv, env: opts.env });
      if (writeReport) {
        mkdirSync(join(root, '.scannerwork'), { recursive: true });
        writeFileSync(join(root, '.scannerwork', 'report-task.txt'), 'projectKey=proj\nceTaskId=abc\n');
      }
      return { code: scanCode, signal: null, stdout: 'saw tok-123456789', stderr: '', timedOut: false, durationMs: 1 };
    },
  };
  return { root, calls, options };
}

test('passes on an OK gate with no new issues, keeping the token in env only', async (t) => {
  const { calls, options } = setup(t);
  assert.equal((await runGate(options)).status, 'pass');
  const { argv, env } = calls[0] ?? { argv: [], env: undefined };
  assert.deepEqual(argv.slice(0, 3), ['npx', '-y', '@sonar/scan']);
  assert.ok(argv.includes('-Dsonar.pullrequest.key=7'));
  assert.ok(argv.includes('-Dsonar.pullrequest.base=main'));
  for (const flag of [
    '-Dsonar.sources=.',
    '-Dsonar.tests=.',
    '-Dsonar.test.inclusions=test.js,**/*.test.*',
    '-Dsonar.exclusions=test.js,**/*.test.*,node_modules/**,.flakeguard/**,**/*.d.ts,**/*.test-d.ts',
    '-Dsonar.coverage.exclusions=**',
  ]) {
    assert.ok(argv.includes(flag), flag);
  }
  assert.ok(!argv.join(' ').includes('tok-123456789'));
  assert.deepEqual(env, { SONAR_TOKEN: 'tok-123456789' });
});

test('fails listing conditions, and on any new issue even when the gate is OK', async (t) => {
  const red = await runGate(setup(t, { gate: 'ERROR' }).options);
  assert.equal(red.status, 'fail');
  assert.match(red.detail, /new_bugs: 1 \(threshold 0\)/);
  const noisy = await runGate(setup(t, { issues: [issue('n', 'src/a.ts')] }).options);
  assert.equal(noisy.status, 'fail');
  assert.match(noisy.detail, /1 new issues\ntypescript:S1 proj:src\/a\.ts:3/);
});

test('fails closed on scanner, analysis and report errors', async (t) => {
  for (const scenario of [{ scanCode: 2 }, { ce: 'FAILED' }, { ce: 'PENDING' }, { writeReport: false }]) {
    const result = await runGate(setup(t, scenario).options);
    assert.equal(result.status, 'fail', JSON.stringify(scenario));
    assert.match(result.detail, /^fail closed: /);
    assert.ok(!result.detail.includes('tok-123456789'));
  }
});

test('retries a gateway or network error up to 3 times, then fails closed', async (t) => {
  const flaky = async (failure: number | Error, failures: number) => {
    const { options } = setup(t);
    const waits: number[] = [];
    let polls = 0;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      if (!String(input).includes('api/ce/task') || polls++ >= failures) return options.fetch!(input, init);
      if (failure instanceof Error) throw failure;
      return new Response('', { status: failure });
    };
    const result = await runGate({ ...options, fetch, sleep: async (ms) => waits.push(ms) });
    return { result, polls, waits };
  };
  for (const failure of [502, 503, 504, new TypeError('fetch failed')]) {
    const recovered = await flaky(failure, 3);
    assert.equal(recovered.result.status, 'pass', recovered.result.detail);
    assert.deepEqual(recovered.waits, [1000, 2000, 3000]);
    const down = await flaky(failure, 4);
    assert.match(down.result.detail, /^fail closed: /);
    assert.equal(down.polls, 4);
  }
  const broken = await flaky(500, 1);
  assert.match(broken.result.detail, /^fail closed: .*HTTP 500/);
  assert.deepEqual([broken.polls, broken.waits], [1, []]);
});

test('a stale report from an earlier scan is not reused', async (t) => {
  const { root, options } = setup(t, { writeReport: false });
  mkdirSync(join(root, '.scannerwork'));
  writeFileSync(join(root, '.scannerwork', 'report-task.txt'), 'ceTaskId=old\n');
  assert.equal((await runGate(options)).status, 'fail');
  assert.equal(existsSync(join(root, '.scannerwork')), false);
});

test('scanBase analyses the base checkout without pull request parameters and throws on failure', async (t) => {
  const good = setup(t);
  const baseOpts = ({ root, options }: ReturnType<typeof setup>) => ({
    target: { ...target, path: root },
    token: 'tok-123456789',
    run: options.run,
    fetch: options.fetch,
    sleep: options.sleep,
  });
  await scanBase(baseOpts(good));
  const argv = good.calls[0]?.argv ?? [];
  assert.ok(argv.includes('-Dsonar.sources=.'));
  assert.ok(!argv.join(' ').includes('pullrequest'));
  assert.equal(existsSync(join(good.root, '.scannerwork')), false);

  for (const scenario of [{ scanCode: 2 }, { ce: 'FAILED' }, { writeReport: false }]) {
    await assert.rejects(scanBase(baseOpts(setup(t, scenario))), (error: Error) => {
      return /base analysis of demo failed/.test(error.message) && !error.message.includes('tok-123456789');
    });
  }

  const elsewhere = setup(t);
  mkdirSync(join(elsewhere.root, '.git'));
  writeFileSync(join(elsewhere.root, '.git', 'HEAD'), 'ref: refs/heads/feature\n');
  await assert.rejects(scanBase(baseOpts(elsewhere)), /is on feature, not main/);
  assert.equal(elsewhere.calls.length, 0);
});

test('is skipped without a token or a Sonar project', async (t) => {
  const { options, calls } = setup(t);
  assert.equal((await runGate({ ...options, token: undefined })).status, 'skipped');
  assert.equal((await runGate({ ...options, target: { ...target, sonar: null } })).status, 'skipped');
  assert.equal(calls.length, 0);
});
