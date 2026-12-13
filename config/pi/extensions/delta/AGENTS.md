# Working on the Delta extension

Read [`SPEC.md`](SPEC.md) before changing anything here. It says what the
extension must do, in which order its priorities apply, and what it can't do.
Its "Keeping this current" section is binding: a change to behaviour changes
`SPEC.md` in the same commit.

## Clean-room rule

This extension was written without looking at Delta's own Claude Code plugin,
which is licensed under AGPL-3.0. Keep it that way:

- Don't read anything under `~/.claude/plugins/`.
- Don't fetch or read `github.com/zed-industries/delta-claude`.
- Give this rule to any agent you delegate work on this folder to.

Delta's public documentation (<https://delta.dev/docs>) and the `delta`
tool's own `--help` output are fine to use.

## Where things are

| File                    | What it holds                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------ |
| `index.ts`              | Wiring only: pi events in, calls to the controller out.                                    |
| `session.ts`            | The controller for one session: connecting, the thread, sending, sharing, pausing, status. |
| `session-types.ts`      | The controller's public types: what it needs from pi, its options, timings and reports.    |
| `connection.ts`         | Rules over a session's state: whether it may send, what it shows, whether exit waits.      |
| `reconnect.ts`          | When the session may connect again: its deadline, its retry timer and its failed tries.    |
| `role.ts`               | What differs between a session's controller and a subagent's, asked wherever they differ.  |
| `role-session.ts`       | That difference for a pi session's own controller.                                         |
| `role-subagent.ts`      | That difference for a recorded subagent's controller: its child thread and its setup.      |
| `reply.ts`              | Recording the model's reply: streaming it while it is written, then the finished message.  |
| `footer.ts`             | The footer's text, from a plain description of the session's state.                        |
| `share.ts`              | `/delta share` and `/delta unshare`, and what they report, with or without a thread.       |
| `store.ts`              | A session's state file and journal.                                                        |
| `lock.ts`               | The session lock: which pi process owns a session.                                         |
| `files.ts`              | Writing files in the state directory.                                                      |
| `housekeeping.ts`       | Across sessions: stopping leftover processes, finding leftover subagents, old journals.    |
| `sender.ts`             | The `delta thread append` process and its receipts.                                        |
| `watch.ts`, `inbox.ts`  | Watching the thread, and turning other people's activity into context.                     |
| `file-sync.ts`          | Starting, restarting and stopping the mount for the session, and saying when it is off.    |
| `mount.ts`, `git.ts`    | Syncing the checkout's files.                                                              |
| `capture.ts`            | Telling Delta which tool call made an edit.                                                |
| `records.ts`            | Turning pi messages into Delta records.                                                    |
| `subagents.ts`          | Recording subagents as child threads.                                                      |
| `subagent-link.ts`      | A session's side of its subagents' recording: what their controllers may read and ask.     |
| `cli.ts`                | Running `delta`: its commands, and stopping the one-shot ones at their time limits.        |
| `delta-output.ts`       | Reading what `delta` prints, including its errors.                                         |
| `processes.ts`          | Long-lived children, stopping a process with whatever it started, and timers.              |
| `stopping.ts`           | Senders, watches and mounts a session has let go of and is still stopping.                 |
| `config.ts`             | Settings from `delta.json`, each documented where it is defined.                           |
| `slash.ts`, `render.ts` | The `/delta` command and the block that shows others' activity.                            |
| `diagnostics.ts`        | The diagnostic log of what the extension did (S12.5-S12.8), in a file and on pi's bus.     |
| `test/`                 | Tests, and `fake-delta.mjs`, a stand-in for the `delta` tool.                              |
| `gate/`                 | The merge gate: what a change must pass before it is merged. Not yours to change.          |

Nothing here imports from the rest of `extensions/`.

## What Delta does

`test/fake-delta.mjs` is the stand-in the tests run against, and it is the
only record in this repository of how `delta` behaves: receipts, the turn
protocol, child threads, captures. Change it only to match what Delta has
been seen to do, and say in the commit how that was seen.

A test makes the stand-in fail or lag with switches, as in
`fake.script({offline: true})`. `test/switches.ts` defines them all and says
of each what Delta behaviour it stands for, or that this isn't recorded. Add
a switch there before the stand-in reads it: the stand-in exits on one that
isn't defined.

The notes from probing Delta itself are in the project's notes folder, as
`research/delta-cli-contract.md` and `research/pi-extension-api-for-delta.md`
(see `~/.agents/project-notes.md` for where that folder is). Read them
before changing how the extension talks to `delta`, when they are available.

## Checks

From `config/pi`:

```sh
npm run check   # tsc, then tsc again for this folder alone
npm test        # the tests in test/, against the stand-in
biome check extensions/delta README.md
```

All three are clean before a commit. A test that fails once and passes when
run again is a finding: find the cause before moving on.

Node runs the tests by removing the type annotations from each file, without
compiling it. So this folder can use only TypeScript that leaves working
JavaScript once the types are removed: no `enum`, no `namespace` holding
values, and no constructor parameter that declares a field
(`constructor(private x: T)`). The folder's `tsconfig.json` turns on
`erasableSyntaxOnly`, which makes the type check, and an editor, report any
of these.

Each test's title ends with the requirement or limit of `SPEC.md` that it
checks, such as `(S6.5)` or `(S6.5, L15.1)`, and a new test says which one it
checks. Only a test of something no requirement covers, such as parsing the
`/delta` arguments, has none. The files in `test/` are grouped by what they
check, following the specification's sections: `activation` (3 and 4);
`recording`, `stream` and `file-sync` (5); `offline`, `crash-recovery`,
`rerecord`, `others-turns`, `others-turns-paused`, `others-turns-resume`
and `exit` (6); `other-people` (7); `sharing`, `sharing-before-thread`
and `unshare` (8); `pause` and `pause-sending` (9); `attribution` and
`attribution-end` (10);
`subagent-before-mode`, `subagent-refused-prompt`, `subagent-recording`,
`subagent-registry`, `subagent-runs`, `subagent-tool-calls`,
`subagent-leftovers` and `subagent-session-thread` (11);
`footer`, `diagnostics-content`, `diagnostics-session` and
`diagnostics-entries` (12);
`processes`, `processes-stopping`, `processes-lookup` and
`processes-shutdown` (13); `out-of-scope` (14).
`config`, `connection`, `diagnostics`, `records`, `reconnect`, `store`,
`lock`, `housekeeping`, `inbox`, `mount`, `render`, `slash` and `index` test
the module of that name, whichever sections it serves. A requirement can have
tests in more than one file, so search `test/` for its ID.

## The merge gate

A change is merged only after [`gate/gate.mjs`](gate/gate.mjs) passes it.
[`gate/README.md`](gate/README.md) lists what it checks and who may change
it.

- Don't change anything under `gate/` unless you are the integrator that
  file describes. A pull request that touches it is rejected. If a check is
  wrong for your work, or the work needs a file its contract doesn't allow,
  say so when you hand the work back.
- Before handing work back, commit it and run the gate on it yourself, with
  the number of the issue you were given:

  ```sh
  node config/pi/extensions/delta/gate/gate.mjs check --ref HEAD --issue 9
  ```

  It takes a few minutes and exits 0 when no check failed. Fix what it
  reports in the code, not by changing an existing test: a changed test file
  is read line by line before it is accepted.

## Running against Delta itself

The tests never reach Delta. Checking against the service uses a real
account and real model requests, so do it only when asked, and then:

- Run pi only in throwaway clones, never in a real checkout. A clone syncs
  only if its `.delta/settings.json` opts in.
- Keep every thread private, unless the check is about sharing; then make it
  private again in the same step and confirm it with `delta thread status`.
- Stop only processes you started, by process ID.
- Make `delta` fail with a script in front of it on `PATH` for the one pi
  process under test, not by stopping the Delta app or signing out.
- Update `SPEC.md` section 17 with what was and wasn't checked.
