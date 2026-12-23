import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, posix } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { Finding, GateResult, TargetConfig } from './contracts.ts';
import { run as execRun } from './exec.ts';
import { isProtected } from './guard.ts';
import { redact, sha256 } from './store.ts';

const HOST = 'https://sonarcloud.io';
const MAX_FINDINGS = 20;
const REQUEST_TIMEOUT_MS = 30_000;
const SCAN_TIMEOUT_MS = 10 * 60_000;
const ANALYSIS_TIMEOUT_MS = 5 * 60_000;
const POLL_MS = 3000;
const RETRIES = 3;
const RETRY_MS = 1000;
const TRANSIENT = new Set([502, 503, 504]);
const TEST_FILE = /(?:^|\/)(?:test|tests|__tests__|__mocks__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test\.[cm]?[jt]sx?$/;

const Issue = z.object({
  key: z.string(),
  rule: z.string(),
  component: z.string(),
  message: z.string(),
  line: z.int().nonnegative().optional(),
});
type Issue = z.infer<typeof Issue>;
const IssuePage = z.object({ total: z.int().nonnegative(), issues: z.array(Issue) });
const CeTask = z.object({ task: z.object({ status: z.string() }) });
const QualityGate = z.object({
  projectStatus: z.object({
    status: z.string(),
    conditions: z
      .array(
        z.object({
          status: z.string(),
          metricKey: z.string(),
          actualValue: z.string().optional(),
          errorThreshold: z.string().optional(),
        }),
      )
      .default([]),
  }),
});

class HttpError extends Error {
  status: number;

  constructor(status: number, path: string) {
    super(`SonarQube Cloud answered HTTP ${status} for ${path}`);
    this.status = status;
  }
}

type Api = <S extends z.ZodType>(path: string, params: Record<string, string>, schema: S) => Promise<z.output<S>>;

function client(token: string | undefined, fetchFn: typeof fetch, sleep: (ms: number) => Promise<unknown> = delay): Api {
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  // Every request is a GET, so repeating one is safe.
  const get = async (url: string, path: string): Promise<unknown> => {
    for (let retry = 0; ; retry++) {
      try {
        const response = await fetchFn(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        if (!response.ok) throw new HttpError(response.status, path);
        return await response.json();
      } catch (error) {
        // A body that is not JSON arrived whole, so it is not a network error.
        const transient = error instanceof HttpError ? TRANSIENT.has(error.status) : !(error instanceof SyntaxError);
        if (!transient || retry === RETRIES) throw error;
        await sleep(RETRY_MS * (retry + 1));
      }
    }
  };
  return async (path, params, schema) => {
    const url = `${HOST}/${path}?${new URLSearchParams(params).toString()}`;
    return schema.parse(await get(url, path));
  };
}

function toFinding(issue: Issue, projectKey: string, { name: target, protectedPaths }: TargetConfig): Finding | null {
  const prefix = `${projectKey}:`;
  if (!issue.component.startsWith(prefix)) return null;
  const file = issue.component.slice(prefix.length);
  if (file.startsWith('/') || file.split('/').includes('..') || TEST_FILE.test(file)) return null;
  // The guard would refuse any fix there, so do not spend attempts on one.
  if (isProtected(file, protectedPaths)) return null;
  return {
    id: `${target}-sonar-${sha256(issue.key).slice(0, 12)}`,
    target,
    kind: 'sonar',
    title: `${issue.rule}: ${issue.message}`.slice(0, 160),
    file,
    testName: null,
    line: issue.line ?? null,
    evidence: issue.message.slice(0, 1500),
    failures: 0,
    runs: 0,
    failSeeds: [],
    rule: issue.rule,
    sonarKey: issue.key,
  };
}

export async function fetchIssues(
  target: TargetConfig,
  token: string | undefined,
  fetchFn: typeof fetch = fetch,
): Promise<Finding[]> {
  if (!target.sonar) return [];
  const { organization, projectKey } = target.sonar;
  const api = client(token, fetchFn);
  const base = { componentKeys: projectKey, organization, resolved: 'false', ps: '500' };
  let page: z.infer<typeof IssuePage>;
  try {
    page = await api('api/issues/search', { ...base, impactSoftwareQualities: 'RELIABILITY,SECURITY' }, IssuePage);
  } catch (error) {
    // Servers without the software quality filter reject it as a bad request.
    if (!(error instanceof HttpError) || error.status !== 400) throw error;
    page = await api('api/issues/search', { ...base, types: 'BUG,VULNERABILITY' }, IssuePage);
  }
  return page.issues
    .map((issue) => toFinding(issue, projectKey, target))
    .filter((finding) => finding !== null)
    .slice(0, MAX_FINDINGS);
}

export interface GateOptions {
  target: TargetConfig;
  root: string;
  token: string | undefined;
  changeKey: string;
  branch: string;
  run?: typeof execRun;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<unknown>;
}

// Tests sit beside the sources in these repos, so both trees are the root and the patterns tell them apart.
function layoutProperties(target: TargetConfig): Record<string, string> {
  const tests = target.testDirs.flatMap((dir) => target.testFiles.map((glob) => posix.join(dir, glob)));
  const testPatterns = [...tests, '**/*.test.*'].join(',');
  return {
    sources: '.',
    tests: '.',
    'test.inclusions': testPatterns,
    exclusions: `${testPatterns},node_modules/**,.flakeguard/**,**/*.d.ts,**/*.test-d.ts`,
    // No coverage is uploaded, so the gate must not ask for any.
    'coverage.exclusions': '**',
  };
}

interface ScanRequest {
  target: TargetConfig;
  root: string;
  token: string;
  run?: typeof execRun;
}

async function scan(request: ScanRequest, extra: Record<string, string>): Promise<string> {
  const { root, target, token, run = execRun } = request;
  if (!target.sonar) throw new Error('target has no Sonar project');
  const { organization, projectKey } = target.sonar;
  const scratch = join(root, '.scannerwork');
  // A report left by an earlier scan must never vouch for this one.
  rmSync(scratch, { recursive: true, force: true });
  const properties = {
    projectKey,
    organization,
    'host.url': HOST,
    ...extra,
    ...layoutProperties(target),
    'scm.provider': 'git',
  };
  const flags = Object.entries(properties).map(([name, value]) => `-Dsonar.${name}=${value}`);
  const exit = await run(['npx', '-y', '@sonar/scan', ...flags], {
    cwd: root,
    timeoutMs: SCAN_TIMEOUT_MS,
    env: { SONAR_TOKEN: token },
  });
  if (exit.timedOut) throw new Error('scanner timed out');
  if (exit.code !== 0) {
    const output = `${exit.stdout}\n${exit.stderr}`;
    throw new Error(`scanner exited ${exit.code ?? exit.signal}: ${output.trim().slice(-600)}`);
  }
  const report = readFileSync(join(scratch, 'report-task.txt'), 'utf8');
  const taskId = /^ceTaskId=(\S+)/m.exec(report)?.[1];
  if (!taskId) throw new Error('no ceTaskId in report-task.txt');
  return taskId;
}

async function waitForAnalysis(api: Api, id: string, sleep: (ms: number) => Promise<unknown>): Promise<void> {
  const deadline = Date.now() + ANALYSIS_TIMEOUT_MS;
  for (let poll = 0; poll < ANALYSIS_TIMEOUT_MS / POLL_MS && Date.now() < deadline; poll++) {
    const { task } = await api('api/ce/task', { id }, CeTask);
    if (task.status === 'SUCCESS') return;
    if (task.status !== 'PENDING' && task.status !== 'IN_PROGRESS') throw new Error(`analysis ${task.status}`);
    await sleep(POLL_MS);
  }
  throw new Error('analysis did not finish within 5 minutes');
}

async function verdict(api: Api, projectKey: string, organization: string, changeKey: string): Promise<GateResult> {
  const { projectStatus } = await api(
    'api/qualitygates/project_status',
    { projectKey, pullRequest: changeKey },
    QualityGate,
  );
  const found = await api(
    'api/issues/search',
    { componentKeys: projectKey, organization, pullRequest: changeKey, resolved: 'false', ps: '20' },
    IssuePage,
  );
  if (projectStatus.status === 'OK' && found.total === 0) {
    return { name: 'sonar', status: 'pass', detail: 'quality gate OK, 0 new issues' };
  }
  const conditions = projectStatus.conditions
    .filter((c) => c.status !== 'OK')
    .map((c) => `condition ${c.metricKey}: ${c.actualValue ?? '?'} (threshold ${c.errorThreshold ?? '?'})`);
  const issues = found.issues.map((i) => `${i.rule} ${i.component}:${i.line ?? 0} ${i.message}`);
  const summary = `quality gate ${projectStatus.status}, ${found.total} new issues`;
  return { name: 'sonar', status: 'fail', detail: [summary, ...conditions, ...issues].join('\n') };
}

// Without pull request parameters the upload counts as the main branch, so it must be that.
function assertOnBase(target: TargetConfig): void {
  const head = join(target.path, '.git', 'HEAD');
  if (!existsSync(head)) return;
  const branch = /^ref: refs\/heads\/(.+)$/m.exec(readFileSync(head, 'utf8'))?.[1];
  if (branch !== undefined && branch !== target.baseBranch) {
    throw new Error(`${target.path} is on ${branch}, not ${target.baseBranch}`);
  }
}

/** Analyses the base branch, which a pull request analysis is compared against. */
export async function scanBase(opts: {
  target: TargetConfig;
  token: string;
  run?: typeof execRun;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<unknown>;
}): Promise<void> {
  const { target, token, sleep = delay } = opts;
  try {
    if (!token) throw new Error('no SONAR_TOKEN');
    assertOnBase(target);
    const taskId = await scan({ ...opts, root: target.path }, {});
    // The target is a checkout of its own; leave no scanner scratch in it.
    rmSync(join(target.path, '.scannerwork'), { recursive: true, force: true });
    await waitForAnalysis(client(token, opts.fetch ?? fetch, sleep), taskId, sleep);
  } catch (error) {
    const message = (error as Error).message;
    throw new Error(`base analysis of ${target.name} failed: ${redact(token ? message.replaceAll(token, '[redacted]') : message)}`);
  }
}

export async function runGate(opts: GateOptions): Promise<GateResult> {
  const { target, token, changeKey, sleep = delay } = opts;
  if (!token) return { name: 'sonar', status: 'skipped', detail: 'no SONAR_TOKEN' };
  if (!target.sonar) return { name: 'sonar', status: 'skipped', detail: 'target has no Sonar project' };
  const { organization, projectKey } = target.sonar;
  try {
    const api = client(token, opts.fetch ?? fetch, sleep);
    const taskId = await scan(
      { ...opts, token },
      { 'pullrequest.key': changeKey, 'pullrequest.branch': opts.branch, 'pullrequest.base': target.baseBranch },
    );
    await waitForAnalysis(api, taskId, sleep);
    const gate = await verdict(api, projectKey, organization, changeKey);
    return { ...gate, detail: redact(gate.detail.replaceAll(token, '[redacted]')) };
  } catch (error) {
    const message = (error as Error).message.replaceAll(token, '[redacted]');
    return { name: 'sonar', status: 'fail', detail: `fail closed: ${redact(message)}` };
  }
}
