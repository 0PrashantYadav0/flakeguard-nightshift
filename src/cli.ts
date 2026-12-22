import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { demoModel, liveModel } from './agents.ts';
import { TargetConfig } from './contracts.ts';
import { commitAll, createWorktree, diffFor, git, openDraftPr, reconcileWorktree } from './git.ts';
import { checkDiff } from './guard.ts';
import { recallLessons, rememberRejection } from './memory.ts';
import { writeReport } from './report.ts';
import { currentRunDir, readState, runShift } from './shift.ts';
import { classify, soakOnce } from './soak.ts';
import { fetchIssues, runGate } from './sonar.ts';
import { readJson } from './store.ts';
import { buildFixPrompt, runTirion } from './tirion.ts';
import type { Deps } from './workflow.ts';

const ROOT = resolve(import.meta.dirname, '..');
const STATE_DIR = join(ROOT, 'state');
const DEMO_CONFIG = join(ROOT, 'fixtures', 'demo-target', 'flakeguard.json');
const USAGE = 'usage: cli.ts shift --target <config.json> [--hours 6.2] | demo [--hours 0.1] | report [--run <dir>] | status';

function loadTarget(file: string): TargetConfig {
  const config = readJson(file, TargetConfig);
  if (config === null) throw new Error(`no target config at ${file}`);
  return { ...config, path: resolve(dirname(file), config.path) };
}

function wire(demo: boolean): Deps {
  return {
    model: demo ? demoModel() : liveModel(),
    now: () => new Date(),
    soakOnce,
    classify,
    fetchIssues,
    runSonarGate: runGate,
    git,
    createWorktree,
    reconcileWorktree,
    commitAll,
    diffFor,
    openDraftPr,
    checkDiff,
    buildFixPrompt,
    runTirion,
    rememberRejection,
    recallLessons,
    writeReport,
  };
}

async function shift(configFile: string, hours: number, demo: boolean): Promise<void> {
  if (!Number.isFinite(hours) || hours <= 0) throw new Error('--hours must be a positive number');
  // State is written as it changes, so stopping needs no cleanup.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      process.stdout.write(`${signal}: stopping; run the same command to resume\n`);
      process.exit(0);
    });
  }
  const state = await runShift(
    {
      target: loadTarget(configFile),
      hours,
      demo,
      stateDir: STATE_DIR,
      sonarToken: process.env.SONAR_TOKEN || null,
      tirion: {
        model: process.env.FLAKEGUARD_TIRION_MODEL || 'z-ai/glm-5.3:free',
        profile: process.env.FLAKEGUARD_TIRION_PROFILE || 'openrouter',
        timeoutS: 900,
      },
    },
    wire(demo),
  );
  process.stdout.write(`report written under ${join(STATE_DIR, state.shiftId)}\n`);
}

function savedShift(runDir: string | null) {
  const state = runDir ? readState(runDir) : null;
  if (!runDir || !state) throw new Error('no shift recorded yet');
  return { runDir, state };
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  const { values } = parseArgs({ args: rest, options: { target: { type: 'string' }, hours: { type: 'string' }, run: { type: 'string' } } });
  if (command === 'shift' && values.target) {
    await shift(resolve(values.target), Number(values.hours ?? '6.2'), false);
  } else if (command === 'demo') {
    await shift(DEMO_CONFIG, Number(values.hours ?? '0.1'), true);
  } else if (command === 'report') {
    const { runDir, state } = savedShift(values.run ? resolve(values.run) : currentRunDir(STATE_DIR));
    await writeReport(state, runDir);
    process.stdout.write(`report written under ${runDir}\n`);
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
