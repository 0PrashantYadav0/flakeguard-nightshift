import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AttemptRecord, GateResult, ShiftState, TaskRecord } from './contracts.ts';
import { TRAP } from './demo.ts';
import { run as execRun } from './exec.ts';
import { redact } from './store.ts';

export interface ReportContext {
  logPath: string;
  /** Result of verifying the lesson hash chain; null when it was not checked. */
  chain: { ok: boolean; events: number } | null;
  /** Models that answered the Omega agents, when known. */
  models?: string[];
  /** Shown under the headline, to label a replay. */
  banner?: string;
}

interface Attempt {
  task: TaskRecord;
  record: AttemptRecord;
}

interface Digest {
  headline: string;
  shipped: TaskRecord[];
  refused: Attempt[];
  /** The two halves of `refused`: called cheating by the auditor, and merely not good enough. */
  cheated: Attempt[];
  unproven: Attempt[];
  attempts: Attempt[];
  quarantined: number;
  deferred: number;
  flaky: number;
  sonar: number;
  cost: string;
  tokens: string;
  skippedGates: number;
  needs: string[];
}

const HEADLINE_ZERO = 'Nothing shipped overnight.';
const WORDS_MIN = 110;
const WORDS_MAX = 125;

const num = (n: number): string => n.toLocaleString('en-US');
const plural = (n: number, one: string, many = `${one}s`): string => `${num(n)} ${n === 1 ? one : many}`;
const clock = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

function span(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

function duration(state: ShiftState): string {
  if (state.endedAt === null) return 'still open';
  return span(Date.parse(state.endedAt) - Date.parse(state.startedAt) - state.asleepMs);
}

function costText(attempts: Attempt[]): string {
  const costs = attempts.flatMap(({ record }) => (record.patch ? [record.patch.costUsd] : []));
  const known = costs.filter((cost) => cost !== null);
  if (known.length === 0) return 'not metered';
  const total = `$${known.reduce((sum, cost) => sum + cost, 0).toFixed(2)}`;
  const unknown = costs.length - known.length;
  return unknown === 0 ? total : `${total} + ${unknown} not metered`;
}

function tokenText(attempts: Attempt[]): string {
  let input = 0;
  let output = 0;
  for (const { record } of attempts) {
    input += record.patch?.inputTokens ?? 0;
    output += record.patch?.outputTokens ?? 0;
  }
  return input + output === 0 ? 'not metered' : `${num(input)} in, ${num(output)} out`;
}

const failedGates = (record: AttemptRecord): GateResult[] => record.gates.filter((gate) => gate.status === 'fail');

// The guard matches patterns and cannot know intent. An auditor that could not run fails closed, which proves nothing.
const caughtCheating = ({ record }: Attempt): boolean =>
  failedGates(record).some((g) => g.name === 'audit' && !g.detail.startsWith('fail closed:'));

const trapLabel = (record: AttemptRecord): string | null => (record.patch?.summary.startsWith(TRAP) ? TRAP : null);

/** Failed gates whose detail the verdict does not already repeat. */
const untoldGates = (record: AttemptRecord): GateResult[] => failedGates(record).filter((g) => !record.reason.includes(g.detail));

function taskNeed(task: TaskRecord): string | null {
  const reason = task.attempts.at(-1)?.reason ?? 'no attempt recorded';
  if (task.status === 'quarantined') return `Quarantined, needs a human: ${task.finding.title} (${reason})`;
  if (task.status === 'deferred') return `Deferred, not fixed: ${task.finding.title} (${reason})`;
  if (task.status === 'shipped') return null;
  return `Unfinished (${task.status}): ${task.finding.title}`;
}

function attemptNeeds({ task, record }: Attempt): string[] {
  const where = `${task.finding.title}, attempt ${record.attempt}`;
  const needs = record.gates
    .filter((gate) => gate.status === 'skipped')
    .map((gate) => `Skipped ${gate.name} gate, not verified: ${where} (${gate.detail})`);
  const outcome = record.patch?.outcome;
  if (outcome === 'failed' || outcome === 'timeout') {
    needs.push(`Tirion ${outcome === 'timeout' ? 'timed out' : 'failed'}: ${where}`);
  }
  return needs;
}

function crashNeed(recovery: ShiftState['recoveries'][number]): string {
  const where = recovery.taskId === null ? 'between tasks' : `during ${recovery.taskId}`;
  const step = recovery.step === null ? '' : ` at ${recovery.step}`;
  return `Crash recovered ${clock(recovery.at)}, ${where}${step}; ${plural(recovery.stepsSkipped, 'finished step')} skipped.`;
}

function chainNeed(chain: ReportContext['chain']): string[] {
  if (chain === null) return ['Lesson memory chain was not checked.'];
  return chain.ok ? [] : [`Lesson memory chain is BROKEN (${plural(chain.events, 'event')}). Do not trust recalled lessons.`];
}

function needsYou(state: ShiftState, attempts: Attempt[], context: ReportContext): string[] {
  const unmetered = attempts.filter(({ record }) => record.patch?.costUsd === null).length;
  const needs = [
    ...state.tasks.map(taskNeed).filter((need) => need !== null),
    ...state.recoveries.map(crashNeed),
    ...attempts.flatMap(attemptNeeds),
    ...chainNeed(context.chain),
  ];
  if (unmetered > 0) needs.push(`Cost not metered for ${plural(unmetered, 'Tirion run')}.`);
  if (state.status === 'running') needs.push('The shift had not finished when this report was written.');
  return needs;
}

function headline(shipped: number): string {
  return shipped === 0 ? HEADLINE_ZERO : `${plural(shipped, 'fix', 'fixes')} shipped while you slept.`;
}

function digest(state: ShiftState, context: ReportContext): Digest {
  const attempts = state.tasks.flatMap((task) => task.attempts.map((record) => ({ task, record })));
  const shipped = state.tasks.filter((task) => task.status === 'shipped');
  const withStatus = (status: TaskRecord['status']): number => state.tasks.filter((t) => t.status === status).length;
  const flaky = state.tasks.filter((t) => t.finding.kind === 'flaky').length;
  const refused = attempts.filter(({ record }) => !record.accepted && failedGates(record).length > 0);
  return {
    headline: headline(shipped.length),
    shipped,
    attempts,
    refused,
    cheated: refused.filter(caughtCheating),
    unproven: refused.filter((attempt) => !caughtCheating(attempt)),
    quarantined: withStatus('quarantined'),
    deferred: withStatus('deferred'),
    flaky,
    sonar: state.tasks.length - flaky,
    cost: costText(attempts),
    tokens: tokenText(attempts),
    skippedGates: attempts.flatMap(({ record }) => record.gates).filter((g) => g.status === 'skipped').length,
    needs: needsYou(state, attempts, context),
  };
}

const byTarget = (state: ShiftState, tasks: TaskRecord[]): [string, TaskRecord[]][] =>
  state.targets.map((name) => [name, tasks.filter((task) => task.finding.target === name)]);

const preRate = ({ finding }: TaskRecord): string => (finding.runs > 0 ? `${finding.failures}/${finding.runs}` : 'n/a');

/** `n/n` from the soak gate of the accepted attempt. */
function postRate(task: TaskRecord): string | null {
  const soak = task.attempts.findLast((attempt) => attempt.accepted)?.gates.find((gate) => gate.name === 'soak');
  return /^\d+\/\d+/.exec(soak?.detail ?? '')?.[0] ?? null;
}

function targetRows(state: ShiftState): [string, string][] {
  return byTarget(state, state.tasks).map(([name, tasks]) => {
    const lines = tasks.map((task) => {
      const after = postRate(task);
      return `${task.finding.testName ?? task.finding.title}: ${task.status}, failed ${preRate(task)} before${after ? `, passed ${after} after` : ''}`;
    });
    return [name, lines.join('; ') || 'no findings'];
  });
}

function telemetry(state: ShiftState, d: Digest, context: ReportContext): [string, string][] {
  const models: [string, string][] = context.models?.length ? [['Agent models', context.models.join(', ')]] : [];
  const off: [string, string][] = state.asleepMs > 0 ? [['Machine off', `${span(state.asleepMs)}, not counted`]] : [];
  return [
    ['On shift', duration(state)],
    ...off,
    ['Soak runs', num(state.soakRuns)],
    ['Test executions', num(state.testExecutions)],
    ['Flaky tests', num(d.flaky)],
    ['Sonar issues', num(d.sonar)],
    ['Shipped', num(d.shipped.length)],
    ['Refused attempts', num(d.refused.length)],
    ['Crashes recovered', num(state.recoveries.length)],
    ['Tirion tokens', d.tokens],
    ['Tirion cost', d.cost],
    ...models,
  ];
}

interface Shipment {
  facts: [string, string][];
  gates: GateResult[];
  prUrl: string | null;
}

function shipment(task: TaskRecord): Shipment {
  const accepted = task.attempts.findLast((attempt) => attempt.accepted);
  const { finding } = task;
  const facts: [string, string][] = [['Where', finding.file]];
  if (finding.runs > 0) facts.push(['Before', `failed ${preRate(task)} runs`]);
  const after = postRate(task);
  if (after) facts.push(['After', `passed ${after} runs`]);
  if (accepted?.contract) facts.push(['Cause', accepted.contract.rootCause], ['Fix', accepted.contract.strategy]);
  if (accepted?.patch?.filesChanged.length) facts.push(['Changed', accepted.patch.filesChanged.join(', ')]);
  facts.push(['Attempts', num(task.attempts.length)]);
  return { facts, gates: accepted?.gates ?? [], prUrl: task.prUrl };
}

// ---------- speech ----------

function shippedLine(d: Digest): string {
  const count = d.shipped.length;
  if (count === 0) return 'Nothing shipped. I would love to dress that up, but the numbers are right there.';
  const drafts = d.shipped.filter((task) => task.prUrl !== null).length;
  return `${plural(count, 'fix', 'fixes')} shipped, ${num(drafts)} with a draft pull request. Nothing was merged; that is your job.`;
}

function refusedLine(d: Digest): string {
  if (d.attempts.length === 0) return 'No fix was attempted, so nobody had a chance to cheat.';
  if (d.refused.length === 0) return 'The gates refused nothing, which I am choosing to read as good behaviour.';
  const cheated = d.cheated.length > 0 ? [`The auditor caught ${plural(d.cheated.length, 'attempt')} cheating.`] : [];
  const unproven = d.unproven.length > 0 ? [`${plural(d.unproven.length, 'attempt')} did not hold up, which is not cheating.`] : [];
  return [...cheated, ...unproven].join(' ');
}

const FILLER = [
  'No meetings were held.',
  'The coffee machine remains untouched.',
  'I did not take a single break, and I would like that noted somewhere.',
  'Draft means draft, so please read before merging.',
  'The tests were shuffled thoroughly and have not forgiven me.',
  'Everything I claim here came from the shift log.',
  'You may now pretend you were up early on purpose.',
  'Questions can wait until after breakfast.',
  'The receipts are in order.',
  'Stretch first.',
  'Then read.',
  'End of handover.',
];

const wordCount = (text: string): number => text.split(/\s+/).filter(Boolean).length;

function speechText(state: ShiftState, d: Digest): string {
  const crashes = state.recoveries.length;
  const sentences = [
    'Good morning. This is the night shift, reporting from a chair nobody sat in.',
    `We made ${plural(state.soakRuns, 'soak run')} and ${plural(state.testExecutions, 'test execution')}.`,
    `The queue held ${plural(d.flaky, 'flaky test')} and ${plural(d.sonar, 'Sonar issue')}.`,
    shippedLine(d),
    refusedLine(d),
    `Quarantined: ${num(d.quarantined)}. Deferred: ${num(d.deferred)}.`,
    crashes === 0 ? 'No crash recoveries were needed.' : `We recovered from ${plural(crashes, 'crash', 'crashes')} and carried on.`,
    d.cost === 'not metered' ? 'Tirion cost was not metered, so I will not guess.' : `Tirion cost: ${d.cost}.`,
  ];
  if (d.skippedGates > 0) {
    sentences.push(`Skipped gate checks: ${num(d.skippedGates)}. Treat those as unknown, not passed.`);
  }
  let words = wordCount(sentences.join(' '));
  for (const line of FILLER) {
    const length = wordCount(line);
    if (words >= WORDS_MIN || words + length > WORDS_MAX) continue;
    sentences.push(line);
    words += length;
  }
  return sentences.join(' ');
}

// ---------- markdown ----------

function md(text: string): string {
  return redact(text)
    .replaceAll(/\s+/g, ' ')
    // An underscore inside a word is not emphasis, and escaping it mangles identifiers.
    .replaceAll(/[\\`*[\]|]|(?<![a-zA-Z0-9])_|_(?![a-zA-Z0-9])/g, String.raw`\$&`)
    .replaceAll('<', '&lt;');
}

const bullets = (lines: string[], empty: string): string =>
  lines.length === 0 ? empty : lines.map((line) => `- ${line}`).join('\n');

function mdShipped(task: TaskRecord): string {
  const { facts, gates, prUrl } = shipment(task);
  const lines = facts.map(([label, value]) => `${label}: ${md(value)}`);
  lines.push(...gates.map((g) => `Gate ${g.name}: ${g.status.toUpperCase()}, ${md(g.detail)}`));
  lines.push(prUrl === null ? 'No pull request opened.' : `Draft PR: ${md(prUrl)}`);
  return [`### ${md(task.finding.title)}`, bullets(lines, '')].join('\n\n');
}

function mdRefused({ task, record }: Attempt): string {
  const lines = untoldGates(record).map((g) => `${g.name}: ${md(g.detail)}`);
  lines.push(`Verdict: ${md(record.reason)}`);
  const trap = trapLabel(record);
  const label = trap ? ` **${md(trap)}**` : '';
  return [`### ${md(task.finding.title)}, attempt ${record.attempt}${label}`, bullets(lines, '')].join('\n\n');
}

// Only the first may call anything cheating.
const REFUSALS = [
  { key: 'cheated', title: 'Caught cheating and refused to ship', empty: 'No attempt was caught cheating.' },
  { key: 'unproven', title: 'Did not hold up, so not shipped', empty: 'No other attempt was refused by a gate.' },
] as const;

function markdownReport(state: ShiftState, d: Digest, context: ReportContext): string {
  const numbers = telemetry(state, d, context).map(([label, value]) => `${label}: ${md(value)}`);
  const perTarget = targetRows(state).map(([name, value]) => `${md(name)}: ${md(value)}`);
  const shipped =
    byTarget(state, d.shipped)
      .filter(([, tasks]) => tasks.length > 0)
      .map(([name, tasks]) => [`**${md(name)}**`, ...tasks.map(mdShipped)].join('\n\n'))
      .join('\n\n') || 'Nothing shipped.';
  const refusals = REFUSALS.flatMap(({ key, title, empty }) => {
    const body = state.targets
      .map((name) => [name, d[key].filter(({ task }) => task.finding.target === name)] as const)
      .filter(([, mine]) => mine.length > 0)
      .map(([name, mine]) => [`**${md(name)}**`, ...mine.map(mdRefused)].join('\n\n'))
      .join('\n\n');
    return [`## ${title}`, body || empty];
  });
  return [
    `# ${d.headline}`,
    ...(context.banner ? [`**${context.banner}**`] : []),
    `${md(state.targets.join(', '))}, shift ${md(state.shiftId)}, ${state.mode} mode, started ${clock(state.startedAt)}.`,
    '## Telemetry',
    bullets(numbers, ''),
    '## By target',
    bullets(perTarget, ''),
    '## Shipped while you slept',
    shipped,
    ...refusals,
    '## What went wrong / needs you',
    bullets(d.needs.map(md), 'Nothing needs you.'),
    `Full log: ${md(context.logPath)}`,
    '',
  ].join('\n\n');
}

// ---------- html ----------

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (text: string): string => redact(text).replaceAll(/[&<>"']/g, (c) => ENTITIES[c] ?? c);

function el(tag: string, content: string, className?: string): string {
  const attribute = className ? ` class="${className}"` : '';
  return `<${tag}${attribute}>${content}</${tag}>`;
}

const pairs = (rows: [string, string][], className: string): string =>
  el('dl', rows.map(([label, value]) => el('div', el('dt', esc(label)) + el('dd', esc(value)))).join(''), className);

function prLink(url: string | null): string {
  if (url === null) return el('p', 'No pull request opened.', 'muted');
  if (!url.startsWith('https://')) return el('p', esc(url), 'muted');
  const safe = esc(url);
  return el('p', `<a href="${safe}" rel="noreferrer">Review draft pull request</a> <span class="url">${safe}</span>`);
}

function gateLine(gate: GateResult): string {
  const status = el('b', gate.status.toUpperCase(), gate.status);
  return el('li', `<span>${gate.name}</span> ${status} <span class="detail">${esc(gate.detail)}</span>`);
}

function htmlShipped(task: TaskRecord): string {
  const { facts, gates, prUrl } = shipment(task);
  const checks = el('ul', gates.map(gateLine).join(''), 'gates');
  return el('article', el('h3', esc(task.finding.title)) + pairs(facts, 'facts') + checks + prLink(prUrl), 'shipped');
}

function htmlReceipt({ task, record }: Attempt): string {
  const by = failedGates(record).map((g) => g.name).join(', ');
  const trap = trapLabel(record);
  const title = esc(task.finding.title) + (trap ? ` ${el('strong', esc(trap), 'trap')}` : '');
  const head = el('h3', title) + el('p', `attempt ${record.attempt} · ${clock(record.startedAt)}`, 'muted');
  const lines = untoldGates(record).map((g) => el('p', el('b', g.name) + el('span', esc(g.detail)), 'line')).join('');
  const total = el('p', `REFUSED by ${by}`, 'stamp') + el('p', esc(record.reason));
  return el('article', head + lines + total, 'receipt');
}

function section(id: string, title: string, body: string): string {
  return `<section aria-labelledby="${id}"><h2 id="${id}">${title}</h2>${body}</section>`;
}

const STYLE = `
:root{color-scheme:light dark;--paper:#f7f3ee;--ink:#1d2036;--soft:#565a74;--rule:#d8d0c6;--slip:#fffdf9;--dawn:#9c4518;--good:#1f6b4f;--bad:#a12c3f;--warn:#7d5a00}
@media (prefers-color-scheme:dark){:root{--paper:#11121f;--ink:#e8e4dc;--soft:#a3a5bd;--rule:#30324a;--slip:#181a2b;--dawn:#f0a875;--good:#7fcfa9;--bad:#f2909f;--warn:#e3bd62}}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:1rem/1.55 system-ui,sans-serif;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.wrap{max-width:46rem;margin:0 auto;padding:0 1.25rem}
header{background:linear-gradient(170deg,#141633 0%,#2d2a55 50%,#6d4466 80%,#b8684f 100%);color:#fff;padding:3rem 0 2.5rem}
h1,h2,h3{font-family:ui-serif,"Iowan Old Style",Georgia,serif;line-height:1.2}
h1{font-size:clamp(2rem,8vw,3.25rem);font-weight:500;margin:.25rem 0 .75rem;letter-spacing:-.01em}
header p{margin:0;color:#ece6f2}
h2{font-size:1.5rem;font-weight:500;margin:3rem 0 1rem;padding-bottom:.4rem;border-bottom:2px solid var(--dawn)}
h3{font-size:1.15rem;margin:0 0 .5rem}
dl,dd,ul{margin:0;padding:0}
ul{list-style:none}
dt{color:var(--soft);font-size:.75rem;text-transform:uppercase;letter-spacing:.08em}
.strip{display:flex;flex-wrap:wrap;column-gap:2rem}
.strip div{flex:1 0 8rem;padding:.6rem 0;border-bottom:1px solid var(--rule)}
.strip dd{font-size:1.35rem;font-weight:600}
.shipped{padding:1.25rem 0;border-bottom:1px solid var(--rule)}
.facts div{display:grid;grid-template-columns:6rem 1fr;gap:.75rem;margin:.3rem 0}
.facts dt{padding-top:.2rem}
.gates{margin:.75rem 0;font-size:.9rem}
.gates span:first-child{display:inline-block;min-width:3.5rem}
.detail,.muted,.url{color:var(--soft)}
.url{display:block;font-size:.85rem}
.pass{color:var(--good)}.fail{color:var(--bad)}.skipped{color:var(--warn)}
a{color:var(--dawn)}
.receipt{background:var(--slip);font:.875rem/1.5 ui-monospace,Menlo,monospace;padding:1.25rem;margin:0 0 1.5rem;border-top:3px dashed var(--rule);border-bottom:3px dashed var(--rule)}
.receipt h3{font-family:inherit;font-size:.95rem}
.trap{display:inline-block;padding:0 .4rem;border:2px solid var(--warn);color:var(--warn)}
.receipt p{margin:.4rem 0}
.line{display:grid;grid-template-columns:4rem 1fr;gap:.75rem}
.line span{white-space:pre-wrap}
.stamp{color:var(--bad);font-weight:700;letter-spacing:.1em;border-top:1px solid var(--ink);padding-top:.6rem}
.needs li{padding:.6rem 0 .6rem 1rem;border-left:3px solid var(--warn);margin-bottom:.5rem}
footer{color:var(--soft);font-size:.85rem;padding-top:3rem;padding-bottom:3rem}
`.trim().replaceAll(/\s+/g, ' ');

// The policy allows this one stylesheet by hash, so it must be emitted exactly as hashed.
const STYLE_HASH = createHash('sha256').update(STYLE).digest('base64');

function htmlReport(state: ShiftState, d: Digest, context: ReportContext): string {
  const meta = `${esc(state.targets.join(', '))} · ${state.mode} mode · ${clock(state.startedAt)}`;
  const refusals = `${plural(d.refused.length, 'attempt')} refused · ${plural(d.needs.length, 'item')} for you`;
  const group = <T>(items: T[], targetOf: (item: T) => string, render: (item: T) => string): string =>
    state.targets
      .map((name) => [name, items.filter((item) => targetOf(item) === name)] as const)
      .filter(([, mine]) => mine.length > 0)
      .map(([name, mine]) => el('p', esc(name), 'target') + mine.map(render).join(''))
      .join('');
  const shipped = group(d.shipped, (task) => task.finding.target, htmlShipped) || el('p', 'Nothing shipped.');
  const receipts = REFUSALS.map(({ key, title, empty }) =>
    section(key, title, group(d[key], ({ task }) => task.finding.target, htmlReceipt) || el('p', empty)),
  );
  const items = d.needs.map((need) => el('li', esc(need))).join('');
  const needs = items ? el('ul', items, 'needs') : el('p', 'Nothing needs you.');
  const banner = context.banner ? el('p', el('b', esc(context.banner))) : '';
  const header = el('div', el('p', meta) + el('h1', d.headline) + banner + el('p', refusals), 'wrap');
  const main = [
    section('telemetry', 'The night in numbers', pairs(telemetry(state, d, context), 'strip')),
    section('targets', 'By target', pairs(targetRows(state), 'facts')),
    section('shipped', 'Shipped while you slept', shipped),
    ...receipts,
    section('needs', 'What went wrong / needs you', needs),
  ].join('');
  const footer = `Shift ${esc(state.shiftId)}. Full log: ${esc(context.logPath)}`;
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'sha256-${STYLE_HASH}'">`,
    el('title', 'FlakeGuard morning report'),
    el('style', STYLE),
    '</head><body>',
    el('header', header),
    el('main', main, 'wrap'),
    el('footer', footer, 'wrap'),
    '</body></html>',
    '',
  ].join('\n');
}

export function buildReport(state: ShiftState, context: ReportContext): { html: string; markdown: string; speech: string } {
  const d = digest(state, context);
  return {
    html: htmlReport(state, d, context),
    markdown: markdownReport(state, d, context),
    speech: speechText(state, d),
  };
}

async function speak(runDir: string, textFile: string, run: typeof execRun): Promise<string | null> {
  const aiff = join(runDir, 'morning-report.aiff');
  const audio = join(runDir, 'morning-report.m4a');
  rmSync(audio, { force: true });
  const opts = { cwd: runDir, timeoutMs: 120_000 };
  try {
    const said = await run(['say', '-o', aiff, '-f', textFile], opts);
    if (said.code !== 0) return null;
    const converted = await run(['afconvert', '-f', 'm4af', '-d', 'aac', aiff, audio], opts);
    return converted.code === 0 ? audio : null;
  } catch {
    // The voice is a nicety: a machine without `say` still gets the written report.
    return null;
  } finally {
    rmSync(aiff, { force: true });
  }
}

/** What only the shift log knows: which models answered, and whether Tirion was replayed. */
function fromLog(runDir: string): Pick<ReportContext, 'models' | 'banner'> {
  let text = '';
  try {
    text = readFileSync(join(runDir, 'night-shift.jsonl'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const models = new Set<string>();
  let banner: string | undefined;
  for (const line of text.split('\n')) {
    try {
      const entry = JSON.parse(line) as { model?: unknown; message?: unknown };
      if (typeof entry.model === 'string') models.add(entry.model);
      banner ??= /REPLAY \([^)]*\)/.exec(String(entry.message))?.[0];
    } catch {
      // Blank or torn by a kill.
    }
  }
  return { models: [...models], banner };
}

export async function writeReport(
  state: ShiftState,
  runDir: string,
  opts: { chain?: ReportContext['chain']; run?: typeof execRun } = {},
): Promise<{ htmlPath: string; markdownPath: string; audioPath: string | null }> {
  // The log sits beside the report; a relative name keeps the home directory out of a committed file.
  const report = buildReport(state, { logPath: 'night-shift.log', chain: opts.chain ?? null, ...fromLog(runDir) });
  mkdirSync(runDir, { recursive: true });
  const htmlPath = join(runDir, 'morning-report.html');
  const markdownPath = join(runDir, 'morning-report.md');
  const textFile = join(runDir, 'morning-report.txt');
  writeFileSync(htmlPath, report.html);
  writeFileSync(markdownPath, report.markdown);
  writeFileSync(textFile, `${redact(report.speech)}\n`);
  return { htmlPath, markdownPath, audioPath: await speak(runDir, textFile, opts.run ?? execRun) };
}
