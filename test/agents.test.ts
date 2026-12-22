import { test } from 'node:test';
import assert from 'node:assert/strict';
import { functionModel } from '@future-agi/omega-core/testing';
import { ModelUnavailableError, demoModel, fallbackModel, isModelUnavailable, modelSpecs, parseReply, scoutOrder, ScoutReply } from '../src/agents.ts';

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
  assert.deepEqual(modelSpecs({}), ['openrouter:z-ai/glm-5.3:free']);
});

test('429 is retried honouring retry-after, then the next model answers', async () => {
  const first = failing('first', httpError(429, 7000));
  const { waits, sleep } = recorder();
  const reply = await scoutOrder(fallbackModel([first, answering], { sleep }), ask());
  assert.equal(reply.why, 'because');
  assert.equal(first.calls, 6);
  assert.deepEqual(waits, [7000, 7000, 7000, 7000, 7000]);
});

test('backoff stays within five minutes and other errors are not retried', async () => {
  const slow = failing('slow', httpError(503));
  const denied = failing('denied', httpError(401));
  const { waits, sleep } = recorder();
  await assert.rejects(scoutOrder(fallbackModel([slow, denied], { sleep }), ask()), (error: Error) => isModelUnavailable(error));
  assert.ok(waits.reduce((sum, ms) => sum + ms, 0) <= 300_000);
  assert.equal(slow.calls, 6);
  assert.equal(denied.calls, 1);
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
