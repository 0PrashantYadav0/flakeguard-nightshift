import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { demoModel, liveModel } from './agents.ts';
import { Fleet, TargetConfig } from './contracts.ts';
import { REPLAY, patchedFiles, prepareDemoTarget, replayTirion, tirionUsable } from './demo.ts';
import type { Recorded } from './demo.ts';
import { commitAll, createWorktree, diffFor, git, openDraftPr, openPrBranches, reconcileWorktree } from './git.ts';
import { checkDiff } from './guard.ts';
import { recallLessons, rememberRejection, verify } from './memory.ts';
import { writeReport } from './report.ts';
import { currentRunDir, readState, runShift } from './shift.ts';
import type { ShiftOptions } from './shift.ts';
import { addRun, classify, soakOnce } from './soak.ts';
import { fetchIssues, runGate, scanBase } from './sonar.ts';
import { pathInside, readJson } from './store.ts';
import { buildFixPrompt, runTirion } from './tirion.ts';
import type { Deps } from './workflow.ts';

const ROOT = resolve(import.meta.dirname, '..');
const STATE_DIR = join(ROOT, 'state');
const DEMO_PATCHES = join(ROOT, 'fixtures', 'demo-patches');
const USAGE =
  'usage: cli.ts shift --target <config.json> [--hours 6.2] [--until-idle] | demo [--hours 0.5] [--replay] | report [--run <dir>] | status';

function loadFleet(file: string): TargetConfig[] {
  const config = readJson(file, z.union([Fleet, TargetConfig]));
  if (config === null) throw new Error(`no target config at ${file}`);
  const targets = (Array.isArray(config) ? config : [config]).map((target) => ({ ...target, path: resolve(dirname(file), target.path) }));
  if (new Set(targets.map((target) => target.name)).size < targets.length) throw new Error('target names must be unique');
  return targets;
}

/** The demo keeps its state, lessons and logs apart from a real shift's. */
const places = (demo: boolean) => {
  const stateDir = demo ? join(STATE_DIR, 'demo') : STATE_DIR;
  return { stateDir, runsDir: join(ROOT, 'runs', ...(demo ? ['demo'] : [])), lessons: join(stateDir, 'memory', 'events.jsonl') };
};

function wire(demo: boolean): Deps {
  const { lessons } = places(demo);
  return {
    model: demo ? demoModel({ filesFor: (header) => patchedFiles(DEMO_PATCHES, { ...header, id: header.findingId } as Recorded) }) : liveModel(),
    now: () => new Date(),
    soakOnce,
    addRun,
    classify,
    scanBase,
    fetchIssues,
    runSonarGate: runGate,
    git,
    createWorktree,
    reconcileWorktree,
    commitAll,
    diffFor,
    openDraftPr,
    // The demo, replayed or not, makes no network call.
    openPrBranches: demo ? () => [] : openPrBranches,
    checkDiff,
    buildFixPrompt,
    runTirion,
    rememberRejection: (finding, attempt, reason) => rememberRejection(finding, attempt, reason, lessons),
    recallLessons: (finding) => recallLessons(finding, lessons),
    writeReport: (state, runDir) => writeReport(state, runDir, { chain: verify(lessons) }),
  };
}

interface ShiftRequest {
  targets: TargetConfig[];
  hours: number;
  demo: boolean;
  untilIdle: boolean;
  replay?: boolean;
}

async function shift({ targets, hours, demo, untilIdle, replay = false }: ShiftRequest): Promise<void> {
  if (!Number.isFinite(hours) || hours <= 0) throw new Error('--hours must be a positive number');
  // State is written as it changes, so stopping needs no cleanup.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      process.stdout.write(`${signal}: stopping; run the same command to resume\n`);
      process.exit(0);
    });
  }
  const { stateDir, runsDir } = places(demo);
  if (demo) {
    // Demo logs are not for committing.
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(join(runsDir, '.gitignore'), '*\n');
  }
  const options: ShiftOptions = {
    targets,
    hours,
    demo,
    untilIdle,
    stateDir,
    runsDir,
    sonarToken: demo ? null : process.env.SONAR_TOKEN || null,
    tirion: {
      model: process.env.FLAKEGUARD_TIRION_MODEL || 'z-ai/glm-5.3:free',
      profile: process.env.FLAKEGUARD_TIRION_PROFILE || 'openrouter',
      timeoutS: 900,
    },
  };
  const deps = wire(demo);
  if (replay) {
    options.banner = REPLAY;
    deps.runTirion = replayTirion(DEMO_PATCHES);
  }
  const state = await runShift(options, deps);
  process.stdout.write(`report written under ${join(runsDir, state.shiftId)}\n`);
}

function savedShift(runDir: string | null) {
  const state = runDir ? readState(runDir) : null;
  if (!runDir || !state) throw new Error('no shift recorded yet');
  return { runDir, state };
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      target: { type: 'string' },
      hours: { type: 'string' },
      run: { type: 'string' },
      replay: { type: 'boolean' },
      'until-idle': { type: 'boolean' },
    },
  });
  if (command === 'shift' && values.target) {
    const targets = loadFleet(pathInside(ROOT, values.target));
    await shift({ targets, hours: Number(values.hours ?? '6.2'), demo: false, untilIdle: values['until-idle'] ?? false });
  } else if (command === 'demo') {
    const targets = [await prepareDemoTarget(ROOT)];
    const replay = values.replay || !(await tirionUsable(ROOT));
    await shift({ targets, hours: Number(values.hours ?? '0.5'), demo: true, untilIdle: true, replay });
  } else if (command === 'report') {
    // `--run` names a shift's state directory.
    const { runDir, state } = savedShift(values.run ? pathInside(STATE_DIR, values.run) : currentRunDir(STATE_DIR));
    const { runsDir, lessons } = places(state.mode === 'demo');
    const logDir = join(runsDir, basename(runDir));
    await writeReport(state, logDir, { chain: verify(lessons) });
    process.stdout.write(`report written under ${logDir}\n`);
  } else if (command === 'status') {
    const { state } = savedShift(currentRunDir(STATE_DIR));
    process.stdout.write(`${state.shiftId} ${state.status}, deadline ${state.deadline}, cycle ${state.cycle}, ${state.soakRuns} soak runs\n`);
    for (const task of state.tasks) process.stdout.write(`  ${task.status}  ${task.id}  attempts ${task.attempts.length}\n`);
  } else {
    throw new Error(USAGE);
  }
}

const envFile = join(ROOT, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);
try {
  await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${(error as Error).message}\n`);
  process.exitCode = 1;
}
