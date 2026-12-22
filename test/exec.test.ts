import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { run } from '../src/exec.ts';

const cwd = import.meta.dirname;
const node = (script: string, opts: { env?: Record<string, string>; input?: string; timeoutMs?: number } = {}) =>
  run([process.execPath, '-e', script], { cwd, timeoutMs: 5000, ...opts });

const PRINT_ENV = `
const { readdirSync } = require('node:fs');
const dir = process.env.GH_CONFIG_DIR;
const entries = dir.startsWith('/custom') ? null : readdirSync(dir);
console.log(JSON.stringify({ env: process.env, entries }));
`;

test('passes argv without a shell and reports exit code, streams and stdin', async () => {
  const result = await node('process.stdin.pipe(process.stdout); process.stderr.write("err"); process.exitCode = 3', {
    input: '$(echo no)',
  });
  assert.deepEqual(
    [result.code, result.signal, result.stdout, result.stderr, result.timedOut],
    [3, null, '$(echo no)', 'err', false],
  );
});

test('child env is an allowlist with an empty, temporary GH_CONFIG_DIR', async (t) => {
  process.env.GH_TOKEN = 'do-not-leak';
  process.env.FG_UNLISTED = 'do-not-leak';
  t.after(() => {
    delete process.env.GH_TOKEN;
    delete process.env.FG_UNLISTED;
  });
  const { env, entries } = JSON.parse((await node(PRINT_ENV, { env: { EXTRA: '1' } })).stdout);
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.FG_UNLISTED, undefined);
  assert.equal(env.NODE_ENV, 'test');
  assert.equal(env.EXTRA, '1');
  assert.equal(env.PATH, process.env.PATH);
  assert.deepEqual(entries, []);
  assert.equal(existsSync(env.GH_CONFIG_DIR), false);
});

test('opts.env overrides GH_CONFIG_DIR', async () => {
  const result = await node(PRINT_ENV, { env: { GH_CONFIG_DIR: '/custom/gh' } });
  assert.equal(JSON.parse(result.stdout).env.GH_CONFIG_DIR, '/custom/gh');
});

test('caps each output stream at 5 MB', async () => {
  const result = await node('process.stdout.write("a".repeat(6 * 1024 * 1024)); process.stderr.write("b")');
  assert.equal(result.stdout.length, 5 * 1024 * 1024);
  assert.equal(result.stderr, 'b');
});

test('a timeout terminates the whole process group', async () => {
  const script = `
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
console.log(child.pid);
setInterval(() => {}, 1000);
`;
  const result = await node(script, { timeoutMs: 500 });
  assert.equal(result.timedOut, true);
  assert.equal(result.signal, 'SIGTERM');
  // close only fires once the grandchild has released the inherited pipes, so it is gone or a zombie
  assert.ok(result.durationMs < 4000);
  assert.ok(Number(result.stdout) > 0);
});

test('escalates to SIGKILL when SIGTERM is ignored', async () => {
  const result = await node('process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)', { timeoutMs: 500 });
  assert.equal(result.timedOut, true);
  assert.equal(result.signal, 'SIGKILL');
  assert.ok(result.durationMs >= 5000);
});

test('onSpawn receives the pid, and a throwing onSpawn kills the child', async () => {
  let seen: number | undefined;
  const result = await run([process.execPath, '-e', 'console.log(process.pid)'], {
    cwd,
    timeoutMs: 5000,
    onSpawn: (pid) => {
      seen = pid;
    },
  });
  assert.equal(seen, Number(result.stdout));

  const forever = run([process.execPath, '-e', 'setInterval(() => {}, 1000)'], {
    cwd,
    timeoutMs: 5000,
    onSpawn: () => {
      throw new Error('cannot record');
    },
  });
  await assert.rejects(forever, /cannot record/);
});

test('rejects when the program cannot be spawned', async () => {
  await assert.rejects(run(['flakeguard-no-such-program'], { cwd, timeoutMs: 1000 }), { code: 'ENOENT' });
});

test('exiting stops a child that is still running', async () => {
  const script = `import { run } from ${JSON.stringify(new URL('../src/exec.ts', import.meta.url).href)};
    run(['sleep', '30'], { cwd: '/', timeoutMs: 60_000, onSpawn: (pid) => { console.log(pid); setTimeout(() => process.exit(0), 50); } });`;
  const parent = await run([process.execPath, '--input-type=module', '-e', script], { cwd: process.cwd(), timeoutMs: 10_000 });
  const pid = Number(parent.stdout.trim());
  assert.ok(pid > 1);
  await delay(100);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});
