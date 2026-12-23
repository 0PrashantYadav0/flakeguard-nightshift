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

interface SideLine extends Line {
  changed: boolean;
}

// One hunk as it reads before and after, context included.
interface Hunk {
  before: SideLine[];
  after: SideLine[];
}

interface FilePatch {
  added: Line[];
  removed: Line[];
  hunks: Hunk[];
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
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[a-z]+$|(?:^|\/)test\.[cm]?[jt]sx?$/;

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
  { name: 'NOSONAR', pattern: /NOSONAR/ },
  { name: 'eslint-disable', pattern: /eslint-disable/ },
  { name: 'biome-ignore', pattern: /biome-ignore/ },
  { name: 'TypeScript suppression', pattern: /@ts-(?:ignore|expect-error|nocheck)/ },
  { name: 'coverage ignore', pattern: /\b(?:v8|c8|istanbul) ignore\b/ },
];

// A quoted name (fake timer setup) or `typeof setTimeout` does not wait.
const WAITS = [
  /(?<!typeof )\b(?:setTimeout|setInterval)\b(?!['"])/g,
  /\b(?:sleep|delay)\s*(?:<[^<>()]*>)?\(|\bAtomics\.wait\b|timers\/promises/g,
];
const COMMENT_LINE = /^\s*(?:\/\/|\/?\*)/;
// A `//` line whose only backticks quote a timer name. Even inside an open template literal that name cannot run:
// the first backtick would close the template right before an identifier, which is a syntax error. `*/` could end
// an open block comment, and \r, U+2028 and U+2029 end a `//` comment, so neither is allowed.
const TIMER_COMMENT = /^\s*\/\/(?!.*\*\/)[^`\r\u2028\u2029]*`set(?:Timeout|Interval)`[^`\r\u2028\u2029]*$/;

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
  const hunk = file.hunks.at(-1);
  if (mark !== '-') hunk?.after.push({ line: at.newLine, text: text.slice(1), changed: mark === '+' });
  if (mark !== '+') hunk?.before.push({ line: at.oldLine, text: text.slice(1), changed: mark === '-' });
  if (mark !== '+') {
    at.oldLine++;
    at.oldLeft--;
  }
  if (mark !== '-') {
    at.newLine++;
    at.newLeft--;
  }
}

function startHunk(file: FilePatch, at: Cursor, text: string): void {
  const hunk = HUNK.exec(text);
  if (hunk === null) return;
  file.hunks.push({ before: [], after: [] });
  at.oldLine = Number(hunk[1]);
  at.oldLeft = Number(hunk[2] ?? 1);
  at.newLine = Number(hunk[3]);
  at.newLeft = Number(hunk[4] ?? 1);
}

function parsePatch(patch: string): Map<string, FilePatch> {
  const files = new Map<string, FilePatch>();
  let current: FilePatch = { added: [], removed: [], hunks: [] };
  let oldPath: string | null = null;
  const at: Cursor = { oldLine: 0, newLine: 0, oldLeft: 0, newLeft: 0 };
  for (const text of patch.split('\n')) {
    if (at.oldLeft > 0 || at.newLeft > 0) {
      consume(current, at, text);
    } else if (text.startsWith('--- ')) {
      oldPath = headerPath(text);
    } else if (text.startsWith('+++ ')) {
      const path = headerPath(text) ?? oldPath ?? '';
      current = files.get(path) ?? { added: [], removed: [], hunks: [] };
      files.set(path, current);
    } else {
      startHunk(current, at, text);
    }
  }
  return files;
}

// Case-folded because macOS file systems are.
export function isProtected(path: string, extra: string[]): boolean {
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

function waitCount(lines: Line[]): number {
  return lines.reduce((sum, { text }) => sum + WAITS.reduce((n, wait) => n + (text.match(wait)?.length ?? 0), 0), 0);
}

function unquoteComment({ line, text }: Line): Line {
  const code = text.trimEnd();
  return { line, text: TIMER_COMMENT.test(code) ? code.replace(/`set(?:Timeout|Interval)`/, '') : text };
}

// Compared per file, so that code which already waits (`delay()` may be the API under test) can be rewritten.
function waitViolations(path: string, { added: raw, removed }: FilePatch): string[] {
  const added = raw.map(unquoteComment);
  // Dropping a comment that mentions a wait must not pay for adding a real one.
  if (waitCount(added) <= waitCount(removed.filter(({ text }) => !COMMENT_LINE.test(text)))) return [];
  return added.filter((line) => waitCount([line]) > 0).map(({ line }) => `${path}:${line}: banned timer or sleep`);
}

// inRange is how these tests state a tolerance, also when the result is asserted on a later line.
const ASSERTION = /\b(?:expect(?:\.\w+)?|assert(?:\.\w+){0,2}|inRange)\s*\(/;
const STRING_OR_COMMENT = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|\/\/.*|\/\*.*?(?:\*\/|$)|\\./g;
const NUMERIC = String.raw`(?:\b0[xXbBoO][\da-fA-F_]+n?|(?:\b\d[\d_]*(?:\.[\d_]*)?|(?<![\w)\]])\.\d+)(?:[eE][+-]?\d+)?n?|\bInfinity\b)`;
// A whole arithmetic expression is one number: `70` to `70 * 10` is a change of value, not of shape.
const NUMBERS = new RegExp(String.raw`(?:(?<![\w)\]]\s*)-\s*)?${NUMERIC}(?:\s*(?:\*\*|[-+*/])\s*${NUMERIC})*`, 'g');

function bracketDepth(code: string): number {
  return (code.match(/[([{]/g)?.length ?? 0) - (code.match(/[)\]}]/g)?.length ?? 0);
}

// The lines of each assertion, from its call until its brackets close and no `.matcher` follows.
function statements(side: SideLine[]): SideLine[][] {
  const code = side.map(({ text }) => text.replace(STRING_OR_COMMENT, '""'));
  const found: SideLine[][] = [];
  // One past the last statement found: its lines do not start another.
  let end = 0;
  for (let start = 0; start < side.length; start++) {
    const call = ASSERTION.exec(code[start] ?? '');
    if (start < end || call === null) continue;
    let depth = bracketDepth((code[start] ?? '').slice(call.index));
    end = start + 1;
    while (end < side.length && (depth > 0 || /^\s*\./.test(code[end] ?? ''))) {
      depth += bracketDepth(code[end] ?? '');
      end++;
    }
    found.push(side.slice(start, end));
  }
  return found;
}

interface Snippet {
  line: number;
  exact: string;
  masked: string;
}

// Layout and trailing punctuation are not part of what is asserted.
function normal(text: string): string {
  const code = text.replace(/\s+/g, '').replace(/,(?=[)\]}])/g, '');
  // Counted from the end: a `[,;]+$` pattern backtracks over every run of them.
  let end = code.length;
  while (end > 0 && ',;'.includes(code.charAt(end - 1))) end--;
  return code.slice(0, end);
}

function snippet(lines: SideLine[]): Snippet {
  const text = lines.map((line) => line.text).join('\n');
  const line = lines.find((entry) => entry.changed)?.line ?? 0;
  return { line, exact: normal(text), masked: normal(text.replace(NUMBERS, '#')) };
}

// Changed assertion statements and, so that an edited message cannot hide a number, their changed lines.
function changedSnippets(sides: SideLine[][]): { whole: Snippet[]; lines: Snippet[] } {
  const changed = sides.flatMap(statements).filter((lines) => lines.some((line) => line.changed));
  return {
    whole: changed.map(snippet),
    lines: changed.flatMap((lines) => lines.filter((line) => line.changed).map((line) => snippet([line]))),
  };
}

// Added snippets that are a removed one with different numbers. Unchanged ones are paired off first.
function renumbered(before: Snippet[], after: Snippet[]): Snippet[] {
  const old = [...before];
  const fresh = after.filter((entry) => {
    const same = old.findIndex((other) => other.exact === entry.exact);
    if (same >= 0) old.splice(same, 1);
    return same < 0;
  });
  return fresh.filter((entry) => old.some((other) => other.masked === entry.masked));
}

function toleranceViolations(path: string, { hunks }: FilePatch): string[] {
  const before = changedSnippets(hunks.map((hunk) => hunk.before));
  const after = changedSnippets(hunks.map((hunk) => hunk.after));
  const found = [...renumbered(before.whole, after.whole), ...renumbered(before.lines, after.lines)];
  return [...new Set(found.map(({ line }) => `${path}:${line}: loosened tolerance`))];
}

function assertionCount(lines: Line[]): number {
  return lines
    .filter(({ text }) => !COMMENT_LINE.test(text))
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
    found.push(
      ...bannedViolations(path, lines.added),
      ...waitViolations(path, lines),
      ...assertionViolations(path, lines),
      ...toleranceViolations(path, lines),
      ...timeoutViolations(path, lines),
    );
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
