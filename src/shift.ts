import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { crewModel, isModelUnavailable, scoutOrder } from './agents.ts';
import { Finding, ShiftState, Tally } from './contracts.ts';
import type { TargetConfig, TaskRecord } from './contracts.ts';
import { appendJsonl, createLogger, readJson, writeJsonAtomic } from './store.ts';
import { attemptDir, readCheckpoint, readStep, runAttempt, testKey } from './workflow.ts';
import type { Ctx, Deps, Log } from './workflow.ts';

const HEARTBEAT_MS = 4 * 60_000;
const MAX_BROKEN_SOAKS = 10;
const WATCH_MS = 15_000;
// A longer silence than this means the machine was off or asleep, or the shift was not running.
const MAX_GAP_MS = 2 * 60_000;

export interface ShiftOptions {
  /** Every `path` is absolute. */
  targets: TargetConfig[];
  hours: number;
  demo: boolean;
  /** Finish once the queue has been worked instead of soaking to the deadline. */
  untilIdle?: boolean;
  stateDir: string;
  /** The readable logs and the report go to `<runsDir>/<shiftId>`. */
  runsDir: string;
  /** Appended to every log line, to label a replay. */
  banner?: string;
  sonarToken: string | null;
  tirion: Ctx['tirion'];
}

const Pointer = z.object({ shiftId: z.string().regex(/^[a-z0-9-]+$/) });

export function currentRunDir(stateDir: string): string | null {
  const pointer = readJson(join(stateDir, 'current.json'), Pointer);
  return pointer ? join(stateDir, pointer.shiftId) : null;
}

export const readState = (runDir: string): ShiftState | null => readJson(join(runDir, 'state.json'), ShiftState);

// `counted` is the last seed tallied per target, saved with the tallies so a crash cannot count a seed twice.
const Tallies = z.object({ counted: z.record(z.string(), z.int()), tallies: z.array(Tally) });

interface Shift {
  options: ShiftOptions;
  deps: Deps;
  state: ShiftState;
  runDir: string;
  logDir: string;
  soaked: z.output<typeof Tallies>;
  log: Log;
  brokenSoaks: number;
  /** Open pull request branches by target; a target is missing until its listing succeeds. */
  openPrs: Map<string, { branch: string; url: string }[]>;
  /** Findings already reported as having an open pull request. */
  alreadyOpen: Set<string>;
}

const save = (shift: Shift): void => writeJsonAtomic(join(shift.runDir, 'state.json'), shift.state);
const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Time the shift did not see pass is not time on shift: the deadline moves by as much. */
function noteSleep(shift: Shift): void {
  const { state, deps, log } = shift;
  if (state.status !== 'running') return;
  const now = deps.now();
  const gap = state.lastSeenAt === null ? 0 : now.getTime() - Date.parse(state.lastSeenAt);
  state.lastSeenAt = now.toISOString();
  if (gap > MAX_GAP_MS) {
    state.asleepMs += gap;
    state.deadline = new Date(Date.parse(state.deadline) + gap).toISOString();
    log('slept', `the machine was off for ${Math.round(gap / 60_000)} min; the deadline moves to ${state.deadline}`);
  }
  save(shift);
}

function timeLeft(shift: Shift): boolean {
  noteSleep(shift);
  return shift.deps.now() < new Date(shift.state.deadline);
}

const halted = (shift: Shift): boolean => !timeLeft(shift) || shift.brokenSoaks >= MAX_BROKEN_SOAKS;

function newShift(options: ShiftOptions, now: Date): ShiftState {
  return {
    shiftId: `shift-${now.toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`,
    mode: options.demo ? 'demo' : 'live',
    targets: options.targets.map((target) => target.name),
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
    asleepMs: 0,
    lastSeenAt: now.toISOString(),
  };
}

const shiftKeyOf = (state: ShiftState): string => state.shiftId.slice(-8);

function targetOf(shift: Shift, task: TaskRecord): TargetConfig {
  const target = shift.options.targets.find((item) => item.name === task.finding.target);
  if (!target) throw new Error(`no target named ${task.finding.target}`);
  return target;
}

function contextFor(shift: Shift, target: TargetConfig): Ctx {
  const { options, deps, runDir, soaked, state, log } = shift;
  const failed = soaked.tallies.filter((tally) => tally.target === target.name && tally.failures > 0);
  const baselineFailures = new Set(failed.map(testKey));
  const { sonarToken, tirion } = options;
  return { deps, target, runDir, sonarToken, tirion, baselineFailures, shiftKey: shiftKeyOf(state), log };
}

async function recoverTask(shift: Shift, task: TaskRecord | undefined): Promise<void> {
  const { deps, log, state } = shift;
  let step: string | null = null;
  let stepsSkipped = 0;
  let repaired = { removedLocks: 0, dirtyFiles: 0, killedOrphan: false };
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
        repaired = await deps.reconcileWorktree(targetOf(shift, task), task.id, attempt, shiftKeyOf(state), sha);
      } catch (error) {
        log('reconcile_failed', `${task.id}: ${reasonOf(error)}`);
      }
    }
  }
  state.recoveries.push({ at: deps.now().toISOString(), taskId: task?.id ?? null, step, stepsSkipped });
  const where = task ? `${task.id} at ${step}` : 'the shift at soak';
  const { removedLocks, dirtyFiles, killedOrphan } = repaired;
  const orphan = killedOrphan ? ', orphaned Tirion stopped' : '';
  log(
    'recovered',
    `RECOVERED resuming ${where}; ${stepsSkipped} finished steps skipped, ${removedLocks} stale locks removed, ${dirtyFiles} dirty files reset${orphan}`,
    { task: task?.id ?? null, step, stepsSkipped, ...repaired },
  );
}

const sorted = (names: string[]): string => names.toSorted((a, b) => a.localeCompare(b)).join();
const sameNames = (a: string[], b: string[]): boolean => a.length === b.length && sorted(a) === sorted(b);

async function openShift(options: ShiftOptions, deps: Deps): Promise<Shift> {
  const previousDir = currentRunDir(options.stateDir);
  const previous = previousDir ? readState(previousDir) : null;
  const names = options.targets.map((target) => target.name);
  const resumed = previous?.status === 'running' && sameNames(previous.targets, names);
  const state = resumed ? previous : newShift(options, deps.now());
  const runDir = join(options.stateDir, state.shiftId);
  const logDir = join(options.runsDir, state.shiftId);
  const logger = createLogger(logDir);
  const suffix = options.banner ? ` [${options.banner}]` : '';
  const log: Log = (event, message, data) => logger.log(event, `${message}${suffix}`, data);
  const soaked = readJson(join(runDir, 'tallies.json'), Tallies) ?? { counted: {}, tallies: [] };
  const shift: Shift = { options, deps, state, runDir, logDir, soaked, log, brokenSoaks: 0, openPrs: new Map(), alreadyOpen: new Set() };
  if (resumed) {
    noteSleep(shift);
    await recoverTask(shift, state.tasks.find((task) => task.status === 'running'));
  } else {
    shift.log('shift_start', `${state.mode} shift on ${state.targets.join(', ')} until ${state.deadline}`);
  }
  save(shift);
  writeJsonAtomic(join(options.stateDir, 'current.json'), { shiftId: state.shiftId });
  return shift;
}

async function soakTarget(shift: Shift, target: TargetConfig, seed: number): Promise<void> {
  const { state, deps, soaked, log } = shift;
  // Already tallied before a crash.
  if (seed <= (soaked.counted[target.name] ?? 0)) return;
  const where = `${target.name} seed ${seed}`;
  try {
    const started = performance.now();
    const run = await deps.soakOnce(target, target.path, seed, {});
    const durationMs = Math.round(performance.now() - started);
    deps.addRun(soaked.tallies, target.name, run);
    soaked.counted[target.name] = seed;
    writeJsonAtomic(join(shift.runDir, 'tallies.json'), soaked);
    const failed = run.results.filter((result) => !result.passed).map(testKey);
    const line = { target: target.name, seed, tests: run.results.length, failed, crashed: run.crashed, durationMs };
    appendJsonl(join(shift.runDir, 'runs.jsonl'), line);
    state.soakRuns += 1;
    state.testExecutions += run.results.length;
    shift.brokenSoaks = run.crashed ? shift.brokenSoaks + 1 : 0;
    const crashed = run.crashed ? ', crashed' : '';
    log('soak', `${where}: ${run.results.length} tests, ${failed.length} failures${crashed}`, line);
  } catch (error) {
    shift.brokenSoaks += 1;
    log('soak_error', `${where}: ${reasonOf(error)}`);
  }
}

/** Every target gets its iterations, all drawing on the same seed sequence. */
async function soakCycle(shift: Shift): Promise<void> {
  const { state, options } = shift;
  const rounds = Math.max(...options.targets.map((target) => target.iterationsPerCycle));
  for (let i = 0; i < rounds && !halted(shift); i += 1) {
    const seed = state.nextSeed;
    for (const target of options.targets) {
      if (i < target.iterationsPerCycle && !halted(shift)) await soakTarget(shift, target, seed);
    }
    state.nextSeed = seed + 1;
    save(shift);
  }
}

async function sonarFindings(shift: Shift): Promise<Finding[]> {
  const { options, deps, log } = shift;
  const found: Finding[] = [];
  if (options.sonarToken === null) return found;
  for (const target of options.targets) {
    if (target.sonar === null) continue;
    const file = join(shift.runDir, `sonar-${target.name}.json`);
    try {
      let issues = readJson(file, z.array(Finding));
      if (issues === null) {
        issues = await deps.fetchIssues(target, options.sonarToken);
        // A project not analysed yet has none to show; ask again next cycle.
        if (issues.length > 0) writeJsonAtomic(file, issues);
      }
      found.push(...issues);
    } catch (error) {
      log('sonar_error', `${target.name}: ${reasonOf(error)}`);
    }
  }
  return found;
}

async function listOpenPrs(shift: Shift): Promise<void> {
  const { options, deps, openPrs, log } = shift;
  for (const target of options.targets) {
    if (openPrs.has(target.name)) continue;
    try {
      openPrs.set(target.name, await deps.openPrBranches(target));
    } catch (error) {
      log('pr_list_error', `${target.name}: ${reasonOf(error)}`);
    }
  }
}

/** The pull request an earlier shift left open for this finding, if any. */
function openPrFor(shift: Shift, { id, target }: Finding): string | null {
  const branch = new RegExp(`^flakeguard/${id}-[0-9a-f]{8}-a\\d+$`);
  return shift.openPrs.get(target)?.find((pr) => branch.test(pr.branch))?.url ?? null;
}

/** Adds unseen findings as tasks; returns how many were new. */
async function collect(shift: Shift): Promise<number> {
  const { state, deps, log } = shift;
  let flaky: Finding[] = [];
  try {
    flaky = await deps.classify(shift.soaked.tallies);
  } catch (error) {
    log('classify_error', reasonOf(error));
  }
  await listOpenPrs(shift);
  let added = 0;
  for (const finding of [...flaky, ...(await sonarFindings(shift))]) {
    const known = state.tasks.find((task) => task.id === finding.id);
    const openUrl = known ? null : openPrFor(shift, finding);
    if (openUrl !== null) {
      if (!shift.alreadyOpen.has(finding.id)) log('already_open', `${finding.id}: ${openUrl}`);
      shift.alreadyOpen.add(finding.id);
    } else if (!known) {
      state.tasks.push({ id: finding.id, finding, status: 'queued', attempts: [], prUrl: null });
      added += 1;
      log('finding', `${finding.kind} ${finding.id}: ${finding.title}`, { target: finding.target, failures: finding.failures, runs: finding.runs });
    } else if (known.status === 'queued' || known.status === 'deferred') {
      known.finding = finding;
    }
  }
  save(shift);
  return added;
}

async function scout(shift: Shift): Promise<void> {
  const { state, deps, log } = shift;
  const open = state.tasks.filter((task) => task.status === 'queued' || task.status === 'deferred');
  if (open.length === 0) return;
  const brief = [
    JSON.stringify({ ids: open.map((task) => task.id) }),
    ...open.map(({ id, finding }) => `${id} [${finding.kind}] ${finding.target} ${finding.title}: failed ${finding.failures} of ${finding.runs}`),
  ].join('\n');
  const model = crewModel(deps.model, {
    onStart: () => log('scout', 'scout started', { agent: 'scout', phase: 'start' }),
    onAnswer: (_agent, answer) => log('scout', `scout answered by ${answer.model}`, { agent: 'scout', phase: 'end', ...answer }),
  });
  try {
    const { order, why } = await scoutOrder(model, brief);
    const rank = (task: TaskRecord): number => (order.includes(task.id) ? order.indexOf(task.id) : order.length);
    state.tasks.sort((a, b) => rank(a) - rank(b));
    log('scout', why);
    save(shift);
  } catch (error) {
    log('scout_unavailable', `keeping the failure-rate order: ${reasonOf(error)}`);
  }
}

/** Returns true when no model answered, so the rest of the queue would fare no better. */
async function attemptTask(shift: Shift, task: TaskRecord): Promise<boolean> {
  const { state, log } = shift;
  const target = targetOf(shift, task);
  while (task.attempts.length < target.maxAttempts && timeLeft(shift)) {
    const attempt = task.attempts.length + 1;
    log('attempt', `${task.id} attempt ${attempt}: ${task.finding.title}`);
    const outcome = await runAttempt(contextFor(shift, target), task, attempt);
    if (outcome.status === 'deferred') {
      task.status = 'deferred';
      log('deferred', `${task.id}: ${outcome.record.reason}`);
      return isModelUnavailable(outcome.record.reason);
    }
    task.attempts.push(outcome.record);
    log(outcome.status, `${task.id}: ${outcome.record.reason}`);
    if (outcome.status === 'shipped') {
      task.status = 'shipped';
      task.prUrl = outcome.prUrl;
    }
    writeJsonAtomic(join(shift.runDir, 'state.json'), state);
    if (task.status === 'shipped') break;
  }
  return false;
}

async function workTask(shift: Shift, task: TaskRecord): Promise<boolean> {
  task.status = 'running';
  save(shift);
  let unavailable = false;
  try {
    unavailable = await attemptTask(shift, task);
    if (task.status === 'running') {
      task.status = task.attempts.length >= targetOf(shift, task).maxAttempts ? 'quarantined' : 'deferred';
    }
  } catch (error) {
    unavailable = isModelUnavailable(error);
    task.status = unavailable ? 'deferred' : 'quarantined';
    shift.log('task_error', `${task.id} ${task.status}: ${reasonOf(error)}`);
  }
  save(shift);
  return unavailable;
}

// An interrupted task goes first, and a deferred one cannot block a fresh one.
const OPEN: TaskRecord['status'][] = ['running', 'queued', 'deferred'];

/** Returns true when the queue was paused because no model answered. */
async function workQueue(shift: Shift): Promise<boolean> {
  const open = shift.state.tasks.filter((task) => OPEN.includes(task.status));
  open.sort((a, b) => OPEN.indexOf(a.status) - OPEN.indexOf(b.status));
  for (const task of open) {
    if (!timeLeft(shift)) break;
    if (await workTask(shift, task)) {
      const waiting = shift.state.tasks.filter((item) => OPEN.includes(item.status)).length;
      shift.log('queue_paused', `no model answered, ${waiting} ${waiting === 1 ? 'task waits' : 'tasks wait'}`, { waiting });
      return true;
    }
  }
  return false;
}

async function finish(shift: Shift): Promise<void> {
  const { state, deps, log } = shift;
  noteSleep(shift);
  for (const task of state.tasks) {
    if (task.status === 'running') task.status = 'deferred';
  }
  state.status = 'finished';
  state.endedAt = deps.now().toISOString();
  save(shift);
  if (shift.brokenSoaks >= MAX_BROKEN_SOAKS) log('soak_broken', `stopping early: ${MAX_BROKEN_SOAKS} soak runs in a row failed`);
  log('shift_end', `${state.soakRuns} soak runs, ${state.tasks.filter((task) => task.status === 'shipped').length} shipped`);
  try {
    await deps.writeReport(state, shift.logDir);
  } catch (error) {
    log('report_error', reasonOf(error));
  }
}

// An empty queue has not been worked yet: the flakes may simply not have shown.
const queueWorked = (state: ShiftState): boolean =>
  state.tasks.length > 0 && !state.tasks.some((task) => task.status === 'queued' || task.status === 'running');

// Attempts made plus tasks settled: unchanged over a cycle means the queue got nowhere.
const progress = (state: ShiftState): number =>
  state.tasks.reduce((sum, task) => sum + task.attempts.length + Number(task.status === 'shipped' || task.status === 'quarantined'), 0);

export async function runShift(options: ShiftOptions, deps: Deps): Promise<ShiftState> {
  const shift = await openShift(options, deps);
  const heartbeat = setInterval(() => {
    shift.log('heartbeat', `cycle ${shift.state.cycle}, ${shift.state.soakRuns} soak runs`);
  }, HEARTBEAT_MS);
  heartbeat.unref();
  const watch = setInterval(() => noteSleep(shift), WATCH_MS);
  watch.unref();
  try {
    if (shift.state.tasks.some((task) => task.status === 'running')) await workQueue(shift);
    while (!halted(shift)) {
      shift.state.cycle += 1;
      shift.log('heartbeat', `cycle ${shift.state.cycle} starting`);
      await soakCycle(shift);
      if ((await collect(shift)) > 0) await scout(shift);
      const before = progress(shift.state);
      const paused = await workQueue(shift);
      const stuck = paused && progress(shift.state) === before;
      if (options.untilIdle && (stuck || queueWorked(shift.state))) break;
    }
    await finish(shift);
  } finally {
    clearInterval(heartbeat);
    clearInterval(watch);
  }
  return shift.state;
}
