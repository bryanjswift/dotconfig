---
name: review-loop
description: Review a change with a model from another family, in rounds, until it approves. Use when the user says "review loop".
---

# review-loop

This is a workflow for making your code changes more correct. tl;dr - have a
model from a different family than yours review your code in a loop.

Make the most minimal possible changes to appease the reviewer. Be careful
of scope creep and don't be scared to push back.

## Budget

- Default: 3 rounds total. Round 1 is full. Later rounds check only
  changed code and open findings.
- Extend to 5 only for security, permissions, auth, data loss, or
  state/concurrency, while a blocker or should stays open with evidence. Or when
  the user asks.
- Stop early if a round returns only nits. Declined nits, comment/doc/format-only
  fixes, and deleting or trimming low-value tests need no new round.
- Keep a ledger: id, severity, outcome, usage if returned. Never guess it.

## 1. Scope

Run `git status --short`. Do not stash, discard, or include unrelated
changes. Limit review to the change paths if they separate cleanly.
Otherwise stop and ask.

Find the base after `git fetch origin`: `git merge-base HEAD
origin/<default-branch>`. With no remote, use a base the user names, or `HEAD`
for uncommitted changes only.

The change is base to working tree in those paths, with untracked files.
Use one diff command all rounds. State intent and out-of-scope in 1-2
sentences. Run covering checks, and fix what this change breaks before
round 1. Note missing or pre-failing checks in the brief.

## 2. Start the reviewer

One reviewer model runs the whole loop. If the user named a model, use it.
Otherwise take these reviewers in order and skip the one in your own family:

1. Astra (OpenAI)
2. Opus (Anthropic)
3. Neon (Google)

The first one left is the primary and the second is the fallback. Use the
newest version of each: in T3 Code, from `orchestrator_capabilities`; in pi,
from `pi --list-models <name>`, on `openai-codex`, `claude-sdk` and `google`.
Use the fallback when the primary can't be resolved or fails before round 1
returns. Record provider and model.

The reviewer can read files but not run commands. Before round 1, make a
directory for this loop with
`mktemp -d "$(git rev-parse --absolute-git-dir)/review-loop.XXXXXX"`. Each
round, write the diff to a new file in it with the round's diff command, and
put its path in the brief. List untracked files
in the change by path; the reviewer reads them directly.

Start every round with a fresh child agent running the chosen model, and wait
for its reply. Children get no history, so every brief is complete on its own.

- In T3 Code, use `delegate_task` (`role: "review"`, `mode: "async"`) with a
  new `clientRequestId`, and save the `taskId`. `childThreadId` is storage,
  not the next target; review goes through `delegate_task`, never
  `t3_thread_send`, `create_threads` or `t3_thread_launch`. Wait for the
  notice without polling. On failure, cancel the task and verify it stopped.
- In pi, use `dispatch` without `background`, with the default read-only
  tools. A reply that ends mid-sentence was cut off; `fleet` `result` with its
  run ID prints the whole answer.

If neither `delegate_task` nor `dispatch` is available, stop and report that.

Once a round has returned, keep its model to the end; if it stops running,
report the blocker. Timeout, error, or no reply is not approval. On failure,
run the round again with the ledger.

Round 1 brief:

```
Review only. Do not edit, commit, push, or start subagents.
Repo: <abs path> Base: <sha> Intent: <intent> Out of scope: <scope> Checks: <results>
See: <diff file path>; untracked files in the change: <paths>.
Read surrounding code. Find bugs, broken callers, mismatch with intent.
Skip style unless it hides a bug. Hold to the smallest change. Flag code,
guards, or low-value/redundant tests the intent does not need (name the fix:
delete, trim, or fold). Do not ask for permanent tests on rare cases, UI
polish, or nits; ask for a test only when you name the realistic future
regression and why existing checks miss it. Other paths, rare cases, small
perf, extra compat: nits.
blocker = intended case wrong. should = real bug callers will hit, in intent. nit = rest.
Reply:
VERDICT: APPROVE or CHANGES
S1 [blocker|should|nit] <file>:<line> <claim>. Fix: <suggestion> (stable ids)
```

## 3. Answer findings

Check each finding and severity yourself. Another path, rare case, small
cost, or a bare "add a test" ask that does not clear the repo's testing bar
is a nit, whatever label it came with.

- Agree: smallest fix. Prefer delete or narrow over new lock, cache,
  helper, or option. Fix the case that happened and prove the fix (repro,
  throwaway test, or runtime check). Commit a permanent test only if it
  clears the repo's testing bar; delete throwaway repro tests after
  verifying. Never add tests to satisfy a nit or optional suggestion.
- Disagree: say why, with evidence (file:line, test, output).
- Out of scope or nit: decline in one line. List as follow-up.

Update the ledger. Re-run checks and `git diff --shortstat <base>`. If
review grew the diff, cut first. Do not agree just to end the loop.

## 4. Next round

Start one only if budget remains and a blocker or should is open, behavior code
changed, or approval does not cover the current behavior diff. Spawn a fresh
child agent with the same model. Send the round 1 brief, the ledger (`fixed:` /
`disagree:` / `declined:` + evidence), the same base diff, and the change since
last round, each diff in its own file. Tell the reviewer: open ids and changed
code only. Mark each old id `resolved` or `still open: <reason>`.

## 5. Stop and ship

Agreed: APPROVE on the current behavior diff, no blocker or should open,
no concern of your own. Stuck: an item stays disputed after two replies,
or budget ends. Show both sides in 2-3 lines each. The user decides.
Budget end is not approval.

When the loop ends, however it ends, delete this loop's diff directory.

Leave pushing to whoever called this skill.

Report: rounds, model, what the reviewer changed, diff size before/after, fixed
and declined findings with reasons, usage if exposed (else say not).
