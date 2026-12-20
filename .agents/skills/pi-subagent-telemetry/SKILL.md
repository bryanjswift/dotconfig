---
name: pi-subagent-telemetry
description: Keep packages/subagent-telemetry matching @grafana/agento11y-pi, so subagents' OpenTelemetry metrics add up with pi's own. Use when updating @grafana/agento11y-pi, pi or @nicknisi/pi-subagents; when subagent metrics in Grafana are missing or differ from the parent session's; or when changing subagent-telemetry, the packages/shared/src/agento11y-*.ts files it sends through, or the dispatch context it reads.
---

# Keeping subagent telemetry matched to agento11y-pi

`@grafana/agento11y-pi` records pi's OpenTelemetry metrics from the events of
the session it's loaded into. Subagents from `@nicknisi/pi-subagents` run as
separate sessions in the same process without it, so
`packages/subagent-telemetry/src/index.ts` records their metrics instead.
It sends them through `packages/shared/src/agento11y-settings.ts`,
`agento11y-tags.ts` and `agento11y-pipeline.ts`, which copy how agento11y-pi
reads its settings, works out its tags and builds its resource, scope and
exporter, and which any extension depending on `@dotconfig/shared` can use to send metrics of
its own to the same place. A change to those files can change what every
extension that uses them sends, which is why the replay check under Checking is
run after one.
`packages/subagents/src/index.ts` runs each `dispatch` call inside
`packages/shared/src/dispatch-context.ts`, which tells each child the
task that started it.

Paths are relative to the repository root.

## Derive from agento11y-pi as installed

The current `subagent-telemetry` and `packages/shared/src/agento11y-*.ts` were written
against the agento11y-pi version their header comments name. Treat them as
one past answer, possibly stale, never as the reference. The
reference is what the installed agento11y-pi does now: read its code and work
out, from first principles, every metric it records, and when, how and with
what. Then make the extension meet the objectives below for that behaviour,
restructuring or rewriting them as freely as the new behaviour calls for. Their
comments should describe the result: each file's header comment names the
agento11y-pi version it was matched against, and the doc comments on its
exports say what they do. What each file copies:

- `packages/shared/src/agento11y-settings.ts`: where settings are read from and their
  precedence, local mode, and when metrics are exported at all (objective 4).
- `packages/shared/src/agento11y-tags.ts`: the `agento11y.tag.*` attributes and when they are
  worked out (objective 1).
- `packages/shared/src/agento11y-pipeline.ts`: the resource, scope, export interval and the
  agent name and version attributes (objectives 1 and 4). Its
  `requestTimeoutMs` option is this repository's, which
  `delta-telemetry` relies on: keep it, and when it isn't given, build
  the exporter as agento11y-pi does.
- `packages/subagent-telemetry/src/index.ts`: the metric names, units, buckets and attributes,
  and the error categories (objective 1), and everything about subagents
  (objectives 2, 3, 5 and 6).

## Objectives

These are the specification. Every one holds after your change.

1. **Subagent usage is pi usage.** For a model call or tool call a child
   makes, the child's points are indistinguishable from the points
   agento11y-pi would record for the same call in the parent session, apart
   from the `pi.subagent.*` attributes. Same metric names, units,
   descriptions and bucket boundaries; same attribute keys and the same
   values for them (operation names, token types, error types and
   categories, model and provider, agent name and version, and every tag
   agento11y-pi attaches, resolved at the same moment it resolves them); same
   resource and instrumentation scope, so queries over pi's metrics include
   the children's. When agento11y-pi records a metric the extension doesn't,
   add it for children.
2. **Subagent attributes.** Every child point carries `pi.subagent.origin`:
   `dispatch` when the child matched a task of the `dispatch` call that
   started it, `other` otherwise (inline `&` tasks, `/again`, resumed runs).
   A matched child adds `pi.subagent.profile` when its task named a profile,
   and `pi.subagent.background`. `pi.subagent.worktree` reflects whether the
   child actually runs in a pi-subagents worktree, since a profile can turn
   one on without the task saying so. Metrics carry only attributes with a
   small, fixed set of values: a task's label, a tool call's id and similar
   per-call text belong on spans if anywhere, because each distinct value is
   a new series.
3. **Run metric.** `pi.subagent.run.duration` records one point per child
   run, with `pi.subagent.run.outcome` of `completed`, `error` or `aborted`,
   and bucket boundaries that span runs of seconds to an hour.
4. **Same destination, same conditions.** The extension exports exactly when
   agento11y-pi exports metrics, to the same place with the same
   authentication, reading agento11y-pi's settings with its precedence and
   following its local mode. Use agento11y-pi's own meter if a version
   exposes one; until then, the extension runs its own pipeline.
5. **One count per call.** If agento11y-pi starts recording subagents itself,
   the extension steps aside for whatever it covers, so nothing is counted
   twice.
6. **Telemetry never changes subagents.** Exporting failures stay silent and
   children run the same with or without the dispatch context. One pipeline
   serves every child in the process. Children are disposed without
   `session_shutdown`, so each child run ends with a flush, and the pipeline
   shuts down with the parent session.

## Checking

From the repository root, run `moon run subagent-telemetry:check`, then:

```sh
node .agents/skills/pi-subagent-telemetry/scripts/compare-metrics.mjs
```

It runs one `pi -p --no-session` session with the user's pi setup and a
cheap model (`--model provider/id` picks another when the default isn't
available). Environment overrides send both agento11y-pi's and
the extension's exports to a local endpoint the script starts, so nothing
reaches Grafana. The parent dispatches four tasks: plain with a tool call,
with a profile, in a worktree, and in the background. The script takes the
parent's points as the reference and lists every difference in the
children's: missing metrics, attribute keys, session-level values, units,
scope, resource, and the `pi.subagent.*` attributes and run count. It exits
0 with no differences, 1 with differences and 2 when inconclusive, and
writes `report.txt` and the raw `requests.jsonl` to the run folder it prints.

The script compares only what this run exercises. A difference is acceptable
only when it comes from something the children didn't do in this run, such
as a skill load. Cover what the run doesn't exercise, such as error and
aborted outcomes, `origin=other`, and any new agento11y-pi behaviour, by
reading the code paths or by extending the script's tasks.

To compare what `subagent-telemetry` sends, after a change to it or to the
shared files it uses, with what it sent before, with no model, pi or network:

```sh
node .agents/skills/pi-subagent-telemetry/scripts/replay-metrics.mjs --baseline <rev>
```

It loads the extension from `<rev>` (default `HEAD`) and from the working
tree through pi's own extension loader, plays the same events through both
with a faked clock, and compares what a receiver on `127.0.0.1` got for each of
a list of settings cases (`--list`; cloud and local mode, `AGENTO11Y_*` and
`SIGIL_*` names, `config.env` against the environment, tags, a session
replaced and reloaded). The environment is empty apart from made-up settings,
and the local-mode cases call a stub, never `agento11y`. It exits 0 when
nothing differs, 1 with a diff of the first differences and 2 when it can't
tell.

What it observes: the requests that the flush at each child run's end, one
call of the export interval's own callback, and the shutdown send (path,
headers, and every metric point with timestamps masked), which receiver got
them and at which step, the calls local mode makes to its stub, and which
long timers the pipeline registers with what delay. It does not let the 15 s
timer run, so how the interval fires on its own is not observed, only what its
callback does when called. A body that isn't JSON makes a case inconclusive,
and so do a baseline that sent nothing where its settings call for requests
and a `--baseline` whose telemetry and shared packages match the working
tree's (the default `HEAD` on a clean checkout compares nothing). It compares
two revisions of this repository, so it can't tell whether the extension still
matches agento11y-pi; `compare-metrics.mjs` does that.

`packages/delta-telemetry/src/index.ts` sends through the same shared
files. After a change to them, also run
`node .agents/skills/pi-subagent-telemetry/scripts/check-delta-telemetry.mjs`,
which checks what that extension sends and how long its shutdown takes,
with no model or pi and no network beyond receivers on this machine (its
header comment lists the cases). It prints `PASS`, `FAIL` or
`INCONCLUSIVE` for each case, and exits 0 when every case passes.

You're done when the moon checks pass, the script reports no differences
(or only differences you've explained as above), and you've checked every
objective against the installed agento11y-pi's behaviour, not just the
script's output.
