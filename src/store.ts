import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { z } from 'zod';

/** Resolves a path given on the command line, refusing one that leads out of `base`. */
export function pathInside(base: string, path: string): string {
  const full = resolve(path);
  if (!full.startsWith(resolve(base) + sep)) throw new Error(`${full} is outside ${resolve(base)}`);
  return full;
}

export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(tmp, 'w');
    try {
      writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function readJson<S extends z.ZodType>(path: string, schema: S): z.output<S> | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return schema.parse(JSON.parse(text));
}

export function appendJsonl(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(value)}\n`);
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

const MASK = '[redacted]';
const TOKEN_PATTERN = /\b(?:sk-or-|sk_|ghp_|gho_|github_pat_)[\w-]+/g;
const BEARER_PATTERN = /\b(Bearer\s+)[\w.~+/=-]+/g;

function secretEnvValues(): string[] {
  return Object.entries(process.env)
    .filter(([name]) => /TOKEN|KEY|SECRET/.test(name))
    .map(([, value]) => value ?? '')
    .filter((value) => value.length >= 8)
    .sort((a, b) => b.length - a.length); // longest first, so no tail of a longer secret survives
}

export function redact(text: string): string {
  let result = text;
  for (const secret of secretEnvValues()) result = result.replaceAll(secret, MASK);
  return result.replaceAll(TOKEN_PATTERN, MASK).replaceAll(BEARER_PATTERN, `$1${MASK}`);
}

function localTimestamp(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const pad = (n: number): string => String(n).padStart(2, '0');
  const local = new Date(date.getTime() + offset * 60_000).toISOString().slice(0, 19).replace('T', ' ');
  const sign = offset < 0 ? '-' : '+';
  const minutes = Math.abs(offset);
  return `${local}${sign}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

export function createLogger(runDir: string): { log(event: string, message: string, data?: Record<string, unknown>): void } {
  mkdirSync(runDir, { recursive: true });
  return {
    log(event, message, data) {
      const now = new Date();
      // Redact each value before escaping (a secret may contain quotes), then the whole line for keys.
      const json = JSON.stringify({ ts: now.toISOString(), event, message, ...data }, (_key, value: unknown) =>
        typeof value === 'string' ? redact(value) : value,
      );
      appendFileSync(join(runDir, 'night-shift.jsonl'), `${redact(json)}\n`);
      const line = `${redact(`${localTimestamp(now)}  ${event}  ${message}`).replaceAll('\n', ' ')}\n`;
      appendFileSync(join(runDir, 'night-shift.log'), line);
      process.stdout.write(line);
    },
  };
}
