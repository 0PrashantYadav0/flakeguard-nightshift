import { resolve } from 'node:path';
import { createMemoryEventLog, createMemoryScopeRef } from '@future-agi/omega-memory';
import type { Finding } from './contracts.ts';
import { redact } from './store.ts';

const DEFAULT_PATH = resolve(import.meta.dirname, '..', 'state', 'memory', 'events.jsonl');
const SCOPE = createMemoryScopeRef({ id: 'flakeguard:lessons', scope: 'workspace', workspaceId: 'flakeguard' });

// Reopened on every call: the file is the only state, so a killed process loses nothing.
function open(filePath: string) {
  const log = createMemoryEventLog({ filePath });
  const ok = log.loadReport()?.verified !== false && log.verifyChain().ok;
  return { log, ok };
}

// Lessons steer later prompts, so a tampered log is an error rather than a source.
function openVerified(filePath: string) {
  const { log, ok } = open(filePath);
  if (!ok) throw new Error(`lesson log failed verification: ${filePath}`);
  return log;
}

export function rememberRejection(finding: Finding, attempt: number, reason: string, filePath = DEFAULT_PATH): void {
  const log = openVerified(filePath);
  const text = redact(`${finding.title} (${finding.file}), attempt ${attempt} rejected: ${reason}`);
  // A resumed step may record the same rejection again.
  if (log.list().some((event) => event.content?.text === text && event.content.data?.target === finding.target)) return;
  log.append({
    kind: 'lesson',
    scope: SCOPE,
    producer: { id: 'flakeguard', source: 'runtime' },
    content: { text, data: { findingId: finding.id, target: finding.target, file: finding.file, rule: finding.rule, attempt } },
  });
}

export function recallLessons(finding: Finding, filePath = DEFAULT_PATH): string[] {
  const log = openVerified(filePath);
  return log.list().flatMap((event) => {
    const { text, data } = event.content ?? {};
    const related =
      data?.target === finding.target && (data?.file === finding.file || (finding.rule !== null && data?.rule === finding.rule));
    const removed = log.isDeleted(event.id) || log.isRedacted(event.id);
    return event.kind === 'lesson' && related && !removed && text !== undefined ? [text] : [];
  });
}

export function verify(filePath = DEFAULT_PATH): { ok: boolean; events: number } {
  try {
    const { log, ok } = open(filePath);
    return { ok, events: log.list().length };
  } catch {
    return { ok: false, events: 0 };
  }
}
