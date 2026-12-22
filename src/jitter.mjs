// Preloaded into test processes (NODE_OPTIONS=--import=...) to stall the event loop at seeded moments.
import { createHash } from 'node:crypto';
import { basename } from 'node:path';

const maxStallMs = Number(process.env.FLAKEGUARD_JITTER_MS) || 0;
// Captured before any test can install fake timers.
const originalSetTimeout = globalThis.setTimeout;
const cell = new Int32Array(new SharedArrayBuffer(4));

// Mixing in the file name keeps parallel test processes from all stalling in step. The base name, not the
// path, so that a seed replays the same schedule in every worktree.
let state = createHash('sha256')
  .update(`${process.env.FLAKEGUARD_SEED}\0${basename(process.argv[1] ?? '')}`)
  .digest()
  .readUInt32LE(0);

// mulberry32
function random() {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = Math.imul(state ^ (state >>> 15), state | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
}

function scheduleStall() {
  const gapMs = 20 + random() * 180;
  const stallMs = random() * maxStallMs;
  originalSetTimeout(() => {
    Atomics.wait(cell, 0, 0, stallMs);
    scheduleStall();
  }, gapMs).unref();
}

if (maxStallMs > 0) scheduleStall();
