import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { isModelUnavailable, scoutOrder } from './agents.ts';
import { Finding, ShiftState, TargetConfig } from './contracts.ts';
import type { TaskRecord } from './contracts.ts';
import { appendJsonl, createLogger, readJson, writeJsonAtomic } from './store.ts';
import { attemptDir, readCheckpoint, readStep, runAttempt, testKey } from './workflow.ts';
import type { Ctx, Deps, TestRun } from './workflow.ts';

const HEARTBEAT_MS = 4 * 60_000;
const MAX_BROKEN_SOAKS = 10;

export interface ShiftOptions {
  /** `path` is absolute. */
  target: TargetConfig;
  hours: number;
  demo: boolean;
  stateDir: string;
  sonarToken: string | null;
  tirion: Ctx['tirion'];
}

const Pointer = z.object({ shiftId: z.string().regex(/^[a-z0-9-]+$/) });

export function currentRunDir(stateDir: string): string | null {
  const pointer = readJson(join(stateDir, 'current.json'), Pointer);
  return pointer ? join(stateDir, pointer.shiftId) : null;
}

export const readState = (runDir: string): ShiftState | null => readJson(join(runDir, 'state.json'), ShiftState);

interface Shift {
  options: ShiftOptions;
  deps: Deps;
  state: ShiftState;
  runDir: string;
  runs: TestRun[];
  logger: ReturnType<typeof createLogger>;
  brokenSoaks: number;
}

const save = (shift: Shift): void => writeJsonAtomic(join(shift.runDir, 'state.json'), shift.state);
const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const timeLeft = (shift: Shift): boolean => shift.deps.now() < new Date(shift.state.deadline);
const halted = (shift: Shift): boolean => !timeLeft(shift) || shift.brokenSoaks >= MAX_BROKEN_SOAKS;

function readRuns(runDir: string): TestRun[] {
  let text: string;
  try {
    text = readFileSync(join(runDir, 'runs.jsonl'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const runs: TestRun[] = [];
  for (const line of text.split('\n')) {
    try {
      runs.push(JSON.parse(line) as TestRun);
    } catch {
      // A kill can tear the last line; that run is simply not counted.
    }
  }
  return runs;
}

function newShift(options: ShiftOptions, now: Date): ShiftState {
  return {
    shiftId: `shift-${now.toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`,
    mode: options.demo ? 'demo' : 'live',
    target: options.target.name,
    startedAt: now.toISOString(),
    deadline: new Date(now.getTime() + options.hours * 3_600_000).toISOString(),
    status: 'running',
    cycle: 0,
    nextSeed: 1,
    soakRuns: 0,
    testExecutions: 0,
    recoveries: [],
    tasks: [],
    endedAt: null,
  };
}

function contextFor(shift: Shift): Ctx {
  const { options, deps, runDir, runs } = shift;
  const baselineFailures = new Set(runs.flatMap((run) => run.results.filter((result) => !result.passed).map(testKey)));
  return { deps, target: options.target, runDir, sonarToken: options.sonarToken, tirion: options.tirion, baselineFailures };
}

async function recoverTask(shift: Shift, task: TaskRecord | undefined): Promise<void> {
  const { deps, options, logger, state } = shift;
  let step: string | null = null;
  let stepsSkipped = 0;
  if (task) {
    const attempt = task.attempts.length + 1;
    const dir = attemptDir(shift.runDir, task.id, attempt);
    const checkpoint = readCheckpoint(dir);
    step = readStep(dir, 'decide') ? 'output' : (checkpoint?.nextNodeIds[0] ?? 'input');
    stepsSkipped = checkpoint?.completedNodeIds.filter((id) => id !== 'input').length ?? 0;
    const worktree = readStep<{ baseSha: string }>(dir, 'worktree');
    if (worktree) {
      const sha = readStep<{ patch: { commitSha: string | null } }>(dir, 'tirion_fix')?.patch.commitSha ?? worktree.baseSha;
      try {
        await deps.reconcileWorktree(options.target, task.id, attempt, sha);
      } catch (error) {
        logger.log('reconcile_failed', `${task.id}: ${reasonOf(error)}`);
      }
    }
  }
  state.recoveries.push({ at: deps.now().toISOString(), taskId: task?.id ?? null, step, stepsSkipped });
  const where = task ? `${task.id} at ${step}` : 'the shift between tasks';
  logger.log('recovered', `RECOVERED resuming ${where}; ${stepsSkipped} finished steps skipped`);
}

async function openShift(options: ShiftOptions, deps: Deps): Promise<Shift> {
  const previousDir = currentRunDir(options.stateDir);
  const previous = previousDir ? readState(previousDir) : null;
  const resumed = previous?.status === 'running' && previous.target === options.target.name;
  const state = resumed ? previous : newShift(options, deps.now());
  const runDir = join(options.stateDir, state.shiftId);
  const shift: Shift = { options, deps, state, runDir, runs: readRuns(runDir), logger: createLogger(runDir), brokenSoaks: 0 };
  if (resumed) {
    await recoverTask(shift, state.tasks.find((task) => task.status === 'running'));
  } else {
    shift.logger.log('shift_start', `${state.mode} shift on ${state.target} until ${state.deadline}`);
  }
  save(shift);
  writeJsonAtomic(join(options.stateDir, 'current.json'), { shiftId: state.shiftId });
  return shift;
}

async function soakCycle(shift: Shift): Promise<void> {
  const { state, deps, options, logger } = shift;
  for (let i = 0; i < options.target.iterationsPerCycle && !halted(shift); i += 1) {
    const seed = state.nextSeed;
    state.nextSeed += 1;
    try {
      const run = await deps.soakOnce(options.target, options.target.path, seed, {});
      shift.runs.push(run);
      appendJsonl(join(shift.runDir, 'runs.jsonl'), run);
      state.soakRuns += 1;
      state.testExecutions += run.results.length;
      shift.brokenSoaks = run.crashed ? shift.brokenSoaks + 1 : 0;
      const failures = run.results.filter((result) => !result.passed).length;
      const crashed = run.crashed ? ', crashed' : '';
      logger.log('soak', `seed ${seed}: ${run.results.length} tests, ${failures} failures${crashed}`);
    } catch (error) {
      shift.brokenSoaks += 1;
      logger.log('soak_error', `seed ${seed}: ${reasonOf(error)}`);
    }
    save(shift);
  }
}

async function sonarFindings(shift: Shift): Promise<Finding[]> {
  const { options, deps, logger } = shift;
  if (options.target.sonar === null || options.sonarToken === null) return [];
  const file = join(shift.runDir, 'sonar.json');
  try {
    const saved = readJson(file, z.array(Finding));
    if (saved) return saved;
    const issues = await deps.fetchIssues(options.target, options.sonarToken);
    writeJsonAtomic(file, issues);
    return issues;
  } catch (error) {
    logger.log('sonar_error', reasonOf(error));
    return [];
  }
}

/** Adds unseen findings as tasks; returns how many were new. */
async function collect(shift: Shift): Promise<number> {
  const { state, deps, logger } = shift;
  let flaky: Finding[] = [];
  try {
    flaky = await deps.classify(shift.runs);
  } catch (error) {
    logger.log('classify_error', reasonOf(error));
  }
  let added = 0;
  for (const finding of [...flaky, ...(await sonarFindings(shift))]) {
    const known = state.tasks.find((task) => task.id === finding.id);
    if (!known) {
      state.tasks.push({ id: finding.id, finding, status: 'queued', attempts: [], prUrl: null });
      added += 1;
      logger.log('finding', `${finding.kind} ${finding.id}: ${finding.title}`);
    } else if (known.status === 'queued' || known.status === 'deferred') {
      known.finding = finding;
    }
  }
  save(shift);
  return added;
}

async function scout(shift: Shift): Promise<void> {
  const { state, deps, logger } = shift;
  const open = state.tasks.filter((task) => task.status === 'queued' || task.status === 'deferred');
  if (open.length === 0) return;
  const brief = [
    JSON.stringify({ ids: open.map((task) => task.id) }),
    ...open.map(({ id, finding }) => `${id} [${finding.kind}] ${finding.title}: failed ${finding.failures} of ${finding.runs}`),
  ].join('\n');
  try {
    const { order, why } = await scoutOrder(deps.model, brief);
    const rank = (task: TaskRecord): number => (order.includes(task.id) ? order.indexOf(task.id) : order.length);
    state.tasks.sort((a, b) => rank(a) - rank(b));
    logger.log('scout', why);
    save(shift);
  } catch (error) {
    logger.log('scout_unavailable', `keeping the failure-rate order: ${reasonOf(error)}`);
  }
}

async function attemptTask(shift: Shift, task: TaskRecord): Promise<void> {
  const { state, logger, options } = shift;
  while (task.attempts.length < options.target.maxAttempts && timeLeft(shift)) {
    const attempt = task.attempts.length + 1;
    logger.log('attempt', `${task.id} attempt ${attempt}`);
    const outcome = await runAttempt(contextFor(shift), task, attempt);
    if (outcome.status === 'deferred') {
      task.status = 'deferred';
      logger.log('deferred', `${task.id}: ${outcome.record.reason}`);
      return;
    }
    task.attempts.push(outcome.record);
    logger.log(outcome.status, `${task.id}: ${outcome.record.reason}`);
    if (outcome.status === 'shipped') {
      task.status = 'shipped';
      task.prUrl = outcome.prUrl;
    }
    writeJsonAtomic(join(shift.runDir, 'state.json'), state);
    if (task.status === 'shipped') return;
  }
}

async function workTask(shift: Shift, task: TaskRecord): Promise<void> {
  task.status = 'running';
  save(shift);
  try {
    await attemptTask(shift, task);
    if (task.status === 'running') {
      task.status = task.attempts.length >= shift.options.target.maxAttempts ? 'quarantined' : 'deferred';
    }
  } catch (error) {
    task.status = isModelUnavailable(error) ? 'deferred' : 'quarantined';
    shift.logger.log('task_error', `${task.id} ${task.status}: ${reasonOf(error)}`);
  }
  save(shift);
}

async function workQueue(shift: Shift): Promise<void> {
  const open = shift.state.tasks.filter((task) => ['running', 'queued', 'deferred'].includes(task.status));
  // An interrupted task goes first.
  open.sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running'));
  for (const task of open) {
    if (!timeLeft(shift)) return;
    await workTask(shift, task);
  }
}

async function finish(shift: Shift): Promise<void> {
  const { state, deps, logger } = shift;
  for (const task of state.tasks) {
    if (task.status === 'running') task.status = 'deferred';
  }
  state.status = 'finished';
  state.endedAt = deps.now().toISOString();
  save(shift);
  if (shift.brokenSoaks >= MAX_BROKEN_SOAKS) logger.log('soak_broken', `stopping early: ${MAX_BROKEN_SOAKS} soak runs in a row failed`);
  logger.log('shift_end', `${state.soakRuns} soak runs, ${state.tasks.filter((task) => task.status === 'shipped').length} shipped`);
  try {
    await deps.writeReport(state, shift.runDir);
  } catch (error) {
    logger.log('report_error', reasonOf(error));
  }
}

export async function runShift(options: ShiftOptions, deps: Deps): Promise<ShiftState> {
  const shift = await openShift(options, deps);
  const heartbeat = setInterval(() => {
    shift.logger.log('heartbeat', `cycle ${shift.state.cycle}, ${shift.state.soakRuns} soak runs`);
  }, HEARTBEAT_MS);
  heartbeat.unref();
  try {
    if (shift.state.tasks.some((task) => task.status === 'running')) await workQueue(shift);
    while (!halted(shift)) {
      shift.state.cycle += 1;
      shift.logger.log('heartbeat', `cycle ${shift.state.cycle} starting`);
      await soakCycle(shift);
      if ((await collect(shift)) > 0) await scout(shift);
      await workQueue(shift);
    }
    await finish(shift);
  } finally {
    clearInterval(heartbeat);
  }
  return shift.state;
}
