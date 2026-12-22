import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Finding, Tally, TargetConfig } from '../src/contracts.ts';
import { run } from '../src/exec.ts';
import { addRun, classify, soakOnce } from '../src/soak.ts';
import type { TestRun } from '../src/soak.ts';

function config(overrides: Partial<TargetConfig> = {}): TargetConfig {
  return TargetConfig.parse({
    name: 'demo',
    path: '.',
    baseBranch: 'main',
    prRepo: null,
    setup: [],
    runner: 'node',
    testDirs: ['.'],
    testFiles: ['test/**/*.test.*'],
    protectedPaths: [],
    sonar: null,
    jitterMs: 0,
    iterationsPerCycle: 1,
    verifyRuns: 1,
    maxAttempts: 1,
    ...overrides,
  });
}

function project(t: TestContext, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'fg-soak-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** A stand-in for vitest that writes `report` to --outputFile and exits with `code`. */
function fakeVitest(t: TestContext, report: string, code = 0): string {
  const script = `#!/usr/bin/env node
const { writeFileSync, appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync('argv.txt', args.join(' ') + '\\n');
const out = args.find((a) => a.startsWith('--outputFile=')).slice('--outputFile='.length);
writeFileSync(out, ${JSON.stringify(report)});
process.exit(${code});
`;
  const root = project(t, { 'web/node_modules/.bin/vitest': script });
  chmodSync(join(root, 'web/node_modules/.bin/vitest'), 0o755);
  return root;
}

const vitest = config({ runner: 'vitest', testDirs: ['web'] });

const suiteFile = `
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
describe('outer', () => {
  test('passes', () => {});
  test('fails', () => assert.fail('boom <here>'));
  test.skip('skipped', () => {});
});
test('top', () => {});
`;

test('soakOnce reads node results with repo-relative files and suite names, and cleans up', async (t) => {
  const root = project(t, { 'pkg/test/a.test.mjs': suiteFile });
  const result = await soakOnce(config({ testDirs: ['pkg'] }), root, 7);
  assert.equal(result.seed, 7);
  assert.equal(result.crashed, false);
  assert.deepEqual(
    result.results.map(({ file, name, passed }) => [file, name, passed]),
    [
      ['pkg/test/a.test.mjs', 'top', true],
      ['pkg/test/a.test.mjs', 'outer > passes', true],
      ['pkg/test/a.test.mjs', 'outer > fails', false],
    ],
  );
  assert.match(result.results[2]?.message ?? '', /boom <here>/);
  assert.deepEqual(readdirSync(join(root, '.flakeguard')), ['.gitignore']);
});

test('soakOnce runs only the suite that owns testFile', async (t) => {
  const passing = "import { test } from 'node:test';\ntest('ok', () => {});\n";
  const root = project(t, { 'one/test/a.test.mjs': passing, 'two/test/b.test.mjs': passing });
  const target = config({ testDirs: ['one', 'two'] });
  const result = await soakOnce(target, root, 1, { testFile: 'two/test/b.test.mjs' });
  assert.deepEqual(result.results.map((r) => r.file), ['two/test/b.test.mjs']);
  await assert.rejects(soakOnce(target, root, 1, { testFile: 'three/test/c.test.mjs' }), /no test directory owns/);
});

test('soakOnce passes vitest the shuffle seed and reads its report', async (t) => {
  const root = fakeVitest(
    t,
    `<testsuites><testsuite name="test/a.test.ts">
      <testcase classname="test/a.test.ts" name="cart &gt; adds"/>
      <testcase classname="test/a.test.ts" name="cart &gt; removes"><failure message="nope">trace</failure></testcase>
    </testsuite></testsuites>`,
    1,
  );
  const result = await soakOnce(vitest, root, 42);
  assert.equal(result.crashed, false);
  assert.deepEqual(result.results, [
    { file: 'web/test/a.test.ts', name: 'cart > adds', passed: true, message: '' },
    { file: 'web/test/a.test.ts', name: 'cart > removes', passed: false, message: 'trace' },
  ]);
  const argv = await run(['cat', 'web/argv.txt'], { cwd: root, timeoutMs: 5000 });
  assert.match(argv.stdout, /^run --sequence\.shuffle --sequence\.seed=42 --reporter=junit --outputFile=/);
});

test('a missing, invalid or unexplained report means crashed', async (t) => {
  const cases = [
    project(t, { 'web/empty': '' }),
    fakeVitest(t, '<testsuites><testsuite name="cut off">'),
    fakeVitest(t, '<html/>'),
    fakeVitest(t, '<testsuites><testsuite><testcase classname="a" name="b"/></testsuite></testsuites>', 1),
  ];
  for (const root of cases) {
    assert.deepEqual(await soakOnce(vitest, root, 1), { seed: 1, results: [], crashed: true });
  }
});

function runOf(seed: number, outcomes: Record<string, boolean>): TestRun {
  const results = Object.entries(outcomes).map(([name, passed]) => ({
    file: 'test/a.test.ts',
    name,
    passed,
    message: passed ? '' : `  ${name} broke ${'x'.repeat(2000)}`,
  }));
  return { seed, results, crashed: false };
}

test('classify keeps only tests that both passed and failed, worst first', () => {
  const tallies: Tally[] = [];
  for (const testRun of [
    runOf(1, { stable: true, broken: false, rare: true, often: false }),
    runOf(2, { stable: true, broken: false, rare: false, often: false }),
    runOf(3, { stable: true, broken: false, rare: true, often: true }),
  ]) {
    addRun(tallies, 'delay', testRun);
  }
  const findings = classify(tallies);
  assert.deepEqual(
    findings.map((f) => [f.testName, f.failures, f.runs, f.failSeeds]),
    [
      ['often', 2, 3, [1, 2]],
      ['rare', 1, 3, [2]],
    ],
  );
  for (const finding of findings) Finding.parse(finding);
  assert.match(findings[0]?.id ?? '', /^delay-often-[a-f0-9]{8}$/);
  assert.equal(findings[0]?.target, 'delay');
  assert.match(findings[0]?.evidence ?? '', /^often broke/);
  assert.equal(findings[0]?.evidence.length, 1500);
});

test('addRun keeps targets apart, caps seeds and the id, and redacts the first message', () => {
  const tallies: Tally[] = [];
  const name = 'a very long test name that goes on and on and on and on for ever';
  const results = (passed: boolean, message: string) => [{ file: 'test.js', name, passed, message }];
  addRun(tallies, 'p-debounce', { seed: 0, crashed: false, results: results(true, '') });
  for (let seed = 1; seed <= 12; seed += 1) {
    const message = `try ${seed} ghp_abcdefghij`;
    addRun(tallies, 'p-debounce', { seed, crashed: false, results: results(false, message) });
  }
  addRun(tallies, 'delay', { seed: 13, crashed: false, results: results(false, 'always') });
  for (const entry of tallies) Tally.parse(entry);
  assert.deepEqual(
    tallies.map((entry) => [entry.target, entry.runs, entry.failures, entry.failSeeds.length]),
    [['p-debounce', 13, 12, 10], ['delay', 1, 1, 1]],
  );
  const [finding, ...others] = classify(tallies);
  assert.equal(others.length, 0);
  assert.equal(finding?.evidence, 'try 1 [redacted]');
  assert.match(finding?.id ?? '', /^p-debounce-a-very-long-[a-z-]+-[a-f0-9]{8}$/);
  assert.ok((finding?.id.length ?? 0) <= 60);
});

const RECORD_STALLS = `
const wait = Atomics.wait;
const stalls = [];
Atomics.wait = (cell, index, value, ms) => { stalls.push(ms); return wait(cell, index, value, ms); };
setTimeout(() => console.log(JSON.stringify(stalls.slice(0, 2))), 600);
`;

async function stalls(seed: string, maxMs: string): Promise<number[]> {
  const jitter = new URL('../src/jitter.mjs', import.meta.url).href;
  const result = await run([process.execPath, `--import=${jitter}`, '-e', RECORD_STALLS], {
    cwd: import.meta.dirname,
    timeoutMs: 5000,
    env: { FLAKEGUARD_SEED: seed, FLAKEGUARD_JITTER_MS: maxMs },
  });
  return JSON.parse(result.stdout) as number[];
}

test('jitter replays the same stalls for a seed and is off at zero', async () => {
  const [first, again, other, off] = await Promise.all([
    stalls('1', '20'),
    stalls('1', '20'),
    stalls('2', '20'),
    stalls('1', '0'),
  ]);
  assert.equal(first.length, 2);
  assert.ok(first.every((ms) => ms >= 0 && ms < 20));
  assert.deepEqual(again, first);
  assert.notDeepEqual(other, first);
  assert.deepEqual(off, []);
});

test('a root-level test.js named by testFiles is soaked with the seed, and nothing else runs', async (t) => {
  const root = project(t, {
    'test.js': `
const { test } = require('node:test');
const assert = require('node:assert/strict');
test('steady', () => {});
test('seeded', () => assert.equal(Number(process.env.FLAKEGUARD_SEED) % 2, 0));
`,
    'test/other.test.js': "require('node:test').test('not selected', () => {});\n",
  });
  const target = config({ testFiles: ['test.js'] });
  const tallies: Tally[] = [];
  for (const seed of [1, 2]) addRun(tallies, 'delay', await soakOnce(target, root, seed));
  assert.deepEqual(tallies.map((t) => [t.file, t.name, t.runs, t.failures]), [
    ['test.js', 'steady', 2, 0],
    ['test.js', 'seeded', 2, 1],
  ]);
});
