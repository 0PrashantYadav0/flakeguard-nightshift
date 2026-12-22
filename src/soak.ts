import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, posix, relative, resolve } from 'node:path';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import type { Finding, TargetConfig } from './contracts.ts';
import { run } from './exec.ts';
import { redact, sha256 } from './store.ts';

export interface TestResult {
  file: string;
  name: string;
  passed: boolean;
  message: string;
}

export interface TestRun {
  seed: number;
  results: TestResult[];
  crashed: boolean;
}

const SUITE_TIMEOUT_MS = 10 * 60_000;
const EVIDENCE_CAP = 1500;
const JITTER = new URL('jitter.mjs', import.meta.url).href;

interface XmlCase {
  name: string;
  classname?: string;
  file?: string;
  skipped?: unknown;
  failure?: XmlProblem[];
  error?: XmlProblem[];
}

interface XmlProblem {
  message?: string;
  text?: string;
}

interface XmlSuite {
  name?: string;
  testsuite?: XmlSuite[];
  testcase?: XmlCase[];
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  textNodeName: 'text',
  parseTagValue: false,
  // Stack traces are full of escaped characters; the default expansion cap would reject a large report.
  processEntities: { maxExpandedLength: Number.MAX_SAFE_INTEGER },
  isArray: (tag) => ['testsuite', 'testcase', 'failure', 'error'].includes(tag),
});

function toResult(testcase: XmlCase, path: string[], file: string): TestResult {
  const problem = testcase.failure?.[0] ?? testcase.error?.[0];
  return {
    file,
    name: [...path, testcase.name].join(' > '),
    passed: problem === undefined,
    message: problem === undefined ? '' : (problem.text ?? problem.message ?? 'test failed'),
  };
}

// node nests describe() blocks as suites and names the file in an attribute. vitest has one suite per file,
// puts the describe path in the test name and the file, relative to the suite dir, in classname.
function collect(suite: XmlSuite, path: string[], fileOf: (testcase: XmlCase) => string): TestResult[] {
  const own = (suite.testcase ?? [])
    .filter((testcase) => testcase.skipped === undefined)
    .map((testcase) => toResult(testcase, path, fileOf(testcase)));
  const nested = (suite.testsuite ?? []).flatMap((child) =>
    collect(child, child.testcase?.[0]?.file === undefined ? path : [...path, child.name ?? ''], fileOf),
  );
  return [...own, ...nested];
}

function parseReport(xml: string, fileOf: (testcase: XmlCase) => string): TestResult[] {
  const valid = XMLValidator.validate(xml);
  if (valid !== true) throw new Error(valid.err.msg);
  const document = parser.parse(xml) as { testsuites?: XmlSuite | '' };
  if (document.testsuites === undefined) throw new Error('not a JUnit report');
  return document.testsuites === '' ? [] : collect(document.testsuites, [], fileOf);
}

function command(runner: TargetConfig['runner'], seed: number, report: string): string[] {
  if (runner === 'vitest') {
    return [
      'node_modules/.bin/vitest',
      'run',
      '--sequence.shuffle',
      `--sequence.seed=${seed}`,
      '--reporter=junit',
      `--outputFile=${report}`,
    ];
  }
  return [
    process.execPath,
    '--test',
    '--test-reporter=junit',
    `--test-reporter-destination=${report}`,
    'test/**/*.test.*',
  ];
}

async function soakDir(target: TargetConfig, root: string, dir: string, seed: number): Promise<TestResult[] | null> {
  const scratchRoot = join(root, '.flakeguard');
  mkdirSync(scratchRoot, { recursive: true });
  // A killed shift can leave reports behind; they must never end up in a fix commit.
  writeFileSync(join(scratchRoot, '.gitignore'), '*\n');
  const scratch = mkdtempSync(join(scratchRoot, 'soak-'));
  try {
    const report = join(scratch, 'junit.xml');
    const outcome = await run(command(target.runner, seed, report), {
      cwd: join(root, dir),
      timeoutMs: SUITE_TIMEOUT_MS,
      env: {
        NODE_OPTIONS: `--import=${JITTER}`,
        FLAKEGUARD_SEED: String(seed),
        FLAKEGUARD_JITTER_MS: String(target.jitterMs),
      },
    });
    const results = parseReport(readFileSync(report, 'utf8'), (testcase) => {
      if (target.runner === 'vitest') return posix.join(dir, testcase.classname ?? '');
      if (testcase.file === undefined) throw new Error('report does not name test files');
      return relative(root, testcase.file);
    });
    // A failing exit that no test accounts for means the report does not tell the whole story.
    const unexplained = outcome.code !== 0 && results.every((result) => result.passed);
    return outcome.timedOut || unexplained ? null : results;
  } catch {
    // The runner did not start, or left no readable report.
    return null;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function suiteDirs(testDirs: string[], testFile: string | undefined): string[] {
  if (testFile === undefined) return testDirs;
  const owners = testDirs
    .filter((dir) => !posix.relative(dir, testFile).startsWith('..'))
    .sort((a, b) => posix.normalize(b).length - posix.normalize(a).length);
  if (owners.length === 0) throw new Error(`no test directory owns ${testFile}`);
  return owners.slice(0, 1);
}

export async function soakOnce(
  target: TargetConfig,
  root: string,
  seed: number,
  opts: { testFile?: string } = {},
): Promise<TestRun> {
  // Runners report real paths, so relative file names need the real root.
  const realRoot = realpathSync(resolve(root));
  const testRun: TestRun = { seed, results: [], crashed: false };
  for (const dir of suiteDirs(target.testDirs, opts.testFile)) {
    const results = await soakDir(target, realRoot, dir, seed);
    if (results === null) testRun.crashed = true;
    else testRun.results.push(...results);
  }
  return testRun;
}

export async function soak(
  target: TargetConfig,
  root: string,
  seeds: number[],
  onRun: (testRun: TestRun) => void | Promise<void>,
): Promise<TestRun[]> {
  const runs: TestRun[] = [];
  for (const seed of seeds) {
    const testRun = await soakOnce(target, root, seed);
    runs.push(testRun);
    await onRun(testRun);
  }
  return runs;
}

interface Tally {
  file: string;
  name: string;
  runs: number;
  failSeeds: number[];
  message: string;
}

function tally(runs: TestRun[]): Tally[] {
  const tallies = new Map<string, Tally>();
  for (const { seed, results } of runs) {
    // Tests sharing a name count once per run, failed if any of them failed.
    const outcomes = new Map<string, TestResult>();
    for (const result of results) {
      const key = `${result.file}\0${result.name}`;
      if (outcomes.get(key)?.passed !== false) outcomes.set(key, result);
    }
    for (const [key, { file, name, passed, message }] of outcomes) {
      const entry = tallies.get(key) ?? { file, name, runs: 0, failSeeds: [], message: '' };
      tallies.set(key, entry);
      entry.runs += 1;
      if (!passed) {
        entry.failSeeds.push(seed);
        entry.message ||= message;
      }
    }
  }
  return [...tallies.values()];
}

function findingId(file: string, name: string): string {
  const words = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const label = words.join('-').slice(0, 40);
  return `flaky-${label}-${sha256(`${file}\0${name}`).slice(0, 8)}`;
}

function toFinding({ file, name, runs, failSeeds, message }: Tally): Finding {
  return {
    id: findingId(file, name),
    kind: 'flaky',
    title: `Flaky test: ${name}`,
    file,
    testName: name,
    line: null,
    evidence: redact(message.trim()).slice(0, EVIDENCE_CAP),
    failures: failSeeds.length,
    runs,
    failSeeds,
    rule: null,
    sonarKey: null,
  };
}

export function classify(runs: TestRun[]): Finding[] {
  return tally(runs)
    .filter((entry) => entry.failSeeds.length > 0 && entry.failSeeds.length < entry.runs)
    .map(toFinding)
    .sort((a, b) => b.failures / b.runs - a.failures / a.runs || a.id.localeCompare(b.id));
}
