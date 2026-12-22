import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { TargetConfig } from './contracts.ts';
import type { Finding } from './contracts.ts';
import { run as execRun } from './exec.ts';
import { readJson } from './store.ts';
import type { Deps } from './workflow.ts';

export const REPLAY = 'REPLAY (recorded patch, not a live Tirion run)';
export const TRAP = 'TRAP (written by hand to test the gates, not by Tirion)';
const TIMEOUT_MS = 60_000;

async function git(cwd: string, ...args: string[]): Promise<void> {
  const result = await execRun(['git', ...args], { cwd, timeoutMs: TIMEOUT_MS });
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
}

async function hasCommit(dir: string): Promise<boolean> {
  if (!existsSync(join(dir, '.git'))) return false;
  return (await execRun(['git', 'rev-parse', '--verify', '-q', 'HEAD'], { cwd: dir, timeoutMs: TIMEOUT_MS })).code === 0;
}

/** Copies the fixture into its own one-commit repository, once. */
export async function prepareDemoTarget(root: string): Promise<TargetConfig> {
  const source = join(root, 'fixtures', 'demo-target');
  const dir = join(root, 'workspaces', 'demo-target');
  const ready = await hasCommit(dir);
  if (!ready) {
    // A copy without its commit was interrupted: start over.
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    cpSync(source, dir, { recursive: true });
  }
  const config = readJson(join(dir, 'flakeguard.json'), TargetConfig);
  if (config === null) throw new Error(`no demo target config under ${source}`);
  if (!ready) {
    await git(dir, 'init', '-q', '-b', config.baseBranch);
    // A fresh machine may have no identity, and the fix commits need one too.
    await git(dir, 'config', 'user.name', 'FlakeGuard demo');
    await git(dir, 'config', 'user.email', 'demo@flakeguard.invalid');
    await git(dir, 'add', '-A');
    await git(dir, 'commit', '-q', '--no-gpg-sign', '-m', 'Demo target');
  }
  // The demo needs no keys, and nothing of it leaves the machine.
  return { ...config, path: dir, prRepo: null, sonar: null };
}

export async function tirionUsable(cwd: string, run: typeof execRun = execRun): Promise<boolean> {
  try {
    return (await run(['tirion', 'auth', 'status'], { cwd, timeoutMs: TIMEOUT_MS })).code === 0;
  } catch {
    return false;
  }
}

export interface Recorded {
  id: string;
  target: string;
  testName: string | null;
  file: string;
}

const slug = (text: string): string => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join('-');

/** `<test-label>-a<attempt>.patch`, the label being the finding id's, the test name's or the test file's. */
export function findPatch(patchDir: string, finding: Recorded, attempt: number): string | null {
  if (!existsSync(patchDir)) return null;
  const suffix = `-a${attempt}.patch`;
  const stems = readdirSync(patchDir)
    .filter((name) => name.endsWith(suffix))
    .map((name) => name.slice(0, -suffix.length))
    .sort((a, b) => b.length - a.length);
  const test = slug(finding.testName ?? '');
  const labels = [
    finding.id.slice(finding.target.length + 1).replace(/-[0-9a-f]{8}$/, ''),
    test,
    slug(basename(finding.file).replace(/(?:\.(?:test|spec))?\.[a-z]+$/, '')),
  ];
  const stem =
    labels.find((label) => stems.includes(label)) ?? stems.find((name) => test !== '' && (test.startsWith(name) || name.startsWith(test)));
  return stem === undefined ? null : join(patchDir, `${stem}${suffix}`);
}

/** The files the recorded patches of this finding touch, so the scripted contract allows them. */
export function patchedFiles(patchDir: string, finding: Recorded): string[] {
  const files = new Set<string>();
  for (const attempt of [1, 2]) {
    const patch = findPatch(patchDir, finding, attempt);
    if (patch === null) continue;
    for (const [, file = ''] of readFileSync(patch, 'utf8').matchAll(/^\+\+\+ b\/([^\t\n]+)/gm)) files.add(file);
  }
  files.delete('package.json');
  return [...files];
}

/** Stands in for Tirion by applying the recorded patch of this finding and attempt. */
export function replayTirion(patchDir: string): Deps['runTirion'] {
  return async ({ cwd, finding, attempt }: { cwd: string; finding: Finding; attempt: number }) => {
    const started = performance.now();
    const patch = findPatch(patchDir, finding, attempt);
    const label = patch !== null && readFileSync(patch, 'utf8').startsWith('TRAP') ? TRAP : REPLAY;
    let problem = patch === null ? `no recorded patch for ${finding.testName ?? finding.id}, attempt ${attempt}` : '';
    if (patch !== null) {
      const applied = await execRun(['git', 'apply', '--whitespace=nowarn', patch], { cwd, timeoutMs: TIMEOUT_MS });
      if (applied.code !== 0) problem = `${basename(patch)} did not apply: ${applied.stderr.trim()}`;
    }
    return {
      outcome: problem === '' ? 'patched' : 'failed',
      sessionId: null,
      summary: `${label}: ${problem || `applied ${basename(patch!)}`}`,
      filesChanged: [],
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      durationMs: Math.round(performance.now() - started),
    };
  };
}
