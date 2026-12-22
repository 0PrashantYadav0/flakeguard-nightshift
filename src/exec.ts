import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';

const INHERITED = ['PATH', 'HOME', 'LANG', 'TERM', 'TMPDIR', 'SHELL', 'USER'];
const OUTPUT_CAP = 5 * 1024 * 1024;
const KILL_GRACE_MS = 5000;

export interface RunOptions {
  cwd: string;
  timeoutMs: number;
  env?: Record<string, string>;
  input?: string;
  /** Called with the child's pid, which is also its process group id. */
  onSpawn?: (pid: number) => void;
}

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

function childEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of INHERITED) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return { ...env, NODE_ENV: 'test', ...extra };
}

function capture(stream: Readable): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  stream.on('data', (chunk: Buffer) => {
    const kept = chunk.subarray(0, OUTPUT_CAP - size);
    size += kept.length;
    if (kept.length > 0) chunks.push(kept);
  });
  return () => Buffer.concat(chunks).toString('utf8');
}

export function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch (error) {
    // ESRCH: the whole group has already exited. macOS says EPERM while only zombies are left in it.
    const { code = '' } = error as NodeJS.ErrnoException;
    if (code !== 'ESRCH' && code !== 'EPERM') throw error;
  }
}

// Children run in their own groups, so stopping us does not stop them. Only a kill -9 gets past this.
const running = new Set<number>();
process.on('exit', () => {
  for (const pid of running) killGroup(pid, 'SIGKILL');
});

function execute(argv: string[], opts: RunOptions, env: Record<string, string>): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const [command = '', ...args] = argv;
    const child = spawn(command, args, { cwd: opts.cwd, env, detached: true });
    if (child.pid !== undefined) running.add(child.pid);
    const stdout = capture(child.stdout);
    const stderr = capture(child.stderr);
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid, 'SIGTERM');
      killTimer = setTimeout(() => {
        killGroup(child.pid, 'SIGKILL');
        // A process that left the group may still hold the pipes open.
        child.stdout.destroy();
        child.stderr.destroy();
      }, KILL_GRACE_MS);
    }, opts.timeoutMs);
    const clearTimers = (): void => {
      clearTimeout(timer);
      clearTimeout(killTimer);
    };

    child.on('error', (error) => {
      clearTimers();
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimers();
      if (child.pid !== undefined) running.delete(child.pid);
      // Reap group members that ignored SIGTERM and do not hold the pipes.
      if (timedOut) killGroup(child.pid, 'SIGKILL');
      resolve({
        code,
        signal,
        stdout: stdout(),
        stderr: stderr(),
        timedOut,
        durationMs: Math.round(performance.now() - started),
      });
    });
    // A child may exit without reading its input; that is its business, not a failure of ours.
    child.stdin.on('error', () => {});
    try {
      if (child.pid !== undefined) opts.onSpawn?.(child.pid);
    } catch (error) {
      // A child the caller could not take note of must not run on unnoticed.
      killGroup(child.pid, 'SIGKILL');
      clearTimers();
      reject(error);
    }
    child.stdin.end(opts.input);
  });
}

export async function run(argv: string[], opts: RunOptions): Promise<RunResult> {
  const env = childEnv(opts.env ?? {});
  if (env.GH_CONFIG_DIR !== undefined) return execute(argv, opts, env);
  // An empty gh config keeps children away from the user's GitHub login.
  const ghConfig = mkdtempSync(join(tmpdir(), 'flakeguard-gh-'));
  try {
    return await execute(argv, opts, { ...env, GH_CONFIG_DIR: ghConfig });
  } finally {
    rmSync(ghConfig, { recursive: true, force: true });
  }
}
