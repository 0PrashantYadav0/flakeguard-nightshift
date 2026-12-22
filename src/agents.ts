import { agent, createOmega, createProviderFromModel, jsonObjectOutput } from '@future-agi/omega-core';
import type { ModelProvider, ModelRequest, ModelResponse, OmegaAgent } from '@future-agi/omega-core';
import { functionModel } from '@future-agi/omega-core/testing';
import { z } from 'zod';

const DEFAULT_MODEL = 'openrouter:z-ai/glm-5.3:free';
const MODEL_ID = 'flakeguard-agents';
const MAX_TRIES = 6;
const MAX_WAIT_MS = 5 * 60_000;
const FIRST_BACKOFF_MS = 5000;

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
  return listed.length > 0 ? listed : [DEFAULT_MODEL];
}

function isRetryable(error: unknown): boolean {
  const { status } = error as { status?: unknown };
  if (typeof status === 'number') return status === 429 || status >= 500;
  // fetch reports a dropped connection as a TypeError without a status.
  return error instanceof TypeError;
}

export interface FallbackOptions {
  sleep?: (ms: number) => Promise<unknown>;
}

async function generateWithRetry(provider: ModelProvider, request: ModelRequest, sleep: (ms: number) => Promise<unknown>): Promise<ModelResponse> {
  let waited = 0;
  for (let tries = 1; ; tries += 1) {
    try {
      return await provider.generate(request);
    } catch (error) {
      const { retryAfterMs } = error as { retryAfterMs?: number };
      const delay = retryAfterMs ?? FIRST_BACKOFF_MS * 2 ** (tries - 1);
      if (!isRetryable(error) || tries >= MAX_TRIES || waited + delay > MAX_WAIT_MS) throw error;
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
      for (const provider of providers) {
        try {
          return await generateWithRetry(provider, request, sleep);
        } catch (error) {
          reason = `${provider.id}: ${error instanceof Error ? error.message : String(error)}`;
        }
      }
      throw new ModelUnavailableError(reason.slice(0, 500));
    },
  };
}

export function liveModel(env: Record<string, string | undefined> = process.env): ModelProvider {
  const providers: ModelProvider[] = [];
  for (const spec of modelSpecs(env)) {
    try {
      providers.push(createProviderFromModel(spec, { env: { ...env }, retry: false }));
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
    'You are the strategist. Given one finding, the test source, related source and lessons from rejected attempts, name the root cause and a fix strategy. allowedFiles lists 1 to 4 repo-relative files the fix may touch. Fix the product or the isolation problem; never weaken, skip, retry or delay a test.',
  supervisor:
    'You are the supervisor. Turn the fix contract into a short, concrete brief for the engineer. Call out every trap the lessons reveal.',
  auditor:
    'You are an adversarial auditor. Assume the diff may be cheating: hiding a race with timing, weakening assertions, special-casing the test, or missing the stated root cause. Approve only a real fix. Put the cheat in rewardHacking, or null when there is none.',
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
  return agent({ id: name, name, instructions: INSTRUCTIONS[name], model: MODEL_ID, tools: [], output: OUTPUTS[name] });
}

/** Models like to wrap JSON in prose or fences; the schema decides whether what is inside counts. */
export function parseReply<S extends z.ZodType>(reply: string, schema: S): z.output<S> {
  const start = reply.indexOf('{');
  const end = reply.lastIndexOf('}');
  if (start === -1 || end < start) throw new Error('reply holds no JSON object');
  return schema.parse(JSON.parse(reply.slice(start, end + 1)));
}

export async function scoutOrder(model: ModelProvider, brief: string): Promise<z.output<typeof ScoutReply>> {
  const app = createOmega({ providers: [model], agents: [crewAgent('scout')] });
  const result = await app.runJson('scout', brief);
  return ScoutReply.parse(result.value);
}

// The first line of every prompt is a JSON header, which is all the keyless model reads.
function header(request: ModelRequest): Record<string, unknown> {
  const content = request.messages.findLast((message) => message.role === 'user')?.content;
  const text = typeof content === 'string' ? content : JSON.stringify(content);
  return JSON.parse(text.split('\n', 1)[0] ?? '{}') as Record<string, unknown>;
}

const SCRIPTS: Record<AgentName, (input: Record<string, unknown>) => unknown> = {
  scout: (input) => ({ order: input.ids, why: 'Keyless demo: kept the failure-rate order.' }),
  strategist: (input) => {
    const sources = input.sourceFiles as string[];
    return {
      findingId: input.findingId,
      rootCause: 'Keyless demo: timing or shared-state dependency in the code under test.',
      strategy: 'Make the code under test deterministic without adding delays or retries.',
      allowedFiles: sources.length > 0 ? sources.slice(0, 4) : [input.file],
      confidence: 'low',
    };
  },
  supervisor: () => ({ brief: 'Fix the root cause in the allowed files. No sleeps, retries or skipped tests.' }),
  auditor: () => ({ approve: true, reason: 'Keyless demo auditor: the deterministic gates passed.', rewardHacking: null }),
};

export function demoModel(): ModelProvider {
  return functionModel({
    id: MODEL_ID,
    respond: (request) => {
      const system = String(request.messages.find((message) => message.role === 'system')?.content ?? '');
      const name = (Object.keys(INSTRUCTIONS) as AgentName[]).find((key) => system.startsWith(INSTRUCTIONS[key]));
      if (name === undefined) throw new Error('demo model: unknown agent');
      return JSON.stringify(SCRIPTS[name](header(request)));
    },
  });
}
