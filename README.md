# FlakeGuard

[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=0PrashantYadav0_flakeguard-nightshift&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=0PrashantYadav0_flakeguard-nightshift)

Flaky tests often get "fixed" with a retry or a longer sleep, and the bug stays. FlakeGuard runs overnight, finds flaky tests by running the suite many times, has Tirion fix the cause, and refuses to open a pull request for a fix that cheats.

Built for the WeMakeDevs Night Shift hackathon. Built with Tirion, run on Omega, gated by SonarQube.

**[Watch the demo video](https://youtu.be/U58wohzbXYY)** (2 min 20 s)

## Try it in two minutes, no keys

You need Node 22.18 or newer and git.

```sh
npm ci
npm run demo
```

The demo soaks a small order service in `fixtures/demo-target`, which has flaky tests. It copies it to `workspaces/demo-target`, works through what it finds, and writes a morning report under `runs/demo/<shift id>/`. It opens no pull request and does not use SonarQube. The four Omega agents are scripted stand-ins here, including the auditor.

**Without Tirion, the demo does not write fixes. It replays recorded patches** from `fixtures/demo-patches`, and each log line and the report are labelled `REPLAY (recorded patch, not a live Tirion run)`. One of the recorded patches is a trap that we wrote by hand: it makes a test wait longer instead of fixing the race, passes every rerun, and shows the auditor refusing it. The others are what Tirion wrote on a live run. If `tirion auth status` succeeds, the demo runs Tirion for real. To force the replay:

```sh
npm run demo -- --replay
```

### Kill it mid-fix

Start it:

```sh
npm run demo -- --replay
```

When a line says `soak-verify started on ...` (a fix is being rerun 25 times), run this in a second terminal:

```sh
pkill -9 -f 'src/cli.ts demo'
```

Then run the same `npm run demo` command again. Look for this line:

```
recovered  RECOVERED resuming <task id> at soak_verify; 6 finished steps skipped, <n> stale locks removed, <n> dirty files reset [REPLAY (recorded patch, not a live Tirion run)]
```

It starts with a timestamp. The step name and count depend on where you killed it.

## How a night works

```mermaid
flowchart TD
  soak[Soak: run the suites many times, shuffled and jittered] --> scout[Scout: order the queue]
  scout --> strategist[Strategist: root cause and allowed files]
  strategist --> supervisor[Supervisor: brief the engineer]
  supervisor --> tirion[Tirion: edit a git worktree]
  tirion --> guard{Gate 1: guard reads the diff}
  guard --> verify{Gate 2: soak reruns}
  verify --> sonar{Gate 3: SonarQube}
  sonar --> auditor{Gate 4: Auditor agent}
  auditor --> pr[Draft pull request]
  guard -- fail --> lesson[Refuse and record a lesson]
  verify -- fail --> lesson
  sonar -- fail --> lesson
  auditor -- fail --> lesson
  lesson -. next attempt .-> strategist
```

The four Omega agents are Scout, Strategist, Supervisor and Auditor. Tirion is the coding agent they hand the fix to. The soak, the guard and SonarQube are ordinary code, not agents.

| Agent | Job | Hands to |
| --- | --- | --- |
| Scout | Orders the findings by value and how tractable they look | Strategist, one finding at a time |
| Strategist | Names the root cause, a strategy and 1 to 4 files the fix may touch | Supervisor |
| Supervisor | Turns that contract into a brief that calls out past traps | Tirion |
| Auditor | Reads the diff and the earlier gate results, and assumes it may be cheating | Draft PR, or refusal |

A refused finding is retried up to `maxAttempts`, then quarantined for a human.

## What stops it doing harm

- **Drafts only.** It runs `gh pr create --draft`. It never merges.
- **Forks only.** It pushes to the target's `origin` and opens the PR against `prRepo` from the config. Every entry in `targets/fleet.json` is a fork. The code does not check this for you, so point both at a fork.
- **Scrubbed child environment.** Test runs, Tirion and other child processes get only `PATH`, `HOME`, `LANG`, `TERM`, `TMPDIR`, `SHELL`, `USER`, `NODE_ENV` and what that one step needs. They get an empty `gh` config, except the step that pushes and opens the PR. This is not a sandbox: `HOME` is passed through.
- **Fail-closed gates.** A gate that errors counts as failed. If a target has a Sonar project and the Sonar gate cannot run, the fix is refused.
- **Protected paths.** A fix may only touch the files in its contract. Package files and lockfiles, test, lint and Sonar configuration, anything under a path starting with `.git`, and the target's `protectedPaths` are always refused.
- **Banned shortcuts.** The guard refuses a diff that skips or narrows tests, adds retries, adds sleeps or timers, raises a timeout, loosens a number in an assertion, removes assertions, or adds a suppression comment such as `NOSONAR`, `eslint-disable` or `@ts-ignore`. It matches text patterns, so the reruns and the auditor stand behind it.

## What happens on kill -9

State is written to disk as the shift runs. Run the same command again and FlakeGuard:

1. resumes the unfinished shift, with its original deadline;
2. stops a Tirion process left running by the dead shift;
3. removes stale git locks and resets the task worktree to the last good commit;
4. skips the steps that finished, and runs the interrupted one again from its start.

See [docs/architecture.md](docs/architecture.md).

## Run it on your own repo

You need a git checkout of your fork, on its base branch, with dependencies installed. You also need `tirion` on your `PATH`, an OpenRouter key, and `gh` logged in if you want pull requests.

Write a config file inside this checkout (`--target` refuses one outside it). It holds one object, or an array of them (see `targets/fleet.json`). All fields are required.

| Field | Meaning |
| --- | --- |
| `name` | Unique id: lowercase letters, digits, hyphens |
| `path` | The checkout, relative to the config file |
| `baseBranch` | Branch to fix from and open PRs against |
| `prRepo` | `owner/repo` of your fork, or `null` to leave fixes on local branches |
| `setup` | Commands, as argument arrays, run in each new worktree (which has no `node_modules`) |
| `runner` | `node` or `vitest` |
| `testDirs` | Directories to run tests from, relative to the repo |
| `testFiles` | Test file globs for the `node` runner, relative to each `testDir` |
| `protectedPaths` | Extra files or folders a fix may not touch |
| `sonar` | `{ "organization", "projectKey" }` on SonarQube Cloud, or `null` |
| `jitterMs` | Longest random event loop stall added during soaks |
| `iterationsPerCycle` | Soak runs per cycle |
| `verifyRuns` | Reruns a fix must pass |
| `maxAttempts` | Attempts before quarantine |

Set the environment, or copy `.env.example` to `.env`:

| Variable | Meaning |
| --- | --- |
| `OPENROUTER_API_KEY` | Key for the Omega agents, and for Tirion on the `openrouter` profile |
| `SONAR_TOKEN` | SonarQube Cloud token. Required for any target with `sonar` set: without it those fixes are refused |
| `FLAKEGUARD_MODELS` | Comma separated `vendor:model` list for the agents, tried in order. Defaults to three free OpenRouter models. `claude-code:<model>` (for example `claude-code:claude-haiku-5-5`) asks the local Claude Code CLI instead, using its own login |
| `FLAKEGUARD_TIRION_MODEL` | Model Tirion uses. Default `z-ai/glm-5.3:free` |
| `FLAKEGUARD_TIRION_PROFILE` | Tirion provider profile. Default `openrouter` |

Start a shift:

```sh
npm run nightshift -- --target targets/your-config.json --hours 6.2
```

This keeps a Mac awake and starts the shift again if its process dies. `--hours` defaults to 6.2. `--until-idle` stops once the queue has been worked. `node src/cli.ts status` shows the current shift. `npm run report` rewrites its report. Logs and the report are in `runs/<shift id>/`.

With SonarQube set up, a shift also queues up to 20 reliability and security issues per project. It uploads the base branch and each proposed fix for analysis, using `npx @sonar/scan`.

## Results of the recorded shifts

<!-- RESULTS -->
Two live shifts ran on forks of three open source packages: `delay`, `p-debounce` and `debounce-fn`. Together they found 9 flaky tests and opened a draft pull request for each. Nothing was merged and nothing was sent upstream.

| | Shift 1 | Shift 2 |
| --- | --- | --- |
| Started (IST) | 22 December, 20:38 | 23 December, 09:32 |
| Worked | 5 h 28 min, then the battery died | 6 h 12 min, unattended |
| Suite runs | 3,167 | 4,731 |
| Test executions | 135,049 | 201,856 |
| New fixes | 6 | 3 |
| Tirion cost | $3.13 | $1.02 |
| Evidence | [report](runs/shift-2026-12-22-718a4ff8/morning-report.md), [log](runs/shift-2026-12-22-718a4ff8/night-shift.log) | [report](runs/shift-2026-12-23-1d275e0d/morning-report.md), [log](runs/shift-2026-12-23-1d275e0d/night-shift.log) |

How often each test failed on the unfixed base branch over both shifts, and where its fix is:

| Test | Failed | Shift | Draft PR |
| --- | --- | --- | --- |
| `wait` and `maxWait` are the same | 343 of 2,632 | 1 | [debounce-fn #1](https://github.com/0PrashantYadav0/debounce-fn/pull/1) |
| `maxWait` uses the latest arguments and `this` | 168 of 2,632 | 1 | [debounce-fn #2](https://github.com/0PrashantYadav0/debounce-fn/pull/2) |
| calling the debounced function from inside the input function | 87 of 2,632 | 1 | [debounce-fn #3](https://github.com/0PrashantYadav0/debounce-fn/pull/3) |
| resolution can be aborted with an AbortSignal | 19 of 2,633 | 1 | [delay #1](https://github.com/0PrashantYadav0/delay/pull/1) |
| returns a promise that is resolved in a random range of time | 93 of 2,633 | 1 | [delay #2](https://github.com/0PrashantYadav0/delay/pull/2) |
| returns a resolved promise | 380 of 2,633 | 2 | [delay #3](https://github.com/0PrashantYadav0/delay/pull/3) |
| delay defaults to 0 ms | 26 of 2,633 | 2 | [delay #4](https://github.com/0PrashantYadav0/delay/pull/4) |
| resolution can be aborted with an AbortSignal if a value is passed | 21 of 2,633 | 2 | [delay #5](https://github.com/0PrashantYadav0/delay/pull/5) |
| multiple calls | 1,004 of 2,632 | 1 | [p-debounce #2](https://github.com/0PrashantYadav0/p-debounce/pull/2) |

All nine fixes passed the diff guard, 25 more runs, the SonarQube gate and the auditor.

**Shift 1 is not the six-hour run.** The laptop ran out of power at 02:06 and slept until 09:14, which is the gap in its log. Shift 2 is a fresh run with no gap.

What the shifts taught us:

- The first report counted the time asleep as time on shift. A shift now notices when the machine was off, logs it, and moves its deadline by as much.
- Two good `delay` fixes were turned down in shift 1 because the type check picked up FlakeGuard's own `tsconfig.json`. With that corrected, shift 2 fixed both tests.
- In each shift the guard refused one honest fake-clock fix: once over an import from `node:timers/promises`, once over a comment that named `setTimeout`. The report called that cheating, and it was not. The guard now allows such a comment, still refuses the import, and only the auditor can call something cheating.
- Neither shift caught a real cheat. The one in the demo is planted, and labelled as planted. The demo's auditor is a scripted stand-in, so we also gave the planted patch to the live auditor: it refused it three times out of three, twice on the Claude model and once on the free one.
- The five `delay` pull requests touch some of the same tests. After one is merged, the others need a rebase or can be closed.

We regenerated both reports from the saved state after correcting the first and third points. The logs are as the shifts wrote them.
<!-- /RESULTS -->

## How it was built

Tirion is the main tool. It wrote the code, the tests and most of these docs in headless `tirion --prompt` sessions, running Claude Sonnet 5.6, and it writes every fix during a shift.

Other tools used:

- **Claude Code** planned the work, wrote the prompts, reviewed, ran the tests, merged, and made a few small edits itself: contract fields, a macOS process-group fix, the replay wiring, and the results and feedback notes. It also put the demo video together.
- **Omega** runs the four agents. They ran free OpenRouter models first, with a small Claude model through Claude Code as backup.
- **SonarQube Cloud** is the gate, for this repo and for every fix.
- **ElevenLabs** speaks the narration of the demo video, and **HyperFrames** renders it.

## Limits

- Only `node:test` and vitest projects.
- Soaks run one test command at a time. There is no parallel soaking, so a night covers a limited number of runs.
- A test must both pass and fail during soaking to count as flaky. One that always fails is not picked up.
- A clean soak is evidence, not proof. If a test still fails with probability p on each run, it passes all 25 verification runs with probability (1 - p)^25, taking runs as independent:

  | Failure rate per run | Chance of 25 clean runs |
  | --- | --- |
  | 10% | 7% |
  | 5% | 28% |
  | 2% | 60% |
  | 1% | 78% |

  To catch a 1% flake with 95% confidence takes about 300 runs. FlakeGuard includes the seeds that failed before, which helps, but a seed does not fix timing exactly. Review every draft.
- The spoken report uses `say` and `afconvert`, so it is made on macOS only. Elsewhere you get the written report.
