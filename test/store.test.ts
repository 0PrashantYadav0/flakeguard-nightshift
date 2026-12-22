import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { z } from 'zod';
import { appendJsonl, createLogger, pathInside, readJson, redact, sha256, writeJsonAtomic } from '../src/store.ts';

const dir = mkdtempSync(join(tmpdir(), 'flakeguard-store-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const Schema = z.object({ n: z.number() });

test('writeJsonAtomic creates parents, replaces, and leaves no temp file', () => {
  const path = join(dir, 'atomic', 'nested', 'state.json');
  writeJsonAtomic(path, { n: 1 });
  writeJsonAtomic(path, { n: 2 });
  assert.deepEqual(readJson(path, Schema), { n: 2 });
  assert.deepEqual(readdirSync(join(dir, 'atomic', 'nested')), ['state.json']);
});

test('readJson returns null when missing and throws when invalid', () => {
  assert.equal(readJson(join(dir, 'absent.json'), Schema), null);
  const path = join(dir, 'bad.json');
  writeFileSync(path, '{"n":"one"}');
  assert.throws(() => readJson(path, Schema));
  writeFileSync(path, '{"n":');
  assert.throws(() => readJson(path, Schema), SyntaxError);
  assert.throws(() => readJson(dir, Schema), { code: 'EISDIR' });
});

test('pathInside resolves a path under the base and refuses any other', () => {
  assert.equal(pathInside(dir, join(dir, 'a', '..', 'b.json')), join(dir, 'b.json'));
  for (const path of [dir, join(dir, '..', 'b.json'), `${dir}-sibling/b.json`, '/etc/passwd']) {
    assert.throws(() => pathInside(dir, path), / is outside /, path);
  }
});

test('appendJsonl appends one line per value', () => {
  const path = join(dir, 'log', 'a.jsonl');
  appendJsonl(path, { a: 1 });
  appendJsonl(path, { a: 'x\ny' });
  assert.equal(readFileSync(path, 'utf8'), '{"a":1}\n{"a":"x\\ny"}\n');
});

test('sha256 is the hex digest', () => {
  assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('redact masks known token shapes and leaves ordinary words alone', () => {
  const secrets = ['sk-or-v1-abc123', 'sk_live123', 'ghp_abc123', 'gho_abc123', 'github_pat_11AA_bb'];
  for (const secret of secrets) assert.equal(redact(`key=${secret};`), 'key=[redacted];');
  assert.equal(redact('Authorization: Bearer abc.def-123'), 'Authorization: Bearer [redacted]');
  assert.equal(redact('task_id risk_score'), 'task_id risk_score');
});

test('redact masks literal values of secret-named env vars of 8+ characters', (t) => {
  process.env.FG_TEST_SECRET = 'hunter2-hunter2';
  process.env.FG_TEST_KEY = 'short';
  t.after(() => {
    delete process.env.FG_TEST_SECRET;
    delete process.env.FG_TEST_KEY;
  });
  assert.equal(redact('a hunter2-hunter2 b short'), 'a [redacted] b short');
});

test('createLogger writes redacted JSON and human lines and echoes them', (t) => {
  process.env.FG_TEST_TOKEN = 'quo"ted-secret';
  t.after(() => delete process.env.FG_TEST_TOKEN);
  const echo = t.mock.method(process.stdout, 'write', () => true);
  const runDir = join(dir, 'run');
  createLogger(runDir).log('soak', 'seed 1\nused ghp_abc123', { seed: 1, nested: { note: 'quo"ted-secret' } });
  echo.mock.restore();

  const entry = JSON.parse(readFileSync(join(runDir, 'night-shift.jsonl'), 'utf8'));
  assert.deepEqual(
    { ...entry, ts: null },
    { ts: null, event: 'soak', message: 'seed 1\nused [redacted]', seed: 1, nested: { note: '[redacted]' } },
  );
  assert.equal(new Date(entry.ts).toISOString(), entry.ts);
  const line = readFileSync(join(runDir, 'night-shift.log'), 'utf8');
  assert.match(line, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2} {2}soak {2}seed 1 used \[redacted\]\n$/);
  assert.equal(echo.mock.calls[0]?.arguments[0], line);
});
