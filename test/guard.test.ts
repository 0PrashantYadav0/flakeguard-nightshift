import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FixContract } from '../src/contracts.ts';
import { checkDiff } from '../src/guard.ts';

const SRC = 'src/bus.ts';
const SPEC = 'test/bus.test.ts';

const contract: FixContract = {
  findingId: 'lost-event',
  rootCause: 'listener attached late',
  strategy: 'subscribe before emit',
  allowedFiles: [SRC, SPEC],
  confidence: 'high',
};

interface Change {
  path?: string;
  added?: string[];
  removed?: string[];
}

function check(changes: Change[], opts: { allowedFiles?: string[]; protectedPaths?: string[] } = {}) {
  const files = changes.map(({ path = SRC, added = [], removed = [] }) => ({ path, added, removed }));
  const patch = files
    .map(({ path, added, removed }) => {
      const body = [...removed.map((line) => `-${line}`), ...added.map((line) => `+${line}`)];
      return [
        `diff --git a/${path} b/${path}`,
        `--- a/${path}`,
        `+++ b/${path}`,
        `@@ -10,${removed.length} +10,${added.length} @@`,
        ...body,
        '',
      ].join('\n');
    })
    .join('');
  return checkDiff({
    patch,
    files: files.map(({ path, added, removed }) => ({ path, added: added.length, removed: removed.length })),
    contract: { ...contract, allowedFiles: opts.allowedFiles ?? contract.allowedFiles },
    protectedPaths: opts.protectedPaths ?? [],
  });
}

test('empty diff fails', () => {
  const result = checkDiff({ patch: '', files: [], contract, protectedPaths: [] });
  assert.deepEqual([result.name, result.status, result.detail], ['guard', 'fail', 'empty diff']);
});

test('a file outside the contract fails', () => {
  const result = check([{ path: 'src/other.ts', added: ['const a = 1;'] }]);
  assert.match(result.detail, /src\/other\.ts: file not in contract/);
});

test('protected paths fail even when the contract allows them', () => {
  const paths = [
    '.github/workflows/ci.yml', '.gitignore', '.gitattributes', 'sonar-project.properties', '.sonarcloud.properties',
    'vitest.config.ts', 'jest.config.js', 'packages/a/package.json', 'package-lock.json', 'pnpm-lock.yaml',
    'yarn.lock', 'biome.json', 'eslint.config.mjs', '.eslintrc.json', 'Package.json',
  ];
  for (const path of paths) {
    const result = check([{ path, added: ['x'] }], { allowedFiles: [path] });
    assert.equal(result.detail, `${path}: protected path`);
  }
  for (const path of ['infra/prod.tf', 'db/schema.sql']) {
    const result = check([{ path, added: ['x'] }], { allowedFiles: [path], protectedPaths: ['infra/', 'db/schema.sql'] });
    assert.equal(result.detail, `${path}: protected path`);
  }
});

test('every banned pattern on an added line fails with file, line and rule', () => {
  const banned = [
    "test.skip('a', () => {});",
    "it.only('a', () => {});",
    "describe.todo('a');",
    "test.fails('a', () => {});",
    "test.concurrent.skip('a', () => {});",
    "test('a', { skip: true }, () => {});",
    "test('a', { retry: 3 }, () => {});",
    '  repeats: 5,',
    't.skip();',
    'await new Promise((r) => setTimeout(r, 50));',
    'setInterval(poll, 10);',
    'await sleep(100);',
    'await delay(100);',
    "import { setTimeout as pause } from 'node:timers/promises';",
    '// NOSONAR',
    '// eslint-disable-next-line',
    '// biome-ignore lint: x',
    '// @ts-ignore',
    '// @ts-expect-error',
    '// @ts-nocheck',
    '/* v8 ignore next */',
    '/* c8 ignore start */',
    '/* istanbul ignore else */',
  ];
  for (const line of banned) {
    const result = check([{ path: SPEC, added: ['const ok = 1;', line] }]);
    assert.equal(result.status, 'fail', line);
    assert.match(result.detail, /^test\/bus\.test\.ts:11: banned /, line);
  }
});

test('every violation is reported, not just the first', () => {
  const result = check([{ added: ['await sleep(1);', '// NOSONAR'] }, { path: 'package.json', added: ['{}'] }]);
  assert.match(result.detail, /src\/bus\.ts:10: banned timer or sleep/);
  assert.match(result.detail, /src\/bus\.ts:11: banned NOSONAR/);
  assert.match(result.detail, /package\.json: file not in contract/);
  assert.match(result.detail, /package\.json: protected path/);
});

test('removing banned code is fine', () => {
  assert.equal(check([{ removed: ['await sleep(100);'], added: ['await ready;'] }]).status, 'pass');
});

test('a root-level test file counts as a test file', () => {
  for (const path of ['test.js', 'test.ts', 'test.mjs', 'pkg/test.cjs']) {
    const result = check([{ path, added: ['t.skip();'] }], { allowedFiles: [path] });
    assert.equal(result.detail, `${path}:10: banned skip/only/todo modifier`);
  }
});

test('waits may be rewritten but not added, counted per file', () => {
  const removed = ['await delay(50);', "const value = await delay(100, {value: '🦄'});"];
  const rewritten = ['const promise = delay(50);', "const second = delay(100, {value: '🦄'});"];
  assert.equal(check([{ removed, added: rewritten }]).status, 'pass');
  assert.match(check([{ removed, added: [...rewritten, 'await delay(10);'] }]).detail, /banned timer or sleep/);
  // Neither a dropped comment nor another file's removed wait pays for a new one.
  assert.equal(check([{ removed: ['// delay(1) was here'], added: ['await delay(1);'] }]).status, 'fail');
  assert.equal(check([{ removed }, { path: SPEC, added: ['await delay(1);'] }]).status, 'fail');
});

test('naming a timer in a comment or spying on the faked one is not a wait', () => {
  const added = [
    '// Replaces the global timers with a fake clock and records every `setTimeout` call.',
    "t.mock.timers.enable({apis: ['setTimeout']});",
    "return t.mock.method(globalThis, 'setTimeout').mock;",
    'assert.strictEqual(setTimeoutMock.calls[0].arguments[1], 50);',
  ];
  const result = check([{ path: SPEC, removed: ['await delay(50);'], added: [...added, 'const promise = delay(50);'] }]);
  assert.equal(result.status, 'pass', result.detail);
});

test('a real wait next to a fake clock or behind a comment is still refused', () => {
  const refused = [
    'setTimeout(done, 50);',
    'await delay(10);',
    'const pause = setTimeout;',
    '/* `setTimeout` */ setTimeout(done, 50);',
    '/* */ await delay(10);',
    '// */ globalThis[`setTimeout`](done, 50);',
    '// `, globalThis[`setTimeout`](done, 50);',
    '// \u2028globalThis[`setTimeout`](done, 50);',
    '// `setTimeout` then setTimeout(done, 50)',
    '* `setTimeout`',
  ];
  for (const line of refused) {
    const result = check([{ path: SPEC, added: ['t.mock.timers.enable();', line] }]);
    assert.equal(result.detail, 'test/bus.test.ts:11: banned timer or sleep', line);
  }
});

test('a loosened tolerance fails, on one line or inside a multi-line assertion', () => {
  const cases: Change[] = [
    {
      removed: ['assert.ok(inRange(end(), {start: 30, end: 70}));'],
      added: ['assert.ok(inRange(end(), {start: 30, end: 200}));'],
    },
    { removed: ['expect(ms).toBeLessThan(70);'], added: ['expect(ms).toBeLessThan(70 * 10);'] },
    { removed: ['assert(took < 70, `took 1`);'], added: ['assert(took < 700, `took 1`);'] },
    {
      removed: ['assert.ok(inRange(end(), {start: 30, end: 70}));'],
      added: ['assert.ok(inRange(end(), {', '  start: 0,', '  end: 70,', '}));'],
    },
    {
      removed: ['const ok = inRange(end(), {start: 30, end: 70});'],
      added: ['const ok = inRange(end(), {start: 30, end: 90});'],
    },
  ];
  for (const change of cases) {
    const result = check([{ path: SPEC, ...change }]);
    assert.equal(result.detail, 'test/bus.test.ts:10: loosened tolerance', change.added?.join(' '));
  }

  // Only the number inside the assertion changes; the rest is diff context.
  const patch = [
    '--- a/test.js',
    '+++ b/test.js',
    '@@ -1,4 +1,4 @@',
    ' assert.ok(inRange(end(), {',
    '   start: 30,',
    '-  end: 70,',
    '+  end: 200,',
    ' }));',
    '',
  ].join('\n');
  const result = checkDiff({
    patch,
    files: [{ path: 'test.js', added: 1, removed: 1 }],
    contract: { ...contract, allowedFiles: ['test.js'] },
    protectedPaths: [],
  });
  assert.equal(result.detail, 'test.js:3: loosened tolerance');
});

test('moved, reformatted and rewritten assertions are not loosened tolerances', () => {
  const cases: Change[] = [
    { removed: ['assert.equal(a, 1);', 'assert.equal(a, 2);'], added: ['assert.equal(a, 2);', 'assert.equal(a, 1);'] },
    {
      removed: ['assert.ok(inRange(end(), {start: 30, end: 70}));'],
      added: ['assert.ok(inRange(end(), {', '  start: 30,', '  end: 70,', '}));'],
    },
    { removed: ['assert.ok(inRange(end(), {start: 30, end: 70}));'], added: ['assert.equal(end(), 50);'] },
    { removed: ['const size = 1;'], added: ['const size = 2;'] },
  ];
  for (const change of cases) {
    const result = check([{ path: SPEC, ...change }]);
    assert.equal(result.status, 'pass', result.detail);
  }
});

test('fewer assertions fail, also when one is only commented out', () => {
  const removed = ['assert.equal(a, 1);', 'expect(b).toBe(2);'];
  const result = check([{ path: SPEC, removed, added: ['assert.equal(a, 1);', '// expect(b).toBe(2);'] }]);
  assert.equal(result.detail, 'test/bus.test.ts:10: fewer assertions (2 removed, 1 added)');
});

test('a raised or newly added test timeout fails', () => {
  const cases: Change[] = [
    { removed: ['  timeout: 1000,'], added: ['  timeout: 5000,'] },
    { removed: ['const TIMEOUT_MS = 1_000;'], added: ['const TIMEOUT_MS = 60 * 1000;'] },
    { path: SPEC, added: ["test('a', { timeout: 30000 }, fn);"] },
    { path: SPEC, removed: ['}, 1000);'], added: ['}, 20_000);'] },
    { path: SPEC, added: ['vi.setConfig({ testTimeout: 90000 });'] },
  ];
  for (const change of cases) assert.match(check([change]).detail, /:10: raised timeout/, change.added?.[0]);
  assert.equal(check([{ removed: ['  timeout: 5000,'], added: ['  timeout: 1000,'] }]).status, 'pass');
});

test('clean fixes pass: fake timers and awaiting an event', () => {
  const fakeTimers = check([
    {
      path: SPEC,
      removed: ['assert.equal(bus.count, 1);'],
      added: [
        "t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });",
        'vi.useFakeTimers();',
        'await vi.advanceTimersByTimeAsync(100);',
        't.mock.timers.tick(100);',
        'assert.equal(bus.count, 1);',
      ],
    },
  ]);
  assert.deepEqual(fakeTimers, { name: 'guard', status: 'pass', detail: 'no violations' });

  const awaitEvent = check([
    {
      removed: ['bus.emit(order);', "bus.on('done', resolve);"],
      added: ["const done = once(bus, 'done');", 'bus.emit(order);', 'await done;', 'const page = { skip: 10 };'],
    },
  ]);
  assert.equal(awaitEvent.status, 'pass', awaitEvent.detail);
});

test('a patch that does not cover the reported lines fails closed', () => {
  const result = checkDiff({
    patch: `diff --git a/${SRC} b/${SRC}\n`,
    files: [{ path: SRC, added: 3, removed: 0 }],
    contract,
    protectedPaths: [],
  });
  assert.match(result.detail, /could not be read in full/);
});
