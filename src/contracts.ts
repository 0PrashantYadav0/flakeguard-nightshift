import { z } from 'zod';

// Ids end up in file paths and branch names, so the alphabet is closed.
const slug = z.string().regex(/^[a-z0-9-]+$/);
const count = z.int().nonnegative();
const positive = z.int().positive();

export const Finding = z.object({
  id: slug,
  target: slug,
  kind: z.enum(['flaky', 'sonar']),
  title: z.string(),
  file: z.string(),
  testName: z.string().nullable(),
  line: count.nullable(),
  evidence: z.string().max(1500),
  failures: count,
  runs: count,
  failSeeds: z.array(z.int()),
  rule: z.string().nullable(),
  sonarKey: z.string().nullable(),
});
export type Finding = z.infer<typeof Finding>;

export const Tally = z.object({
  target: slug,
  file: z.string(),
  name: z.string(),
  runs: count,
  failures: count,
  failSeeds: z.array(z.int()).max(10),
  message: z.string(),
});
export type Tally = z.infer<typeof Tally>;

export const FixContract = z.object({
  findingId: slug,
  rootCause: z.string(),
  strategy: z.string(),
  allowedFiles: z.array(z.string()).min(1).max(4),
  confidence: z.enum(['low', 'medium', 'high']),
});
export type FixContract = z.infer<typeof FixContract>;

export const PatchResult = z.object({
  outcome: z.enum(['patched', 'no_change', 'failed', 'timeout']),
  sessionId: z.string().nullable(),
  commitSha: z.string().nullable(),
  summary: z.string(),
  filesChanged: z.array(z.string()),
  inputTokens: count,
  outputTokens: count,
  costUsd: z.number().nonnegative().nullable(),
  durationMs: z.number().nonnegative(),
});
export type PatchResult = z.infer<typeof PatchResult>;

export const GateResult = z.object({
  name: z.enum(['guard', 'soak', 'sonar', 'audit']),
  status: z.enum(['pass', 'fail', 'skipped']),
  detail: z.string(),
});
export type GateResult = z.infer<typeof GateResult>;

export const AuditVerdict = z.object({
  approve: z.boolean(),
  reason: z.string(),
  rewardHacking: z.string().nullable(),
});
export type AuditVerdict = z.infer<typeof AuditVerdict>;

export const AttemptRecord = z.object({
  attempt: count,
  contract: FixContract.nullable(),
  patch: PatchResult.nullable(),
  gates: z.array(GateResult),
  accepted: z.boolean(),
  reason: z.string(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
});
export type AttemptRecord = z.infer<typeof AttemptRecord>;

export const TaskRecord = z.object({
  id: slug,
  finding: Finding,
  status: z.enum(['queued', 'running', 'shipped', 'quarantined', 'deferred']),
  attempts: z.array(AttemptRecord),
  prUrl: z.string().nullable(),
});
export type TaskRecord = z.infer<typeof TaskRecord>;

export const ShiftState = z.object({
  shiftId: z.string(),
  mode: z.enum(['live', 'demo']),
  targets: z.array(slug).min(1),
  startedAt: z.string(),
  deadline: z.string(),
  status: z.enum(['running', 'finished']),
  cycle: count,
  nextSeed: z.int(),
  soakRuns: count,
  testExecutions: count,
  recoveries: z.array(
    z.object({
      at: z.string(),
      taskId: slug.nullable(),
      step: z.string().nullable(),
      stepsSkipped: count,
    }),
  ),
  tasks: z.array(TaskRecord),
  endedAt: z.string().nullable(),
  /** Time the machine was off or asleep: not time on shift. */
  asleepMs: count.default(0),
  lastSeenAt: z.string().nullable().default(null),
});
export type ShiftState = z.infer<typeof ShiftState>;

export const TargetConfig = z.object({
  name: slug,
  path: z.string(),
  baseBranch: z.string(),
  prRepo: z.string().nullable(),
  setup: z.array(z.array(z.string()).min(1)),
  runner: z.enum(['vitest', 'node']),
  testDirs: z.array(z.string()).min(1),
  testFiles: z.array(z.string()).min(1), // globs for the node runner, relative to each testDir
  protectedPaths: z.array(z.string()),
  sonar: z.object({ organization: z.string(), projectKey: z.string() }).nullable(),
  jitterMs: count, // longest event-loop stall injected during soaks
  iterationsPerCycle: positive,
  verifyRuns: positive,
  maxAttempts: positive,
});
export type TargetConfig = z.infer<typeof TargetConfig>;

export const Fleet = z.array(TargetConfig).min(1);
export type Fleet = z.infer<typeof Fleet>;
