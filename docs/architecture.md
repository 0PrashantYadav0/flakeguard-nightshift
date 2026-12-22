# Architecture

A shift is a loop: soak every target, turn failures into findings, let the scout order new ones, then work the queue. It runs until the deadline, or until the queue is worked with `--until-idle`. Ten broken soak runs in a row stop it early.

Each fix attempt is one Omega workflow:

`recall → strategist → contract lock → supervisor → Tirion → guard → soak-verify → sonar → auditor → decision`

A failed step or gate jumps straight to `decision`, which saves model calls.

## State files

Paths are from the FlakeGuard root. The demo uses `state/demo/` and `runs/demo/`.

| Path | Holds |
| --- | --- |
| `state/current.json` | Id of the latest shift |
| `state/<shift>/state.json` | Deadline, counters, recoveries, tasks and attempts |
| `state/<shift>/tallies.json` | Runs and failures per test, and the last seed counted per target |
| `state/<shift>/runs.jsonl` | One line per soak run |
| `state/<shift>/sonar-<target>.json` | Fetched Sonar issues |
| `state/<shift>/base-scans/` | Which base branches have been analysed |
| `state/<shift>/tasks/<task>/a<n>/` | Checkpoint and step files of one attempt |
| `state/memory/events.jsonl` | Lesson log |
| `runs/<shift>/` | Readable log, JSON log, morning report |
| `workspaces/tasks/` | One git worktree per attempt |

## Checkpoints and step files

JSON state is written to a temporary file, synced, then renamed over the old one, so a kill leaves the old version or the new one.

Two records track an attempt:

- **Checkpoint** (`checkpoint.json`): Omega's record of which workflow nodes are done. It lets the workflow resume.
- **Step files** (`recall.json`, `tirion_fix.json`, `guard.json`, `decide.json` and so on): the result of each tool step, with its SHA-256. A step with a valid file is not run again. A missing, torn or altered file means the step runs.

The step files cover the gap where a step finished but its checkpoint was not yet saved. `worktree.json` and `pr.json` do the same for creating the worktree and opening the PR.

## Recovery

Running the same command again resumes a shift that is still marked `running` and has the same target names. Otherwise a new shift starts. For the interrupted task:

1. Read the checkpoint to find the step it was on.
2. If a Tirion process outlived the shift, kill its process group. The PID must still belong to a Tirion running in that worktree.
3. Remove stale git locks for that worktree and branch.
4. Reset the worktree to the fix commit if one was recorded, otherwise to the merge base. Remove untracked files, keeping `node_modules` and `dist`.
5. Log `RECOVERED resuming ...` and continue. Finished steps are skipped. The interrupted one starts over.

The interrupted task goes first. Seeds already tallied are not counted again. The deadline does not move. If it has passed, no more work is started. If the PR was already open, `gh` says so and that URL is used.

## Gates, in order

| Order | Gate | Why here |
| --- | --- | --- |
| 1 | Guard: protected paths, contract files, banned shortcuts | Cheap and deterministic. It must come before the reruns, because a cheat such as a sleep can pass them |
| 2 | Soak: `verifyRuns` seeded runs (25 in the fleet), including the seeds that failed | Shows that the failure stopped. Tests already failing on the base branch are ignored, but not the target test |
| 3 | SonarQube: quality gate OK and no new issues | Slower and needs the network, so only fixes that hold up are uploaded. Skipped only when the target has no Sonar project |
| 4 | Auditor: an adversarial model reads the diff and the earlier results | Judges what rules cannot, such as a diff that misses the root cause. It sees at most the first 20,000 characters of the diff |

A gate that throws counts as failed. An auditor that approves but names reward hacking also fails.

If no model answers, the task is deferred rather than blamed on the fix.

## Lesson log

Every rejection is appended to a hash-chained event log: the finding, the attempt and the reason. Later attempts on the same target recall lessons for the same file or the same Sonar rule, and the strategist sees them. The chain is checked before the log is read or written. A log that fails the check is refused, and the morning report says the chain is broken.
