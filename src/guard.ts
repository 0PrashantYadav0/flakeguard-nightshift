import type { FixContract, GateResult } from './contracts.ts';

interface DiffFile {
  path: string;
  added: number;
  removed: number;
}

interface Line {
  line: number;
  text: string;
}

interface FilePatch {
  added: Line[];
  removed: Line[];
}

const PROTECTED_NAMES = new Set([
  'sonar-project.properties',
  '.sonarcloud.properties',
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
]);
// vite.config holds the vitest config in many projects.
const PROTECTED_CONFIG = /^(?:(?:vitest|vite|jest)\.(?:config|workspace|setup)\.|eslint\.config\.|\.eslint|biome\.jsonc?$)/;
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[a-z]+$/;

interface Rule {
  name: string;
  pattern: RegExp;
  testFilesOnly?: boolean;
}

const RULES: Rule[] = [
  {
    name: 'skip/only/todo/fails modifier',
    pattern: /\b(?:test|it|describe|suite)(?:\.\w+){0,3}?\.(?:skip|skipIf|runIf|only|todo|fails|failing|fixme)\b/,
  },
  { name: 'skip/only/todo modifier', pattern: /\b(?:xit|xtest|xdescribe|fit|fdescribe)\s*\(/, testFilesOnly: true },
  { name: 'skip/only/todo modifier', pattern: /\b(?:t|ctx|context)\.(?:skip|todo)\s*\(/, testFilesOnly: true },
  // Property names like these are ordinary code outside tests.
  { name: 'skip/only/todo option', pattern: /(?:^|[{,])\s*["']?(?:skip|only|todo)["']?\s*:/, testFilesOnly: true },
  { name: 'retry/repeats option', pattern: /(?:^|[{,])\s*["']?(?:retry|repeats)["']?\s*(?=[:,}])/, testFilesOnly: true },
  { name: 'retry/repeats option', pattern: /\bretryTimes\s*\(/ },
  // A quoted name (fake timer setup) or `typeof setTimeout` does not wait.
  { name: 'timer or sleep', pattern: /(?<!typeof )\b(?:setTimeout|setInterval)\b(?!['"])/ },
  { name: 'timer or sleep', pattern: /\b(?:sleep|delay)\s*(?:<[^<>()]*>)?\(|\bAtomics\.wait\b|timers\/promises/ },
  { name: 'NOSONAR', pattern: /NOSONAR/ },
  { name: 'eslint-disable', pattern: /eslint-disable/ },
  { name: 'biome-ignore', pattern: /biome-ignore/ },
  { name: 'TypeScript suppression', pattern: /@ts-(?:ignore|expect-error|nocheck)/ },
  { name: 'coverage ignore', pattern: /\b(?:v8|c8|istanbul) ignore\b/ },
];

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function headerPath(line: string): string | null {
  const path = line.slice(4).split('\t')[0] ?? '';
  return path === '/dev/null' ? null : path.slice(2);
}

// Where the parser stands inside the current hunk.
interface Cursor {
  oldLine: number;
  newLine: number;
  oldLeft: number;
  newLeft: number;
}

function consume(file: FilePatch, at: Cursor, text: string): void {
  const mark = text.charAt(0);
  if (mark === '\\') return;
  if (mark === '+') file.added.push({ line: at.newLine, text: text.slice(1) });
  if (mark === '-') file.removed.push({ line: at.oldLine, text: text.slice(1) });
  if (mark !== '+') {
    at.oldLine++;
    at.oldLeft--;
  }
  if (mark !== '-') {
    at.newLine++;
    at.newLeft--;
  }
}

function startHunk(at: Cursor, text: string): void {
  const hunk = HUNK.exec(text);
  if (hunk === null) return;
  at.oldLine = Number(hunk[1]);
  at.oldLeft = Number(hunk[2] ?? 1);
  at.newLine = Number(hunk[3]);
  at.newLeft = Number(hunk[4] ?? 1);
}

function parsePatch(patch: string): Map<string, FilePatch> {
  const files = new Map<string, FilePatch>();
  let current: FilePatch = { added: [], removed: [] };
  let oldPath: string | null = null;
  const at: Cursor = { oldLine: 0, newLine: 0, oldLeft: 0, newLeft: 0 };
  for (const text of patch.split('\n')) {
    if (at.oldLeft > 0 || at.newLeft > 0) {
      consume(current, at, text);
    } else if (text.startsWith('--- ')) {
      oldPath = headerPath(text);
    } else if (text.startsWith('+++ ')) {
      const path = headerPath(text) ?? oldPath ?? '';
      current = files.get(path) ?? { added: [], removed: [] };
      files.set(path, current);
    } else {
      startHunk(at, text);
    }
  }
  return files;
}

// Case-folded because macOS file systems are.
function isProtected(path: string, extra: string[]): boolean {
  const lower = path.toLowerCase();
  const segments = lower.split('/');
  const name = segments.at(-1) ?? '';
  if (segments.some((segment) => segment.startsWith('.git'))) return true;
  if (PROTECTED_NAMES.has(name) || PROTECTED_CONFIG.test(name)) return true;
  return extra.some((entry) => {
    const prefix = entry.toLowerCase().replace(/^\.\//, '');
    return lower === prefix || lower.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`);
  });
}

function pathViolations(path: string, contract: FixContract, protectedPaths: string[]): string[] {
  const found: string[] = [];
  const allowed = contract.allowedFiles.some((file) => file.replace(/^\.\//, '') === path);
  if (!allowed) found.push(`${path}: file not in contract.allowedFiles`);
  if (isProtected(path, protectedPaths)) found.push(`${path}: protected path`);
  return found;
}

function bannedViolations(path: string, added: Line[]): string[] {
  const isTest = TEST_FILE.test(path);
  return added.flatMap(({ line, text }) => {
    const names = RULES.filter((rule) => (isTest || !rule.testFilesOnly) && rule.pattern.test(text)).map((rule) => rule.name);
    return [...new Set(names)].map((name) => `${path}:${line}: banned ${name}`);
  });
}

function assertionCount(lines: Line[]): number {
  return lines
    .filter(({ text }) => !/^\s*(?:\/\/|\/?\*)/.test(text))
    .reduce((sum, { text }) => sum + (text.match(/\b(?:expect(?:\.\w+)?|assert(?:\.\w+){0,2})\s*\(/g)?.length ?? 0), 0);
}

function assertionViolations(path: string, { added, removed }: FilePatch): string[] {
  const before = assertionCount(removed);
  const after = assertionCount(added);
  if (after >= before) return [];
  const first = removed.find((line) => assertionCount([line]) > 0);
  return [`${path}:${first?.line}: fewer assertions (${before} removed, ${after} added)`];
}

const NUMBER = String.raw`(Infinity|\d[\d_]*(?:e\d+)?(?:\s*\*\s*\d[\d_]*)*)`;
const TIMEOUT_PATTERNS = [
  new RegExp(String.raw`timeout(?:_?ms)?["']?\s*[:=]\s*${NUMBER}`, 'i'),
  new RegExp(String.raw`\.timeout\s*\(\s*${NUMBER}`, 'i'),
];
// The trailing argument of test(name, fn, 30_000).
const TRAILING_TIMEOUT = new RegExp(String.raw`^\s*\}\s*,\s*${NUMBER}\s*\)`);

function timeouts(path: string, lines: Line[]): { line: number; value: number }[] {
  const patterns = TEST_FILE.test(path) ? [...TIMEOUT_PATTERNS, TRAILING_TIMEOUT] : TIMEOUT_PATTERNS;
  return lines.flatMap(({ line, text }) =>
    patterns.flatMap((pattern) => {
      const raw = pattern.exec(text)?.[1];
      if (raw === undefined) return [];
      const value = raw.split('*').reduce((product, factor) => product * Number(factor.replaceAll('_', '').trim()), 1);
      return [{ line, value }];
    }),
  );
}

function timeoutViolations(path: string, { added, removed }: FilePatch): string[] {
  const old = timeouts(path, removed).map((t) => t.value);
  // A test that had no timeout ran under the default, so adding one counts as raising it.
  const fallback = TEST_FILE.test(path) ? 0 : Infinity;
  const limit = old.length > 0 ? Math.max(...old) : fallback;
  return timeouts(path, added)
    .filter((t) => t.value > limit)
    .map((t) => `${path}:${t.line}: raised timeout`);
}

function violationsFor(input: {
  patch: string;
  files: DiffFile[];
  contract: FixContract;
  protectedPaths: string[];
}): string[] {
  const { patch, files, contract, protectedPaths } = input;
  if (files.length === 0 || patch.trim() === '') return ['empty diff'];
  const parsed = parsePatch(patch);
  const paths = new Set([...files.map((file) => file.path), ...parsed.keys()]);
  const found = [...paths].flatMap((path) => pathViolations(path, contract, protectedPaths));
  for (const file of files) {
    const lines = parsed.get(file.path);
    if ((lines?.added.length ?? 0) < file.added || (lines?.removed.length ?? 0) < file.removed) {
      found.push(`${file.path}: diff could not be read in full`);
    }
  }
  for (const [path, lines] of parsed) {
    found.push(...bannedViolations(path, lines.added), ...assertionViolations(path, lines), ...timeoutViolations(path, lines));
  }
  return found;
}

export function checkDiff(input: {
  patch: string;
  files: DiffFile[];
  contract: FixContract;
  protectedPaths: string[];
}): GateResult {
  try {
    const found = violationsFor(input);
    if (found.length === 0) return { name: 'guard', status: 'pass', detail: 'no violations' };
    return { name: 'guard', status: 'fail', detail: found.join('; ') };
  } catch (error) {
    return { name: 'guard', status: 'fail', detail: `fail closed: ${String(error)}` };
  }
}
