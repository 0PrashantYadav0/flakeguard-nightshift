# Feedback

Notes from building and running FlakeGuard, 22 December 2026. Versions: Tirion 0.6.0, Omega 1.9.

## Tirion

**What worked**

- Headless sessions with `--format result-json` are easy to build on. The result carries the outcome, files, tokens, cost and session id, so FlakeGuard can treat Tirion as one step of a workflow.
- Exit codes separate a refusal, a timeout and "try again later" (75). That let us write a retry rule without parsing prose.
- `--access workspace` held. A session that wanted `npm install` was refused network access and said so, instead of failing in a confusing way.
- It fixed races at the cause. On the demo target it moved a listener ahead of the dispatch and made a shared cache per instance, with no sleeps.
- It pushed back when a spec was wrong. Asked to put every audit refusal under "caught cheating", it kept gates that could not run out of that list, because a gate that errors proves nothing.

**What got in the way**

- We found the provider profile had to be set with `TIRION_BUILD_PROVIDER_PROFILE` in headless mode.
- Sessions that each own half of a change end as "stopped early, check still fails", because the project only type checks once both halves are merged. A way to say "these errors belong to someone else" would help parallel work.
- After `kill -9` of the parent, the Tirion process keeps running and editing. That is reasonable, but a documented pid file or a `--die-with-parent` flag would save every orchestrator from writing its own cleanup.

## Omega

**What worked**

- Checkpoint and resume in the workflow runner is the reason `kill -9` is survivable. A resumed run continues at the interrupted node.
- Agents are plain data, so a scripted model can stand in for the keyless demo without touching the workflow.
- The hash-chained event log in the memory package gave us a tamper-evident lesson log for free.

**What got in the way**

- The docs name the packages `@omega/*`, and the published ones are `@future-agi/omega-*`. Installing a scope you do not own by following the docs is a supply chain risk.
- A typed output becomes a strict JSON schema plus `require_parameters` on OpenRouter. Free models without strict schema support then fail with a 404 that does not mention schemas. Falling back to JSON mode, or naming the cause, would help.
- A checkpoint is saved after the step has run, so a crash between the two runs the step twice. We keep a result file per step to close that gap. An example of this in the docs would be useful.

## SonarQube

**What worked**

- The quality gate on a pull request is a clear yes or no, which is what an unattended crew needs. All six fixes of the first shift had to pass it before a draft opened.
- It found seven issues in our own code on the first scan. Tirion fixed them from the rule names and line numbers alone.
- Projects, analyses and gate results are all reachable through the web API, so the whole flow runs without the browser.

**What got in the way**

- One poll of `api/ce/task` answered HTTP 502 in the middle of a shift. We fail closed, so a good fix was turned down and had to be made again. Retrying a gateway error on that call is now on our list. A note in the docs that callers should do so would help.
- Two scanners started at the same time on one machine left a broken JRE in `~/.sonar/cache`, and later scans failed until it was removed. A lock around that download would prevent it.
