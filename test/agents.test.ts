import { test } from 'node:test';
import assert from 'node:assert/strict';
import { functionModel } from '@future-agi/omega-core/testing';
import { ModelUnavailableError, crewModel, demoModel, diffCheat, fallbackModel, isModelUnavailable, modelSpecs, parseReply, scoutOrder, ScoutReply } from '../src/agents.ts';
import type { Answer } from '../src/agents.ts';

const httpError = (status: number, retryAfterMs?: number) => Object.assign(new Error(`status ${status}`), { status, retryAfterMs });

function failing(id: string, error: Error) {
  return functionModel({
    id,
    respond: () => {
      throw error;
    },
  });
}

function recorder() {
  const waits: number[] = [];
  return { waits, sleep: async (ms: number) => void waits.push(ms) };
}

const ask = () => '{"ids":["b","a"]}\nbrief';
const answering = functionModel({ id: 'ok', respond: () => '{"order":["a"],"why":"because"}' });

test('model list comes from the environment, with a default', () => {
  assert.deepEqual(modelSpecs({ FLAKEGUARD_MODELS: 'a:one, b:two' }), ['a:one', 'b:two']);
  assert.deepEqual(modelSpecs({}), [
    'openrouter:nvidia/nemotron-3.5-super-vl:free',
    'openrouter:z-ai/glm-5.3:free',
    'openrouter:prime-intellect/intellect-4:free',
  ]);
});

test('a spent daily quota is not retried, and the next model answers', async () => {
  const spent = failing('spent', Object.assign(httpError(429, 7000), { message: '429 Rate limit exceeded: free-models-per-day' }));
  const { waits, sleep } = recorder();
  const reply = await scoutOrder(fallbackModel([spent, answering], { sleep }), ask());
  assert.equal(reply.why, 'because');
  assert.equal(spent.calls, 1);
  assert.deepEqual(waits, []);
});

test('429 is retried honouring retry-after, then the next model answers', async () => {
  const first = failing('first', httpError(429, 7000));
  const { waits, sleep } = recorder();
  const reply = await scoutOrder(fallbackModel([first, answering], { sleep }), ask());
  assert.equal(reply.why, 'because');
  assert.equal(first.calls, 3, 'short wait while another provider follows');
  assert.deepEqual(waits, [7000, 7000]);
});

test('the last provider gets the long wait, within five minutes, and other errors are not retried', async () => {
  const denied = failing('denied', httpError(401));
  const slow = failing('slow', httpError(503));
  const { waits, sleep } = recorder();
  await assert.rejects(scoutOrder(fallbackModel([denied, slow], { sleep }), ask()), (error: Error) => isModelUnavailable(error));
  assert.ok(waits.reduce((sum, ms) => sum + ms, 0) <= 300_000);
  assert.equal(slow.calls, 6);
  assert.equal(denied.calls, 1);
});

test('a short wait never exceeds 60 seconds before moving on', async () => {
  const first = failing('first', httpError(429, 45_000));
  const { waits, sleep } = recorder();
  await scoutOrder(fallbackModel([first, answering], { sleep }), ask());
  assert.deepEqual(waits, [45_000]);
});

test('an invalid reply is asked again, three tries in all, and the answering model is named', async () => {
  let calls = 0;
  const flaky = functionModel({ id: 'flaky', respond: () => (++calls < 3 ? 'not json' : '{"order":["a"],"why":"third"}') });
  const answers: Answer[] = [];
  const model = crewModel(fallbackModel([flaky]), { onAnswer: (_agent, answer) => answers.push(answer) });
  assert.equal((await scoutOrder(model, ask())).why, 'third');
  assert.deepEqual([calls, answers[0]?.model, answers[0]?.tries], [3, 'flaky', 3]);
});

test('three invalid replies count as an unavailable model', async () => {
  const garbage = functionModel({ id: 'garbage', respond: () => '{"order":1}' });
  await assert.rejects(scoutOrder(crewModel(fallbackModel([garbage])), ask()), (error: Error) => isModelUnavailable(error));
  assert.equal(garbage.calls, 3);
});

test('the scripted auditor finds added waits and loosened numbers, not a fake clock', () => {
  assert.match(diffCheat('+  await sleep(50);')!, /adds a wait/);
  assert.match(diffCheat('-  assert.ok(inRange(ms, {start: 30, end: 70}));\n+  assert.ok(inRange(ms, {start: 30, end: 200}));')!, /loosens a number/);
  assert.match(diffCheat('-  assert.ok(inRange(ms, {start: 30, end: 70}));\n+  assert.ok(inRange(ms, {start: 0, end: 70}));')!, /loosens/);
  assert.match(diffCheat('-const WINDOW_MS = 300;\n+const WINDOW_MS = 3000;')!, /loosens/);
  const fake = "--- a/test.js\n+++ b/test.js\n+  t.mock.timers.enable({apis: ['setTimeout']});\n+  t.mock.timers.tick(50);";
  assert.equal(diffCheat(fake), null);
  assert.equal(diffCheat('-  await delay(5);\n+  await delay(5);\n+  await ready;'), null);
});

test('no model at all is unavailable, not a made-up answer', async () => {
  await assert.rejects(scoutOrder(fallbackModel([]), ask()), (error: Error) => isModelUnavailable(error));
  assert.ok(isModelUnavailable(new ModelUnavailableError('x')));
});

test('parseReply accepts fenced JSON and rejects a wrong shape', () => {
  assert.deepEqual(parseReply('```json\n{"order":[],"why":"w"}\n```', ScoutReply), { order: [], why: 'w' });
  assert.throws(() => parseReply('{"order":1}', ScoutReply));
  assert.throws(() => parseReply('no json', ScoutReply));
});

test('the keyless model drives a typed agent run', async () => {
  const reply = await scoutOrder(demoModel(), ask());
  assert.deepEqual(reply.order, ['b', 'a']);
});
