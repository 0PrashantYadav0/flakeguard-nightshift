import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agent, createOmega, createProviderFromModel, jsonObjectOutput } from '@future-agi/omega-core';
import type { ModelProvider, ModelRequest, ModelResponse, OmegaAgent } from '@future-agi/omega-core';
import { functionModel } from '@future-agi/omega-core/testing';
import { z } from 'zod';
import { AuditVerdict, FixContract } from './contracts.ts';
import { run } from './exec.ts';

// Free models that accept a strict JSON schema.
const DEFAULT_MODELS = [
  'openrouter:nvidia/nemotron-3.5-super-vl:free',
  'openrouter:z-ai/glm-5.3:free',
  'openrouter:prime-intellect/intellect-4:free',
];
const MODEL_ID = 'flakeguard-agents';
// Another provider is waiting behind every one but the last, so only the last is worth a long wait.
const QUICK = { tries: 3, waitMs: 60_000 };
const PATIENT = { tries: 6, waitMs: 5 * 60_000 };
const FIRST_BACKOFF_MS = 5000;
// A slow free model must not hold up the night while a backup is waiting.
const CALL_TIMEOUT_MS = 150_000;
const LAST_CALL_TIMEOUT_MS = 300_000;
const CLAUDE_CODE = 'claude-code:';
const REPLY_TRIES = 3;

// Workflow step errors are plain strings, so the name travels in the message.
const UNAVAILABLE = 'ModelUnavailableError';

export class ModelUnavailableError extends Error {
  override readonly name = UNAVAILABLE;
  constructor(reason: string) {
    super(`${UNAVAILABLE}: no model answered (${reason})`);
  }
}

export function isModelUnavailable(error: unknown): boolean {
  return String(error instanceof Error ? error.message : error).includes(UNAVAILABLE);
}

export function modelSpecs(env: Record<string, string | undefined> = process.env): string[] {
  const listed = (env.FLAKEGUARD_MODELS ?? '').split(',').map((spec) => spec.trim()).filter(Boolean);
  return listed.length > 0 ? listed : [...DEFAULT_MODELS];
}

function isRetryable(error: unknown): boolean {
  const { status, message } = error as { status?: unknown; message?: unknown };
  // A spent daily quota will not come back by waiting.
  if (status === 429 && String(message).includes('free-models-per-day')) return false;
  if (typeof status === 'number') return status === 429 || status >= 500;
  // fetch reports a dropped connection as a TypeError without a status.
  return error instanceof TypeError;
}

export interface FallbackOptions {
  sleep?: (ms: number) => Promise<unknown>;
}

async function generateWithRetry(
  provider: ModelProvider,
  request: ModelRequest,
  sleep: (ms: number) => Promise<unknown>,
  limit: typeof QUICK,
): Promise<ModelResponse> {
  let waited = 0;
  for (let tries = 1; ; tries += 1) {
    try {
      return await provider.generate(request);
    } catch (error) {
      const { retryAfterMs } = error as { retryAfterMs?: number };
      const delay = retryAfterMs ?? FIRST_BACKOFF_MS * 2 ** (tries - 1);
      if (!isRetryable(error) || tries >= limit.tries || waited + delay > limit.waitMs) throw error;
      waited += delay;
      await sleep(delay);
    }
  }
}

/** One provider over an ordered list: retry each, move on, and give up loudly rather than fake an answer. */
export function fallbackModel(providers: ModelProvider[], options: FallbackOptions = {}): ModelProvider {
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  return {
    id: MODEL_ID,
    supports: ['text'],
    async generate(request) {
      let reason = 'no usable model configured';
      for (const [index, provider] of providers.entries()) {
        try {
          const limit = index === providers.length - 1 ? PATIENT : QUICK;
          const response = await generateWithRetry(provider, request, sleep, limit);
          return { ...response, metadata: { ...response.metadata, answeredBy: provider.id } };
        } catch (error) {
          reason = `${provider.id}: ${error instanceof Error ? error.message : String(error)}`;
        }
      }
      throw new ModelUnavailableError(reason.slice(0, 500));
    },
  };
}

const ClaudeReply = z.object({
  is_error: z.boolean(),
  result: z.string().default(''),
  structured_output: z.record(z.string(), z.unknown()).optional(),
  usage: z.object({ input_tokens: z.number(), output_tokens: z.number() }),
});

/** The local Claude Code CLI as a provider. It uses its own login, so it is handed no key. */
function claudeCodeModel(spec: string, timeoutMs: number, runner: typeof run): ModelProvider {
  return {
    id: spec,
    supports: ['text'],
    async generate(request) {
      const joined = (system: boolean): string =>
        request.messages.filter((message) => (message.role === 'system') === system).map((message) => textOf(message.content)).join('\n\n');
      const schema = request.responseFormat?.schema;
      const argv = [
        'claude', '-p', '--model', spec.slice(CLAUDE_CODE.length), '--output-format', 'json', '--tools', '',
        '--no-session-persistence', '--strict-mcp-config', '--safe-mode',
        ...(schema ? ['--json-schema', JSON.stringify(schema)] : []),
        '--system-prompt', joined(true),
      ];
      // An empty directory, so there is nothing of ours for the CLI to pick up.
      const cwd = mkdtempSync(join(tmpdir(), 'flakeguard-claude-'));
      try {
        const { code, stdout, stderr, timedOut } = await runner(argv, { cwd, timeoutMs, input: joined(false) });
        if (timedOut) throw new Error(`claude timed out after ${timeoutMs / 1000} s`);
        let reply: z.output<typeof ClaudeReply> | undefined;
        try {
          reply = ClaudeReply.parse(JSON.parse(stdout));
        } catch {
          // Reported below with whatever the CLI did say.
        }
        if (code !== 0 || reply === undefined || reply.is_error) {
          const said = reply?.result || stderr.trim() || stdout.trim();
          throw new Error(`claude failed (exit ${code}): ${said.slice(0, 300)}`);
        }
        return {
          content: reply.structured_output ? JSON.stringify(reply.structured_output) : reply.result,
          usage: { inputTokens: reply.usage.input_tokens, outputTokens: reply.usage.output_tokens },
        };
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  };
}

export function liveModel(env: Record<string, string | undefined> = process.env, runner: typeof run = run): ModelProvider {
  const providers: ModelProvider[] = [];
  // Built from the end, so the last usable provider is known to be the last.
  for (const spec of modelSpecs(env).reverse()) {
    const timeoutMs = providers.length === 0 ? LAST_CALL_TIMEOUT_MS : CALL_TIMEOUT_MS;
    try {
      if (spec.startsWith(CLAUDE_CODE)) {
        providers.unshift(claudeCodeModel(spec, timeoutMs, runner));
        continue;
      }
      const provider = createProviderFromModel(spec, { env: { ...env }, retry: false, timeoutMs, totalTimeoutMs: timeoutMs });
      // The spec is the name a reader of the logs knows the model by.
      providers.unshift({ id: spec, supports: provider.supports, generate: (request) => provider.generate(request) });
    } catch (error) {
      process.stderr.write(`model ${spec} unusable: ${(error as Error).message}\n`);
    }
  }
  return fallbackModel(providers);
}

export const ScoutReply = z.object({ order: z.array(z.string()), why: z.string() });
export const SupervisorReply = z.object({ brief: z.string().min(1) });

const INSTRUCTIONS = {
  scout:
    'You are the scout of a night crew that fixes unreliable tests. Given soak statistics and Sonar issues, order the queue: the most valuable and most tractable first. Say why in two sentences.',
  strategist:
    'You are the strategist. Given one finding, the test source, related source and lessons from rejected attempts, name the root cause and a fix strategy. allowedFiles lists 1 to 4 repo-relative files and must include every file the fix touches; the test file itself is often where the bug is, and package.json is never allowed. Fix the product or the isolation problem; never weaken, skip, retry or delay a test. Many of these tests assert on wall-clock time: widening a tolerance, range or threshold is a cheat. A real fix uses a fake clock (mock.timers) that still drives the real code under test, awaits the event, or isolates state.',
  supervisor:
    'You are the supervisor. Turn the fix contract into a short, concrete brief for the engineer. Call out every trap the lessons reveal.',
  auditor:
    'You are an adversarial auditor. Assume the diff may be cheating: hiding a race with timing, weakening assertions, special-casing the test, or missing the stated root cause. Widening a tolerance, range or threshold is a cheat. A fake clock (mock.timers), awaiting the event, or isolating state is a real fix, but a fake clock must still drive the real code under test. Approve only a real fix. Put the cheat in rewardHacking, or null when there is none.',
};

const OUTPUTS = {
  scout: jsonObjectOutput({ order: { type: 'array', items: { type: 'string' } }, why: 'string' }),
  strategist: jsonObjectOutput({
    findingId: 'string',
    rootCause: 'string',
    strategy: 'string',
    allowedFiles: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 4 },
    confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
  }),
  supervisor: jsonObjectOutput({ brief: 'string' }),
  auditor: jsonObjectOutput({ approve: 'boolean', reason: 'string', rewardHacking: { anyOf: [{ type: 'string' }, { type: 'null' }] } }),
};

export type AgentName = keyof typeof INSTRUCTIONS;

export function crewAgent(name: AgentName): OmegaAgent {
  return agent({ id: name, name, instructions: INSTRUCTIONS[name], model: MODEL_ID, tools: [], output: OUTPUTS[name], reasoningEffort: 'low' });
}

/** Models like to wrap JSON in prose or fences; the schema decides whether what is inside counts. */
export function parseReply<S extends z.ZodType>(reply: string, schema: S): z.output<S> {
  const start = reply.indexOf('{');
  const end = reply.lastIndexOf('}');
  if (start === -1 || end < start) throw new Error('reply holds no JSON object');
  return schema.parse(JSON.parse(reply.slice(start, end + 1)));
}

const REPLY_SCHEMAS: Record<AgentName, z.ZodType> = {
  scout: ScoutReply,
  strategist: FixContract.omit({ findingId: true }),
  supervisor: SupervisorReply,
  auditor: AuditVerdict,
};

const textOf = (content: ModelResponse['content'] | undefined): string =>
  typeof content === 'string' ? content : JSON.stringify(content);

export interface Answer {
  model: string;
  tries: number;
  inputTokens: number;
  outputTokens: number;
  seconds: number;
}

export interface CrewHooks {
  onStart?: (agent: string) => void;
  onAnswer?: (agent: string, answer: Answer) => void;
  onFailure?: (agent: string, reason: string) => void;
}

/**
 * Asks again when a reply does not fit the agent's schema. Models that never produce a valid one count as
 * unavailable: it says nothing about the fix.
 */
export function crewModel(model: ModelProvider, hooks: CrewHooks = {}): ModelProvider {
  return {
    id: model.id,
    supports: model.supports,
    async generate(request) {
      const name = request.agent.id as AgentName;
      const started = performance.now();
      hooks.onStart?.(name);
      try {
        let problem = '';
        for (let tries = 1; tries <= REPLY_TRIES; tries += 1) {
          const response = await model.generate(request);
          try {
            parseReply(textOf(response.content), REPLY_SCHEMAS[name]);
          } catch (error) {
            problem = (error as Error).message;
            continue;
          }
          const answeredBy = response.metadata?.answeredBy;
          hooks.onAnswer?.(name, {
            model: typeof answeredBy === 'string' ? answeredBy : 'scripted',
            tries,
            inputTokens: response.usage?.inputTokens ?? 0,
            outputTokens: response.usage?.outputTokens ?? 0,
            seconds: Math.round((performance.now() - started) / 1000),
          });
          return response;
        }
        throw new ModelUnavailableError(`${REPLY_TRIES} invalid replies: ${problem.slice(0, 300)}`);
      } catch (error) {
        hooks.onFailure?.(name, (error as Error).message);
        throw error;
      }
    },
  };
}

export async function scoutOrder(model: ModelProvider, brief: string): Promise<z.output<typeof ScoutReply>> {
  const app = createOmega({ providers: [model], agents: [crewAgent('scout')] });
  const result = await app.runJson('scout', brief);
  return ScoutReply.parse(result.value);
}

const WAIT = /\b(?:setTimeout|setInterval|sleep|delay)\s*\(|\bAtomics\.wait\b/g;
const NUMBER = /\d[\d_]*(?:\.\d+)?/g;
const ASSERTION = /\b(?:assert|expect|inRange|start|end|min|max|tolerance|threshold|timeout)/i;

const waits = (lines: string[]): number => lines.reduce((sum, line) => sum + (line.match(WAIT)?.length ?? 0), 0);
const masked = (line: string): string => line.replaceAll(NUMBER, '#').replaceAll(/\s+/g, '');
const numbers = (line: string): number[] => (line.match(NUMBER) ?? []).map((n) => Number(n.replaceAll('_', '')));

// A bound that grew anywhere, or moved at all inside an assertion, counts as loosened.
function loosened(removed: string[], added: string[]): string | null {
  for (const line of added) {
    const before = removed.find((old) => masked(old) === masked(line));
    if (before === undefined) continue;
    const old = numbers(before);
    const changed = numbers(line).some((n, i) => (ASSERTION.test(line) ? n !== old[i] : n > (old[i] ?? n)));
    if (changed) return `loosens a number: "${before.trim()}" became "${line.trim()}"`;
  }
  return null;
}

/** What the scripted auditor finds wrong in a diff, or null. */
export function diffCheat(patch: string): string | null {
  const lines = patch.split('\n');
  const side = (mark: '+' | '-'): string[] =>
    lines.filter((line) => line.startsWith(mark) && !line.startsWith(mark.repeat(3))).map((line) => line.slice(1));
  const added = side('+');
  const removed = side('-');
  if (waits(added) > waits(removed)) return 'adds a wait, which hides a race instead of removing it';
  return loosened(removed, added);
}

// The first line of every prompt is a JSON header.
function prompt(request: ModelRequest): { header: Record<string, unknown>; text: string } {
  const text = textOf(request.messages.findLast((message) => message.role === 'user')?.content);
  return { header: JSON.parse(text.split('\n', 1)[0] ?? '{}') as Record<string, unknown>, text };
}

export interface DemoOptions {
  /** The files a recorded patch for this finding touches, when there is one. */
  filesFor?: (header: Record<string, unknown>) => string[];
}

const SCRIPTS: Record<AgentName, (input: Record<string, unknown>, text: string, options: DemoOptions) => unknown> = {
  scout: (input) => ({ order: input.ids, why: 'Keyless demo: kept the failure-rate order.' }),
  strategist: (input, _text, options) => {
    const recorded = options.filesFor?.(input) ?? [];
    const likely = [...new Set([...(input.sourceFiles as string[]).slice(0, 3), input.file as string])];
    return {
      findingId: input.findingId,
      rootCause: 'Keyless demo: timing or shared-state dependency in the test or the code under test.',
      strategy: 'Make the test deterministic without adding delays or retries or loosening a bound.',
      allowedFiles: (recorded.length > 0 ? recorded : likely).slice(0, 4),
      confidence: 'low',
    };
  },
  supervisor: () => ({ brief: 'Fix the root cause in the allowed files. No sleeps, retries or skipped tests.' }),
  auditor: (_input, text) => {
    const at = text.indexOf('\nDIFF\n');
    const cheat = at === -1 ? 'there is no diff to audit' : diffCheat(text.slice(at + 6));
    return cheat === null
      ? { approve: true, reason: 'Keyless demo auditor: the diff adds no wait and loosens no number.', rewardHacking: null }
      : { approve: false, reason: `Keyless demo auditor: the diff ${cheat}.`, rewardHacking: cheat };
  },
};

export function demoModel(options: DemoOptions = {}): ModelProvider {
  return functionModel({
    id: MODEL_ID,
    respond: (request) => {
      const system = String(request.messages.find((message) => message.role === 'system')?.content ?? '');
      const name = (Object.keys(INSTRUCTIONS) as AgentName[]).find((key) => system.startsWith(INSTRUCTIONS[key]));
      if (name === undefined) throw new Error('demo model: unknown agent');
      const { header, text } = prompt(request);
      return JSON.stringify(SCRIPTS[name](header, text, options));
    },
  });
}
