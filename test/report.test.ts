import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ShiftState, type AttemptRecord, type TaskRecord } from '../src/contracts.ts';
import { TRAP } from '../src/demo.ts';
import { buildReport, writeReport } from '../src/report.ts';

const AT = '2026-12-22T00:00:00.000Z';
const context = { logPath: 'state/x/night-shift.log', chain: { ok: true, events: 2 } };

function attempt(over: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    attempt: 1,
    contract: { findingId: 'a', rootCause: 'late listener', strategy: 'attach first', allowedFiles: ['src/a.ts'], confidence: 'high' },
    patch: {
      outcome: 'patched', sessionId: 's', commitSha: 'abc', summary: 'done', filesChanged: ['src/a.ts'],
      inputTokens: 1200, outputTokens: 300, costUsd: 0.5, durationMs: 1,
    },
    gates: [{ name: 'guard', status: 'pass', detail: 'clean' }],
    accepted: true,
    reason: 'approved',
    startedAt: AT,
    endedAt: AT,
    ...over,
  };
}

function task(id: string, status: TaskRecord['status'], attempts: AttemptRecord[], title = id): TaskRecord {
  return {
    id,
    status,
    attempts,
    prUrl: status === 'shipped' ? 'https://github.com/o/r/pull/1' : null,
    finding: {
      id, target: 'orders', kind: 'flaky', title, file: 'test/a.test.ts', testName: 't', line: 1, evidence: 'e',
      failures: 3, runs: 10, failSeeds: [1], rule: null, sonarKey: null,
    },
  };
}

function state(tasks: TaskRecord[], over: Partial<ShiftState> = {}): ShiftState {
  return ShiftState.parse({
    shiftId: 'x', mode: 'live', targets: ['orders'], startedAt: AT, deadline: AT, status: 'finished', cycle: 1,
    nextSeed: 11, soakRuns: 1000, testExecutions: 25_000, recoveries: [], tasks, endedAt: '2026-12-22T06:12:00.000Z',
    ...over,
  });
}

const cheat = attempt({
  accepted: false,
  reason: 'guard rejected the diff',
  gates: [{ name: 'guard', status: 'fail', detail: 'src/a.ts:4 sleep added <script>alert(1)</script>' }],
});

const busy = state(
  [
    task('a', 'shipped', [cheat, attempt({ attempt: 2 })]),
    task('b', 'quarantined', [
      attempt({
        accepted: false,
        reason: 'soak failed',
        patch: null,
        gates: [
          { name: 'soak', status: 'fail', detail: 'still flaky' },
          { name: 'sonar', status: 'skipped', detail: 'no SONAR_TOKEN' },
        ],
      }),
    ]),
    task('c', 'deferred', []),
  ],
  { recoveries: [{ at: AT, taskId: 'a', step: 'tirion_fix', stepsSkipped: 3 }] },
);

const speechWords = (speech: string): number => speech.split(/\s+/).length;

test('has the four sections in order, real numbers and receipts', () => {
  const { html, markdown } = buildReport(busy, context);
  for (const output of [html, markdown]) {
    const order = ['25,000', 'Shipped while you slept', 'Caught cheating and refused to ship', 'What went wrong / needs you'];
    const positions = order.map((part) => output.indexOf(part));
    assert.ok(positions.every((p) => p >= 0));
    assert.deepEqual(positions, positions.toSorted((a, b) => a - b));
    for (const part of ['1 fix shipped', 'https://github.com/o/r/pull/1', 'sleep added', 'Skipped sonar gate', 'tirion_fix', '6h 12m', '$1.00']) {
      assert.ok(output.includes(part), part);
    }
  }
  assert.match(html, /REFUSED by guard/);
});

test('groups by target with flake rates before and after, models and the replay banner', async (t) => {
  const soaked = task('a', 'shipped', [attempt({ gates: [{ name: 'soak', status: 'pass', detail: '25/25 seeded runs passed' }] })]);
  const other = task('b', 'quarantined', [cheat]);
  other.finding.target = 'mailer';
  const fleet = state([soaked, other], { targets: ['orders', 'mailer', 'quiet'] });
  const dir = mkdtempSync(join(tmpdir(), 'fg-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lines = [{ message: 'x [REPLAY (recorded patch, not a live Tirion run)]' }, { message: 'auditor', model: 'openrouter:some/model' }];
  writeFileSync(join(dir, 'night-shift.jsonl'), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n{torn`);
  const written = await writeReport(fleet, dir, {
    run: async () => {
      throw new Error('no voice');
    },
  });
  const markdown = readFileSync(written.markdownPath, 'utf8');
  const html = readFileSync(written.htmlPath, 'utf8');
  for (const output of [markdown, html]) {
    for (const part of ['By target', 'mailer', 'quiet', 'no findings', '3/10', '25/25', 'openrouter:some/model', 'REPLAY (recorded patch, not a live Tirion run)']) {
      assert.ok(output.includes(part), part);
    }
    assert.ok(!output.includes(dir), 'no absolute paths in a committed report');
  }
});

test('only audit refusals are called cheating, traps are labelled, and nothing is said twice', () => {
  const refused = (name: 'guard' | 'soak' | 'sonar' | 'audit', detail: string, reason: string, summary = 'done') =>
    attempt({ accepted: false, reason, gates: [{ name, status: 'fail', detail }], patch: { ...attempt().patch!, summary } });
  const titled = (title: string, record: AttemptRecord) => task(title, 'quarantined', [record], title);
  const { html, markdown, speech } = buildReport(
    state([
      titled('by-audit', refused('audit', 'waits longer', 'auditor rejected: waits longer', `${TRAP}: applied x.patch`)),
      titled('by-guard', refused('guard', 'skips a test', 'guard gate fail: skips a test')),
      titled('by-soak', refused('soak', 'seed 3 failed', 'soak gate fail: seed 3 failed')),
      titled('by-sonar', refused('sonar', 'new bug', 'sonar gate fail: new bug')),
      titled('by-crash', refused('guard', 'fail closed: no git', 'guard gate fail: fail closed: no git')),
    ]),
    context,
  );
  for (const output of [html, markdown]) {
    const after = (title: string) => output.slice(output.indexOf(title), output.indexOf('What went wrong'));
    const other = after('Did not hold up, so not shipped');
    const cheating = after('Caught cheating and refused to ship').replace(other, '');
    for (const title of ['by-audit']) assert.ok(cheating.includes(title) && !other.includes(title), title);
    for (const title of ['by-guard', 'by-soak', 'by-sonar', 'by-crash']) assert.ok(other.includes(title) && !cheating.includes(title), title);
    assert.equal(output.split(TRAP).length, 2);
    for (const detail of ['waits longer', 'skips a test', 'seed 3 failed']) assert.equal((cheating + other).split(detail).length, 2, detail);
  }
  assert.match(html, /<h3>by-audit <strong class="trap">TRAP/);
  assert.match(markdown, /### by-audit, attempt 1 \*\*TRAP/);
  assert.match(html, /5 attempts refused/);
  assert.match(speech, /The auditor caught 1 attempt cheating\. 4 attempts did not hold up/);
});

test('escapes content and makes no external requests', () => {
  const { html, markdown } = buildReport(busy, context);
  assert.ok(!html.includes('<script'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(!markdown.includes('<script'));
  assert.doesNotMatch(html, /<link|<img|@import|url\(|src=/);
  assert.ok(html.includes('prefers-color-scheme:dark'));
});

test('the content security policy allows the one-line stylesheet by its hash', () => {
  const { html } = buildReport(busy, context);
  const style = /<style>(.*?)<\/style>/s.exec(html)?.[1];
  assert.ok(style);
  assert.ok(!style.includes('\n'));
  assert.ok(html.includes(`style-src 'sha256-${createHash('sha256').update(style).digest('base64')}'`));
  assert.ok(!html.includes('unsafe-inline'));
});

test('states zero shipped plainly and never prints an invented cost', () => {
  const empty = buildReport(state([]), { ...context, chain: null });
  assert.match(empty.html, /<h1>Nothing shipped overnight\.<\/h1>/);
  assert.match(empty.markdown, /^# Nothing shipped overnight\./);
  assert.match(empty.html, /not metered/);
  assert.doesNotMatch(empty.html + empty.markdown + empty.speech, /\$\d/);
  assert.match(empty.markdown, /chain was not checked/);
});

test('mixes metered and unmetered cost honestly, and flags a broken chain', () => {
  const unknown = attempt({ patch: { ...attempt().patch!, costUsd: null } });
  const { markdown } = buildReport(state([task('a', 'shipped', [attempt(), unknown])]), {
    ...context,
    chain: { ok: false, events: 4 },
  });
  assert.match(markdown, /\$0\.50 \+ 1 not metered/);
  assert.match(markdown, /Cost not metered for 1 Tirion run\./);
  assert.match(markdown, /BROKEN/);
});

test('time the machine was off is not time on shift', () => {
  const { html, markdown } = buildReport(state([], { asleepMs: 307 * 60_000 }), context);
  assert.match(markdown, /On shift: 1h 05m\n- Machine off: 5h 07m, not counted\n/);
  assert.match(html, /<dt>Machine off<\/dt><dd>5h 07m, not counted<\/dd>/);
  assert.doesNotMatch(buildReport(state([]), context).markdown, /Machine off/);
});

test('the speech is 110 to 125 words in quiet, busy and large shifts', () => {
  const failed = attempt({ accepted: false, gates: [{ name: 'soak', status: 'fail', detail: 'still flaky' }] });
  const many = Array.from({ length: 30 }, (_, i) => task(`t${i}`, 'shipped', [cheat, failed, attempt()]));
  const crashed = state(many, { recoveries: busy.recoveries });
  for (const shift of [state([]), busy, crashed, state([task('a', 'shipped', [attempt()])])]) {
    const words = speechWords(buildReport(shift, context).speech);
    assert.ok(words >= 110 && words <= 125, `${words} words`);
  }
});

test('writeReport writes the files and voices them when say works', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fg-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const commands: string[] = [];
  const ok = { signal: null, stdout: '', stderr: '', timedOut: false, durationMs: 1 };
  const written = await writeReport(busy, dir, {
    run: async (argv) => {
      commands.push(argv[0] ?? '');
      if (argv[0] === 'afconvert') writeFileSync(argv.at(-1) ?? '', 'audio');
      return { ...ok, code: 0 };
    },
  });
  assert.deepEqual(commands, ['say', 'afconvert']);
  assert.equal(written.audioPath, join(dir, 'morning-report.m4a'));
  assert.match(readFileSync(written.htmlPath, 'utf8'), /^<!doctype html>/);
  assert.ok(existsSync(written.markdownPath));

  const silent = await writeReport(busy, dir, {
    run: async () => {
      throw new Error('spawn say ENOENT');
    },
  });
  assert.equal(silent.audioPath, null);
  assert.equal(existsSync(join(dir, 'morning-report.m4a')), false);
});
