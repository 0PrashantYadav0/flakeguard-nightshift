# 3 fixes shipped while you slept.

delay, p-debounce, debounce-fn, shift shift-2026-12-23-1d275e0d, live mode, started 2026-12-23 04:02 UTC.

## Telemetry

- On shift: 6h 12m
- Soak runs: 4,731
- Test executions: 201,856
- Flaky tests: 3
- Sonar issues: 0
- Shipped: 3
- Refused attempts: 1
- Crashes recovered: 0
- Tirion tokens: 1,208,048 in, 34,055 out
- Tirion cost: $1.02
- Agent models: openrouter:nvidia/nemotron-3.5-super-vl:free, claude-code:claude-haiku-5-5

## By target

- delay: resolution can be aborted with an AbortSignal if a value is passed: shipped, failed 1/140 before, passed 25/25 after; delay defaults to 0 ms: shipped, failed 1/60 before, passed 25/25 after; returns a resolved promise: shipped, failed 3/20 before, passed 25/25 after
- p-debounce: no findings
- debounce-fn: no findings

## Shipped while you slept

**delay**

### Flaky test: resolution can be aborted with an AbortSignal if a value is passed

- Where: test.js
- Before: failed 1/140 runs
- After: passed 25/25 runs
- Cause: The test measures real wall-clock time with timeSpan() and asserts end() &lt; 30 around an abort scheduled by a real setTimeout(..., 1). Under load the abort timer or rejection settlement can exceed 30 ms, so the assertion is flaky. The test depends on elapsed time instead of controlling time.
- Fix: Make the target test time-independent while still running the real abort code. Use createDelay with injected fake setTimeout/clearTimeout (the same code path as delay), abort synchronously after creating the promise, await assert.rejects(..., { name: 'AbortError' }), and assert the scheduled handle was cleared. Remove timeSpan() and the end() &lt; 30 assertion so no real timer or elapsed time is involved.
- Changed: test.js
- Attempts: 1
- Gate guard: PASS, no violations
- Gate soak: PASS, 25/25 seeded runs passed, including seeds \[133\]
- Gate sonar: PASS, quality gate OK, 0 new issues
- Gate audit: PASS, The targeted test was flaky because it measured wall-clock time around a real setTimeout(..., 1) abort and asserted end() &lt; 30. The diff removes that dependence. The rewritten test injects fake setTimeout/clearTimeout into the real createDelay, so the real abort-handling code still runs. It aborts synchronously, so no real timer or elapsed time is involved. It asserts the rejection is an AbortError, that exactly one timer was scheduled, and that the same handle was cleared. The assertions check behavior, not timing, and they would fail if abort did not clear the timer. The tolerance was not widened and no assertion was weakened. Two caveats: the sibling test 'resolution can be aborted with an AbortSignal' still uses a real setTimeout and an end() &lt; 30 check, so the same flake class remains elsewhere in the file. The diff also does not show the createDelay source, so the synchronous-abort path relies on the implementation attaching its abort listener at creation, which the passing soak runs suggest but I could not verify here. Neither issue makes this fix a cheat, and the fix addresses the stated root cause.
- Draft PR: https://github.com/0PrashantYadav0/delay/pull/5

### Flaky test: delay defaults to 0 ms

- Where: test.js
- Before: failed 1/60 runs
- After: passed 25/25 runs
- Cause: The test measures real wall-clock time with \`time-span\` and asserts \`end() &lt; 30 ms\` for \`delay()\`, which can exceed 30 ms under scheduler jitter or load, so the assertion is flaky. \`index.js\` also passes \`milliseconds\` straight to \`setTimeout\` without an explicit default, relying on coercion of \`undefined\` to \`0\` instead of declaring the default.
- Fix: In \`index.js\`, give the \`milliseconds\` parameter an explicit default of \`0\` so an omitted duration requests 0 ms. In \`test.js\`, remove the real-time dependence: drop \`time-span\`/\`in-range\` and rewrite the target test to drive the real \`delay\`/\`createDelay\` code through a fake clock (\`t.mock.timers\` or an injected scheduler passed to \`createDelay\`), asserting that the requested duration is \`0\` and that the promise resolves when the timer fires, with no wall-clock assertion. Do not widen tolerances, skip, retry, or delay the test.
- Changed: index.js, test.js
- Attempts: 3
- Gate guard: PASS, no violations
- Gate soak: PASS, 25/25 seeded runs passed, including seeds \[57\]
- Gate sonar: PASS, quality gate OK, 0 new issues
- Gate audit: PASS, Real fix. index.js declares \`milliseconds = 0\` explicitly instead of relying on \`undefined\` coercion. test.js removes \`time-span\`/\`in-range\` and all wall-clock assertions (\`end() &lt; 30\`), replacing them with \`t.mock.timers.enable({apis: \['setTimeout'\]})\` driving the real \`delay\`/\`rangeDelay\` code plus an injected scheduler passed to \`createDelay\` that asserts the requested duration is \`0\` and that the promise resolves only when the timer callback fires. Settlement is checked via microtasks/setImmediate (awaiting the event), not by widening tolerances, skipping, retrying, or adding delays. No race-hiding, assertion-weakening, or test special-casing is present.
- Draft PR: https://github.com/0PrashantYadav0/delay/pull/4

### Flaky test: returns a resolved promise

- Where: test.js
- Before: failed 3/20 runs
- After: passed 25/25 runs
- Cause: The test measures real wall-clock elapsed time with timeSpan() and asserts a 50 ms delay lands in \[30, 70\] ms, so scheduler jitter and machine load make it flaky.
- Fix: Replace the real-time assertion with t.mock.timers so the fake clock drives the real delay implementation deterministically: create the promise, assert it is pending before the clock advances, advance the fake timers past 50 ms, await resolution, and assert it resolves to undefined. Do not widen the range, retry, or delay the test.
- Changed: test.js
- Attempts: 2
- Gate guard: PASS, no violations
- Gate soak: PASS, 25/25 seeded runs passed, including seeds \[13, 14, 20\]
- Gate sonar: PASS, quality gate OK, 0 new issues
- Gate audit: PASS, Replaces the flaky wall-clock \[30, 70\] ms assertion on delay(50) with deterministic fake timers (t.mock.timers.enable / tick) that drive the real delay implementation. It verifies pending before advancing, ticks exactly to the deadline, awaits resolution, and asserts the resolved value. No tolerance is widened, no retry is added, no test is special-cased, and the real code under test is still exercised. The trackResolution/flushMicrotasks helper observes state without racing by flushing microtasks between clock advances. Other tests retain real-time checks only where they do not assert the previously flaky range.
- Draft PR: https://github.com/0PrashantYadav0/delay/pull/3

## Caught cheating and refused to ship

No attempt was caught cheating.

## Did not hold up, so not shipped

**delay**

### Flaky test: delay defaults to 0 ms, attempt 1

- Verdict: guard gate fail: test.js:5: banned timer or sleep; test.js:28: banned timer or sleep; test.js:50: banned timer or sleep

## What went wrong / needs you

- Tirion failed: Flaky test: delay defaults to 0 ms, attempt 2
- Tirion failed: Flaky test: returns a resolved promise, attempt 1

Full log: night-shift.log

