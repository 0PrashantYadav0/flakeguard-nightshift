import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge,
} from '@future-agi/omega-core';
import type { AgentWorkflow, AgentWorkflowCheckpoint, JsonObject, ModelProvider } from '@future-agi/omega-core';
import { z } from 'zod';
import { SupervisorReply, crewAgent, isModelUnavailable, parseReply } from './agents.ts';
import { AttemptRecord, AuditVerdict, FixContract, GateResult, PatchResult } from './contracts.ts';
import type { Finding, ShiftState, TargetConfig, TaskRecord } from './contracts.ts';
import { readJson, sha256, writeJsonAtomic } from './store.ts';

type Maybe<T> = T | Promise<T>;

export interface TestRun {
  seed: number;
  results: { file: string; name: string; passed: boolean; message?: string | null }[];
  crashed: boolean;
}

export interface Diff {
  patch: string;
  files: { path: string; added: number; removed: number }[];
}

export interface Worktree {
  path: string;
  branch: string;
  baseSha: string;
}

/** Everything that lives in sibling modules, so tests can hand in fakes. */
export interface Deps {
  model: ModelProvider;
  now(): Date;
  soakOnce(target: TargetConfig, root: string, seed: number, opts: { testFile?: string }): Maybe<TestRun>;
  classify(runs: TestRun[]): Maybe<Finding[]>;
  fetchIssues(target: TargetConfig, token: string): Maybe<Finding[]>;
  runSonarGate(input: { target: TargetConfig; root: string; token: string; changeKey: string; branch: string }): Maybe<GateResult>;
  git(cwd: string, ...args: string[]): Maybe<unknown>;
  createWorktree(target: TargetConfig, taskId: string, attempt: number): Maybe<Worktree>;
  reconcileWorktree(target: TargetConfig, taskId: string, attempt: number, sha: string | null): Maybe<unknown>;
  commitAll(path: string, message: string): Maybe<string | null>;
  diffFor(path: string, baseSha: string): Maybe<Diff>;
  openDraftPr(input: { target: TargetConfig; path: string; branch: string; title: string; body: string }): Maybe<string>;
  checkDiff(input: Diff & { contract: FixContract; protectedPaths: string[] }): Maybe<GateResult>;
  buildFixPrompt(finding: Finding, contract: FixContract, brief: string): string;
  runTirion(input: { cwd: string; prompt: string; model: string; profile: string; timeoutS: number }): Maybe<Omit<PatchResult, 'commitSha'>>;
  rememberRejection(finding: Finding, attempt: number, reason: string): Maybe<unknown>;
  recallLessons(finding: Finding): Maybe<string[]>;
  writeReport(state: ShiftState, runDir: string): Maybe<unknown>;
}

export interface Ctx {
  deps: Deps;
  /** `path` is absolute. */
  target: TargetConfig;
  runDir: string;
  sonarToken: string | null;
  tirion: { model: string; profile: string; timeoutS: number };
  /** `file::name` of tests already failing on the base branch; they say nothing about a fix. */
  baselineFailures: ReadonlySet<string>;
}

export interface AttemptOutcome {
  status: 'shipped' | 'rejected' | 'deferred';
  record: AttemptRecord;
  prUrl: string | null;
}

export const attemptDir = (runDir: string, taskId: string, attempt: number): string => join(runDir, 'tasks', taskId, `a${attempt}`);

export const testKey = (result: { file: string; name: string }): string => `${result.file}::${result.name}`;

const Saved = z.object({ sha256: z.string(), data: z.unknown() });

/** A step's stored result, or null when it is absent, torn or altered. */
export function readStep<T>(dir: string, name: string): T | null {
  let saved: z.output<typeof Saved> | null;
  try {
    saved = readJson(join(dir, `${name}.json`), Saved);
  } catch {
    return null;
  }
  if (saved === null || sha256(JSON.stringify(saved.data)) !== saved.sha256) return null;
  return saved.data as T;
}

async function step<T>(dir: string, name: string, work: () => Maybe<T>): Promise<T> {
  const done = readStep<T>(dir, name);
  if (done !== null) return done;
  const data = JSON.parse(JSON.stringify(await work())) as T;
  writeJsonAtomic(join(dir, `${name}.json`), { sha256: sha256(JSON.stringify(data)), data });
  return data;
}

const CheckpointFile = z.object({ checkpoint: z.custom<AgentWorkflowCheckpoint>((value) => typeof value === 'object') });

export function readCheckpoint(dir: string): AgentWorkflowCheckpoint | null {
  return readJson(join(dir, 'checkpoint.json'), CheckpointFile)?.checkpoint ?? null;
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function isRepoPath(file: string): boolean {
  const clean = normalize(file);
  return clean !== '.' && !clean.startsWith('..') && !clean.startsWith('/');
}

function excerpt(root: string, file: string): string {
  if (!isRepoPath(file) || !existsSync(join(root, file))) return '';
  return readFileSync(join(root, file), 'utf8').slice(0, 6000);
}

const IMPORT_PATTERN = /from\s+['"](\.[^'"\n]+)['"]/g;

function relatedFiles(root: string, file: string): string[] {
  const found: string[] = [];
  for (const [, specifier = ''] of excerpt(root, file).matchAll(IMPORT_PATTERN)) {
    const related = join(dirname(file), specifier);
    if (isRepoPath(related) && existsSync(join(root, related))) found.push(related);
  }
  return found.slice(0, 3);
}

async function recallPrompt(ctx: Ctx, finding: Finding): Promise<{ prompt: string; lessons: string[] }> {
  const { path: root } = ctx.target;
  const sourceFiles = relatedFiles(root, finding.file);
  const lessons = await ctx.deps.recallLessons(finding);
  const sections = [
    JSON.stringify({ findingId: finding.id, file: finding.file, sourceFiles }),
    `FINDING\n${JSON.stringify(finding)}`,
    `LESSONS FROM REJECTED ATTEMPTS\n${lessons.join('\n') || 'none'}`,
    ...[finding.file, ...sourceFiles].map((file) => `FILE ${file}\n${excerpt(root, file)}`),
  ];
  return { prompt: sections.join('\n\n'), lessons };
}

interface Locked {
  ok: boolean;
  reason: string;
  contract: FixContract | null;
  prompt: string;
}

function lockContract(dir: string, finding: Finding, reply: string, lessons: string[]): Locked {
  try {
    const contract = { ...parseReply(reply, FixContract), findingId: finding.id };
    const outside = contract.allowedFiles.find((file) => !isRepoPath(file));
    if (outside !== undefined) throw new Error(`allowed file outside the repository: ${outside}`);
    writeJsonAtomic(join(dir, 'contract.json'), contract);
    const prompt = [
      JSON.stringify({ findingId: finding.id }),
      `CONTRACT\n${JSON.stringify(contract)}`,
      `FAILURE\n${finding.evidence}`,
      `LESSONS\n${lessons.join('\n') || 'none'}`,
    ].join('\n\n');
    return { ok: true, reason: '', contract, prompt };
  } catch (error) {
    return { ok: false, reason: `strategist gave no valid contract: ${reasonOf(error)}`, contract: null, prompt: '' };
  }
}

interface Fix {
  ok: boolean;
  patch: PatchResult;
}

function failedPatch(summary: string): PatchResult {
  return { outcome: 'failed', sessionId: null, commitSha: null, summary, filesChanged: [], inputTokens: 0, outputTokens: 0, costUsd: null, durationMs: 0 };
}

async function fixWithTirion(ctx: Ctx, dir: string, task: TaskRecord, attempt: number, reply: string): Promise<Fix> {
  const { deps, target } = ctx;
  const contract = readStep<Locked>(dir, 'lock_contract')?.contract;
  if (!contract) return { ok: false, patch: failedPatch('no locked contract') };
  let brief: string;
  try {
    brief = parseReply(reply, SupervisorReply).brief;
  } catch {
    brief = reply;
  }
  try {
    const worktree = await step(dir, 'worktree', () => deps.createWorktree(target, task.id, attempt));
    const prompt = deps.buildFixPrompt(task.finding, contract, brief);
    const result = await deps.runTirion({ cwd: worktree.path, prompt, ...ctx.tirion });
    if (result.outcome !== 'patched') return { ok: false, patch: { ...result, commitSha: null } };
    const commitSha = await deps.commitAll(worktree.path, `fix: ${task.finding.title}`.slice(0, 72));
    const diff = await deps.diffFor(worktree.path, worktree.baseSha);
    const filesChanged = diff.files.map((file) => file.path);
    const outcome = commitSha === null ? 'no_change' : 'patched';
    return { ok: outcome === 'patched', patch: { ...result, outcome, commitSha, filesChanged } };
  } catch (error) {
    return { ok: false, patch: failedPatch(reasonOf(error)) };
  }
}

async function gate(name: GateResult['name'], check: () => Maybe<GateResult>): Promise<GateResult> {
  try {
    return GateResult.parse(await check());
  } catch (error) {
    return { name, status: 'fail', detail: `fail closed: ${reasonOf(error)}` };
  }
}

function verifySeeds(finding: Finding, verifyRuns: number): number[] {
  const seeds = new Set(finding.failSeeds);
  for (let seed = 1; seeds.size < verifyRuns; seed += 1) seeds.add(seed);
  return [...seeds];
}

function verifyProblem(ctx: Ctx, finding: Finding, run: TestRun): string | null {
  if (run.crashed || run.results.length === 0) return 'the test run crashed or reported nothing';
  const target = finding.testName === null ? null : testKey({ file: finding.file, name: finding.testName });
  if (target !== null && !run.results.some((result) => testKey(result) === target)) return `${target} did not run`;
  const broken = run.results.find(
    (result) => !result.passed && (testKey(result) === target || !ctx.baselineFailures.has(testKey(result))),
  );
  return broken ? `${testKey(broken)} failed` : null;
}

async function soakVerify(ctx: Ctx, finding: Finding, root: string): Promise<GateResult> {
  const seeds = verifySeeds(finding, ctx.target.verifyRuns);
  const opts = finding.kind === 'flaky' ? { testFile: finding.file } : {};
  for (const seed of seeds) {
    const problem = verifyProblem(ctx, finding, await ctx.deps.soakOnce(ctx.target, root, seed, opts));
    if (problem !== null) return { name: 'soak', status: 'fail', detail: `seed ${seed}: ${problem}` };
  }
  return { name: 'soak', status: 'pass', detail: `${seeds.length} seeded runs passed, including seeds [${finding.failSeeds.join(', ')}]` };
}

interface Checked {
  pass: boolean;
  gate: GateResult;
  prompt: string;
}

async function guardStep(ctx: Ctx, dir: string): Promise<Checked> {
  const result = await gate('guard', async () => {
    const worktree = readStep<Worktree>(dir, 'worktree')!;
    const contract = readStep<Locked>(dir, 'lock_contract')!.contract!;
    const diff = await ctx.deps.diffFor(worktree.path, worktree.baseSha);
    return ctx.deps.checkDiff({ ...diff, contract, protectedPaths: ctx.target.protectedPaths });
  });
  return { pass: result.status === 'pass', gate: result, prompt: '' };
}

async function soakStep(ctx: Ctx, dir: string, finding: Finding): Promise<Checked> {
  const result = await gate('soak', () => soakVerify(ctx, finding, readStep<Worktree>(dir, 'worktree')!.path));
  return { pass: result.status === 'pass', gate: result, prompt: '' };
}

async function auditPrompt(ctx: Ctx, dir: string, gates: GateResult[]): Promise<string> {
  const worktree = readStep<Worktree>(dir, 'worktree')!;
  const { patch } = await ctx.deps.diffFor(worktree.path, worktree.baseSha);
  const locked = readStep<Locked>(dir, 'lock_contract')!;
  return [
    JSON.stringify({ findingId: locked.contract?.findingId }),
    `CONTRACT\n${JSON.stringify(locked.contract)}`,
    `GATES\n${JSON.stringify(gates)}`,
    `DIFF\n${patch.slice(0, 20_000)}`,
  ].join('\n\n');
}

async function sonarStep(ctx: Ctx, dir: string, task: TaskRecord, attempt: number): Promise<Checked> {
  const { target, sonarToken } = ctx;
  const result = await gate('sonar', () => {
    if (target.sonar === null) return { name: 'sonar', status: 'skipped', detail: 'no Sonar project configured' };
    if (sonarToken === null) return { name: 'sonar', status: 'skipped', detail: 'SONAR_TOKEN is not set' };
    const worktree = readStep<Worktree>(dir, 'worktree')!;
    const changeKey = `flakeguard-${task.id}-a${attempt}`;
    return ctx.deps.runSonarGate({ target, root: worktree.path, token: sonarToken, changeKey, branch: worktree.branch });
  });
  // A target without a Sonar project has no such gate; a configured one that did not run has not passed.
  const pass = result.status === 'pass' || (result.status === 'skipped' && target.sonar === null);
  if (!pass) return { pass, gate: result, prompt: '' };
  const earlier = ['guard', 'soak_verify'].map((name) => readStep<Checked>(dir, name)!.gate);
  return { pass, gate: result, prompt: await auditPrompt(ctx, dir, [...earlier, result]) };
}

interface Decision {
  accepted: boolean;
  reason: string;
  prUrl: string | null;
  record: AttemptRecord;
}

function auditGate(reply: string): GateResult {
  try {
    const verdict = parseReply(reply, AuditVerdict);
    const approved = verdict.approve && verdict.rewardHacking === null;
    const cheat = verdict.rewardHacking === null ? '' : ` Reward hacking: ${verdict.rewardHacking}`;
    return { name: 'audit', status: approved ? 'pass' : 'fail', detail: `${verdict.reason}${cheat}` };
  } catch (error) {
    return { name: 'audit', status: 'fail', detail: `fail closed: ${reasonOf(error)}` };
  }
}

/** Why the attempt stops short of a PR, or null when everything passed. */
function rejection(locked: Locked, fix: Fix | null, checks: (Checked | null)[], audit: GateResult | null): string | null {
  if (!locked.ok) return locked.reason;
  if (!fix?.ok) return `tirion ${fix?.patch.outcome}: ${fix?.patch.summary}`;
  const failed = checks.find((check) => check !== null && !check.pass);
  if (failed) return `${failed.gate.name} gate ${failed.gate.status}: ${failed.gate.detail}`;
  if (audit?.status !== 'pass') return `auditor rejected: ${audit?.detail ?? 'no verdict'}`;
  return null;
}

async function ship(ctx: Ctx, dir: string, task: TaskRecord, gates: GateResult[]): Promise<{ prUrl: string | null; note: string }> {
  const worktree = readStep<Worktree>(dir, 'worktree')!;
  if (ctx.target.prRepo === null) return { prUrl: null, note: `no prRepo configured, branch ${worktree.branch} left local` };
  const { url } = await step(dir, 'pr', async () => ({
    url: await ctx.deps.openDraftPr({
      target: ctx.target,
      path: worktree.path,
      branch: worktree.branch,
      title: `fix: ${task.finding.title}`.slice(0, 72),
      body: gates.map((item) => `- ${item.name}: ${item.status} (${item.detail})`).join('\n'),
    }),
  }));
  return { prUrl: url, note: 'draft PR opened' };
}

async function decide(ctx: Ctx, dir: string, task: TaskRecord, attempt: number, reply: string): Promise<Decision> {
  const locked = readStep<Locked>(dir, 'lock_contract')!;
  const fix = readStep<Fix>(dir, 'tirion_fix');
  const checks = ['guard', 'soak_verify', 'sonar_gate'].map((name) => readStep<Checked>(dir, name));
  const audit = checks[2]?.pass ? auditGate(reply) : null;
  const gates = [...checks.flatMap((check) => (check ? [check.gate] : [])), ...(audit ? [audit] : [])];
  const rejected = rejection(locked, fix, checks, audit);
  let reason = rejected ?? '';
  let accepted = false;
  let prUrl: string | null = null;
  if (rejected === null) {
    try {
      const shipped = await ship(ctx, dir, task, gates);
      accepted = true;
      prUrl = shipped.prUrl;
      reason = `all gates passed; ${shipped.note}`;
    } catch (error) {
      // Not a lesson about the fix, so it is not remembered as one.
      reason = `could not open the draft PR: ${reasonOf(error)}`;
    }
  } else {
    await ctx.deps.rememberRejection(task.finding, attempt, rejected);
  }
  const record: AttemptRecord = {
    attempt,
    contract: locked.contract,
    patch: fix?.patch ?? null,
    gates,
    accepted,
    reason,
    startedAt: readStep<{ at: string }>(dir, 'started')!.at,
    endedAt: ctx.deps.now().toISOString(),
  };
  return { accepted, reason, prUrl, record };
}

function attemptTools(ctx: Ctx, dir: string, task: TaskRecord, attempt: number): ToolRegistry {
  const registry = new ToolRegistry();
  const add = (name: string, fields: string[], work: (args: Record<string, string>) => Maybe<unknown>): void => {
    registry.register(
      tool({
        name,
        description: name,
        inputSchema: Object.fromEntries(fields.map((field) => [field, 'string'])),
        execute: async (args) => (await step(dir, name, () => work(args as Record<string, string>))) as JsonObject,
      }),
    );
  };
  add('recall', [], () => recallPrompt(ctx, task.finding));
  add('lock_contract', ['reply'], ({ reply = '' }) =>
    lockContract(dir, task.finding, reply, readStep<{ lessons: string[] }>(dir, 'recall')!.lessons),
  );
  add('tirion_fix', ['reply'], ({ reply = '' }) => fixWithTirion(ctx, dir, task, attempt, reply));
  add('guard', [], () => guardStep(ctx, dir));
  add('soak_verify', [], () => soakStep(ctx, dir, task.finding));
  add('sonar_gate', [], () => sonarStep(ctx, dir, task, attempt));
  add('decide', ['reply'], ({ reply = '' }) => decide(ctx, dir, task, attempt, reply));
  return registry;
}

const CREW = ['strategist', 'supervisor', 'auditor'] as const;

/** Go on while the step says so; otherwise straight to `decide`, saving model calls. */
const gateEdges = (from: string, field: 'ok' | 'pass', next: string) => [
  workflowEdge(from, next, { kind: 'branch', condition: { path: `output.content.${field}`, equals: true } }),
  workflowEdge(from, 'decide', { kind: 'fallback' }),
];

export function attemptWorkflow(): AgentWorkflow {
  const [strategist, supervisor, auditor] = CREW.map((name) => crewAgent(name));
  return defineWorkflow({
    id: 'flakeguard-attempt',
    name: 'FlakeGuard attempt',
    steps: [
      inputStep(),
      toolStep('recall', 'recall'),
      agentStep('strategist', strategist!, { input: '{{nodes.recall.content.prompt}}' }),
      toolStep('lock_contract', 'lock_contract', { arguments: { reply: '{{nodes.strategist.content}}' } }),
      agentStep('supervisor', supervisor!, { input: '{{nodes.lock_contract.content.prompt}}' }),
      toolStep('tirion_fix', 'tirion_fix', { arguments: { reply: '{{nodes.supervisor.content}}' } }),
      toolStep('guard', 'guard'),
      toolStep('soak_verify', 'soak_verify'),
      toolStep('sonar_gate', 'sonar_gate'),
      agentStep('auditor', auditor!, { input: '{{nodes.sonar_gate.content.prompt}}' }),
      toolStep('decide', 'decide', { arguments: { reply: '{{nodes.auditor.content}}' } }),
      outputStep('final', { inputFrom: 'nodes.decide.content' }),
    ],
    edges: [
      workflowEdge('input', 'recall'),
      workflowEdge('recall', 'strategist'),
      workflowEdge('strategist', 'lock_contract'),
      ...gateEdges('lock_contract', 'ok', 'supervisor'),
      workflowEdge('supervisor', 'tirion_fix'),
      ...gateEdges('tirion_fix', 'ok', 'guard'),
      ...gateEdges('guard', 'pass', 'soak_verify'),
      ...gateEdges('soak_verify', 'pass', 'sonar_gate'),
      ...gateEdges('sonar_gate', 'pass', 'auditor'),
      workflowEdge('auditor', 'decide'),
      workflowEdge('decide', 'final'),
    ],
  }).workflow;
}

function outcomeOf(decision: Decision): AttemptOutcome {
  return {
    status: decision.accepted ? 'shipped' : 'rejected',
    record: AttemptRecord.parse(decision.record),
    prUrl: decision.prUrl,
  };
}

/** Runs one attempt as one workflow run, resuming from its checkpoint when one exists. */
export async function runAttempt(ctx: Ctx, task: TaskRecord, attempt: number): Promise<AttemptOutcome> {
  const dir = attemptDir(ctx.runDir, task.id, attempt);
  const decided = readStep<Decision>(dir, 'decide');
  if (decided) return outcomeOf(decided);
  const { at: startedAt } = await step(dir, 'started', () => ({ at: ctx.deps.now().toISOString() }));
  const workflow = attemptWorkflow();
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools: attemptTools(ctx, dir, task, attempt), providers: new ProviderRegistry().register(ctx.deps.model) }),
    agents: CREW.map((name) => crewAgent(name).spec),
    journal: false, // the step files are the idempotency record
    onEvent: (event) => {
      if (event.kind !== 'workflow.checkpointed') return;
      writeJsonAtomic(join(dir, 'checkpoint.json'), { workflowRunId: event.workflowRunId, checkpoint: event.checkpoint });
    },
  });
  const checkpoint = readCheckpoint(dir);
  const input = { input: { taskId: task.id, attempt } };
  const run = checkpoint ? await runner.resume(workflow, input, { checkpoint }) : await runner.run(workflow, input);
  const decision = readStep<Decision>(dir, 'decide');
  if (decision) return outcomeOf(decision);
  const error = run.steps.findLast((item) => item.status === 'failed')?.error ?? `workflow ended ${run.status}`;
  const unavailable = isModelUnavailable(error);
  const record: AttemptRecord = {
    attempt,
    contract: readStep<Locked>(dir, 'lock_contract')?.contract ?? null,
    patch: readStep<Fix>(dir, 'tirion_fix')?.patch ?? null,
    gates: [],
    accepted: false,
    reason: error,
    startedAt,
    endedAt: ctx.deps.now().toISOString(),
  };
  return { status: unavailable ? 'deferred' : 'rejected', record, prUrl: null };
}
