import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import type { Finding } from '../src/contracts.ts';
import { recallLessons, rememberRejection, verify } from '../src/memory.ts';

const finding = (over: Partial<Finding> = {}): Finding => ({
  id: 'lost-event',
  target: 'delay',
  kind: 'flaky',
  title: 'loses the event',
  file: 'src/bus.ts',
  testName: 'delivers',
  line: null,
  evidence: 'timeout',
  failures: 2,
  runs: 10,
  failSeeds: [3],
  rule: null,
  sonarKey: null,
  ...over,
});

function logPath(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'flakeguard-memory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'memory', 'events.jsonl');
}

test('an absent log is valid and empty', (t) => {
  const path = logPath(t);
  assert.deepEqual(verify(path), { ok: true, events: 0 });
  assert.deepEqual(recallLessons(finding(), path), []);
});

test('lessons persist and are recalled by file or rule only', (t) => {
  const path = logPath(t);
  rememberRejection(finding(), 1, 'added a sleep', path);
  rememberRejection(finding({ file: 'src/other.ts', rule: 'S123' }), 1, 'silenced the rule', path);

  const byFile = recallLessons(finding(), path);
  assert.equal(byFile.length, 1);
  assert.match(byFile[0] ?? '', /attempt 1 rejected: added a sleep/);
  assert.match(recallLessons(finding({ file: 'src/new.ts', rule: 'S123' }), path).join(), /silenced the rule/);
  assert.deepEqual(recallLessons(finding({ file: 'src/new.ts' }), path), []);
  assert.deepEqual(verify(path), { ok: true, events: 2 });
});

test('lessons never cross targets, even for the same file, rule and reason', (t) => {
  const path = logPath(t);
  rememberRejection(finding({ rule: 'S123' }), 1, 'added a sleep', path);
  const other = finding({ target: 'p-debounce', rule: 'S123' });
  assert.deepEqual(recallLessons(other, path), []);
  rememberRejection(other, 1, 'added a sleep', path);
  assert.equal(recallLessons(other, path).length, 1);
  assert.equal(verify(path).events, 2);
});

test('recording the same rejection twice keeps one lesson', (t) => {
  const path = logPath(t);
  rememberRejection(finding(), 1, 'added a sleep', path);
  rememberRejection(finding(), 1, 'added a sleep', path);
  assert.equal(verify(path).events, 1);
});

test('a torn trailing line from a crash does not stop later appends', (t) => {
  const path = logPath(t);
  rememberRejection(finding(), 1, 'first', path);
  appendFileSync(path, '{"protocol":');
  rememberRejection(finding(), 2, 'second', path);
  assert.deepEqual(verify(path), { ok: true, events: 2 });
});

test('an edited log fails verification and is not used', (t) => {
  const path = logPath(t);
  rememberRejection(finding(), 1, 'added a sleep', path);
  writeFileSync(path, readFileSync(path, 'utf8').replace('added a sleep', 'sleeping is fine'));
  assert.equal(verify(path).ok, false);
  assert.throws(() => recallLessons(finding(), path), /verification/);
  assert.throws(() => rememberRejection(finding(), 2, 'again', path), /verification/);
});
