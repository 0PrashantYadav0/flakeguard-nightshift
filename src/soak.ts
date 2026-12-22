import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, posix, relative, resolve } from 'node:path';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import type { Finding, Tally, TargetConfig } from './contracts.ts';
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
const ID_CAP = 60;
const SEED_CAP = 10;
export const JITTER = new URL('jitter.mjs', import.meta.url).href;

interface XmlCase {
  name: string;
  classname?: string;
  file?: string;
  skipped?: unknown;
  // A string is the attribute of the same name, which newer node adds beside the element.
  failure?: (XmlProblem | string)[];
  error?: (XmlProblem | string)[];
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
  const problems = [...(testcase.failure ?? []), ...(testcase.error ?? [])];
  // The element carries the stack trace; the attribute only repeats its first line.
  const problem = problems.find((entry) => typeof entry !== 'string') ?? problems[0];
  const detail = typeof problem === 'string' ? problem : (problem?.text ?? problem?.message);
  return {
    file,
    name: [...path, testcase.name].join(' > '),
    passed: problem === undefined,
    message: problem === undefined ? '' : (detail ?? 'test failed'),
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

function command(target: TargetConfig, seed: number, report: string): string[] {
  if (target.runner === 'vitest') {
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
    ...target.testFiles,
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
    const outcome = await run(command(target, seed, report), {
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

/** Folds one run into the tallies, so that a shift keeps counts rather than every run it has made. */
export function addRun(tallies: Tally[], targetName: string, { seed, results }: TestRun): void {
  const keyOf = (entry: { file: string; name: string }): string => `${entry.file}\0${entry.name}`;
  // Tests sharing a name count once per run, failed if any of them failed.
  const outcomes = new Map<string, TestResult>();
  for (const result of results) {
    if (outcomes.get(keyOf(result))?.passed !== false) outcomes.set(keyOf(result), result);
  }
  const known = new Map(tallies.filter((entry) => entry.target === targetName).map((entry) => [keyOf(entry), entry]));
  for (const [key, { file, name, passed, message }] of outcomes) {
    let entry = known.get(key);
    if (entry === undefined) {
      entry = { target: targetName, file, name, runs: 0, failures: 0, failSeeds: [], message: '' };
      tallies.push(entry);
    }
    entry.runs += 1;
    if (passed) continue;
    entry.failures += 1;
    if (entry.failSeeds.length < SEED_CAP) entry.failSeeds.push(seed);
    // Redacted before trimming, so that the cut cannot leave half a secret.
    entry.message ||= redact(message.trim()).slice(0, EVIDENCE_CAP);
  }
}

function findingId(target: string, file: string, name: string): string {
  const hash = sha256(`${file}\0${name}`).slice(0, 8);
  const prefix = target.slice(0, ID_CAP - hash.length - 1);
  const words = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const label = words.join('-').slice(0, Math.max(0, ID_CAP - prefix.length - hash.length - 2));
  // The words are joined by single hyphens, so the cut can leave at most one at the end.
  return [prefix, label.replace(/-$/, ''), hash].filter(Boolean).join('-');
}

function toFinding({ target, file, name, runs, failures, failSeeds, message }: Tally): Finding {
  return {
    id: findingId(target, file, name),
    target,
    kind: 'flaky',
    title: `Flaky test: ${name}`,
    file,
    testName: name,
    line: null,
    evidence: message,
    failures,
    runs,
    failSeeds: [...failSeeds],
    rule: null,
    sonarKey: null,
  };
}

export function classify(tallies: Tally[]): Finding[] {
  return tallies
    .filter((entry) => entry.failures > 0 && entry.failures < entry.runs)
    .map(toFinding)
    .sort((a, b) => b.failures / b.runs - a.failures / a.runs || a.id.localeCompare(b.id));
}
