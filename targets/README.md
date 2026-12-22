# The fleet

`fleet.json` lists the repositories a full night works on:

| Name | What it does | Fork |
| --- | --- | --- |
| `delay` | Delays a promise for a set time | `0PrashantYadav0/delay` |
| `p-debounce` | Debounces promise-returning functions | `0PrashantYadav0/p-debounce` |
| `debounce-fn` | Debounces a function | `0PrashantYadav0/debounce-fn` |

## Why these three

They are small libraries about timing, the usual source of flaky tests. Their tests run with `node:test` from a single `test.js`, which FlakeGuard supports and which is quick to run many times.

## Forks only

All three are forks. Pushes go to the fork, and draft pull requests are opened inside the fork. **Nothing is opened upstream.**

## Setup

From the FlakeGuard root, clone each fork into `workspaces/targets/<name>` and install its dependencies:

```sh
for name in delay p-debounce debounce-fn; do
  git clone "https://github.com/0PrashantYadav0/$name.git" "workspaces/targets/$name"
  (cd "workspaces/targets/$name" && npm install)
done
```

To use your own forks, change the clone URLs, `prRepo` and `sonar` in `fleet.json`.

Leave each checkout on `main`. Attempts run in separate worktrees, which link to the checkout's `node_modules`.

Every target has a Sonar project in `fleet.json`, so a shift needs `SONAR_TOKEN`. Without it, fixes are refused at the Sonar gate.

Then run:

```sh
npm run nightshift -- --target targets/fleet.json
```
