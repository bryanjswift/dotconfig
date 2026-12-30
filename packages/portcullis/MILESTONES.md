# Building Portcullis

[SPEC.md](SPEC.md) defines the first release. This plan defines what the
owner can try before then. Milestones 1 and 2 can proceed independently.
Neither intercepts live calls or replaces pi-automode.

Plan work against one milestone's acceptance criteria. Where it names
only part of a requirement, implement that part. Leave the rest for a
later milestone; it isn't a defect. Changing a release requirement still
needs the owner's decision under the
[change process](SPEC.md#how-to-read-and-change-this-specification).

For where to use Effect and when to revisit that choice, see
[ADR 0001](../../docs/adr/0001-portcullis-effect.md).

The evaluator lives in `src/`, its tests in `test/`, and the probe corpus
and Bash checker in `probes/`. Run `moon run portcullis:test` from the
repository root. The tests fail any S6.3 probe that `probes/confirmation.json`
doesn't confirm. On a Mac, they also fail when pi's configured shell, the
one `shellPath` names in pi's settings, isn't the bash version that record
holds. Rerun `moon run portcullis:confirm-probes` on a Mac to rewrite the
record after changing a probe or the check, after updating the configured
bash or macOS, and at Milestone 1 sign-off, where it must leave the record
unchanged. It runs every probe with the configured shell, and stops if that
isn't the version `src/bash-version.ts` states. Its sandbox can't
start inside Portcullis's, so once Portcullis replaces pi-automode, run it
with `!` or from a terminal. Keep Portcullis out of `pi.extensions` in
[`config/pi/package.json`](../../config/pi/package.json) before Milestone 3.

## 1. Offline evaluator and replay

**Question:** How much of the owner's actual work can a small set of
rules settle quickly, and which missing rules would help most?

**Deliverable:** A repeatable local command that evaluates recorded calls
from selected pi and subagent sessions and produces a report. Never run a
recorded command, tool or script. Keep the sessions and report local:
write the report under `~/.pi/agent/portcullis/replay/`. Use
made-up sessions for tests committed to the repository.

When selecting sessions for replay, consult `portcullis/replay-cases.md`
in the [project notes](SPEC.md#portcullis-extension-for-pi) if available.
Revisit cases outside the current scope as rule coverage grows.

### Scope

- Parse `bash` calls (S6.1–S6.3). Start with literal commands and pipelines.
  A parser error is different from successfully parsing a construct the
  evaluator doesn't handle yet, such as a wrapper or a nested script.
- Judge `read`, `grep`, `find` and `ls` tool calls and a first set of
  Appendix A commands: `pwd`, `ls`, `cat`, `head`, `tail` and `wc`
  (S7.1, S7.7). Check sensitive paths and sources (S7.5, Appendices C
  and F), including when a later pipeline stage hides the output.
- Combine the parts under S4.1 and report the deciding rule and concern
  where applicable (S4.2, S5.1). A call can count as allowed only if the
  evaluator handled every part and had the context to check its paths.
- Replay and measure this subset (S14.1, S14.2, S15.1, S15.3). Identify
  calls by reference, not by copying their inputs into the report
  (S13.2–S13.3).

Separate prompts required by implemented rules from prompts caused by
missing coverage or missing context, such as an unknown working directory.
The latter are replay findings, not new concerns. Don't turn a missing
rule into `unanalyzable` or present today's filesystem as a record of where
a historical symlink pointed.

Leave writes, Git rules, build commands, configuration, approvals and live
pi integration out. Don't simulate session approvals or treat the report
as the replacement decision in S15.2.

### Acceptance

1. The S6.3 probes pass. Silently missing a pipeline stage is a failure
   even if the evaluator would have prompted for another reason.
2. In a made-up session, `cat README.md | wc -l` is allowed with known,
   ordinary paths. `cat .env | wc -l` and `printenv | wc -l` prompt for
   `sensitive_data`. Malformed input prompts for `unanalyzable`.
   `git status` prompts because Git rules aren't implemented yet.
3. Replay a sample of the owner's sessions. Account for every recorded
   call in the sample, separating pi and subagent results. Show how many
   calls the rules settle, how many prompt by concern, and how many lack
   coverage or context. Rank the gaps by frequency using tool or command
   categories. Report p95 evaluation time against S14.2, excluding session
   reading and report generation.
4. Rerun with the same inputs, rules and path context. Decisions and
   counts agree. The owner can trace a surprising result to the original
   call and see which rule or gap explains it.
5. Identify recurring patterns in the sample and representative sessions
   worth retaining as replay cases. Include sessions where the user turned
   off pi-automode, especially after a block. Identify what preceded the
   switch and, where replay covers those calls, whether the user could
   have continued with Portcullis enabled. Turning protection off suggests
   friction; it doesn't establish that a blocked call was safe. Record the
   cases and what each would help evaluate in `portcullis/replay-cases.md`
   in the project notes for the owner's review.

Use the report to choose the next rules to implement. No minimum allow
rate is needed to finish this milestone.

## 2. Standalone macOS sandbox

**Question:** Can the OS enforce the write boundary for a shell and its
children without making routine development impractical?

**Deliverable:** A standalone way to run controlled `bash` commands in a
sandbox on macOS, plus repeatable checks of what changed on disk and a
benchmark. Use disposable files and directories, not the owner's checkout,
notes, caches or real protected files. Never feed replay inputs to it.

### Scope

- Supply an explicit writable list and protected paths for each experiment
  (S9.1–S9.3, S10.1, S10.3–S10.4). Use a mock checkout, a writable cache
  and a sibling directory outside the list. Keep that sibling outside any
  writable temp root too.
- Exercise the sandbox's part of S9.4–S9.6 and S10.2. Supply any one-call
  exception directly to the experiment, as if the user had approved it.
  Show the caller when the sandbox blocks a write.
- Measure the cost of enforcement (S14.1, S14.3).

Leave discovery of the session's paths, command analysis, approval UI,
Git's automatic exceptions (S10.5), pi integration and handling of the
`write` and `edit` tools out. This milestone tests enforcement, not which
calls deserve an exception.

### Acceptance

1. Create, change and remove ordinary files in the checkout and cache.
   Read a file outside the writable list. Verify the results on disk.
2. Try to change an outside file directly, through a symlink in the
   checkout and from a child process. Try to create an outside file and
   change protected files inside the checkout. Verify the writes fail and
   the expected files are unchanged or absent, even if the shell exits
   successfully after a failed write.
3. Open one outside file for one call. Its sibling stays protected and the
   next call loses access. Repeat for a protected file. Opening an outside
   folder covers its descendants but doesn't lift file protections. The
   sandboxed process can't change the profile governing this or later calls.
4. Force sandbox setup to fail. A command that would leave a marker in an
   otherwise writable directory never runs. There is no unsandboxed retry.
5. Compare repeated runs of the same harmless benchmark command with and
   without the sandbox. Use a separate baseline, never a fallback. Report
   the sample size and p95 overhead against S14.3. Also try a routine
   development task in the disposable checkout and report any unexpected
   blocks without silently widening the writable list.

If either experiment exposes a missed safety or speed target, show the
owner a reproducible case before planning live use. A low prompt rate
can't compensate for a failed write boundary.

## Later milestones (outline)

Detail these with the owner after reviewing both experiments.

3. **Isolated live prototype.** Connect the evaluator and sandbox to an
   interactive pi session. Check direct writes and edits. Offer once or
   deny. Keep unsupported routes unavailable if they could bypass a
   protection or turn a required denial into an approval.
4. **Rule coverage.** Use replay to order the remaining command, Git and
   configuration work. Compare each increment against the same sessions.
5. **Everyday workflows.** Exercise session approvals, subagents, calls
   inside `codemode`, remaining tools, denial feedback and diagnostics.
   Ask the owner when they felt they had to turn off Portcullis to complete
   legitimate work. Review the decisions that led up to each occasion and
   whether a narrower approval would have let the work continue.
6. **Replacement.** Verify every first-release Must, including the full
   replay and the owner's acceptance threshold (S3.4, S15.1–S15.3), before
   replacing pi-automode.
