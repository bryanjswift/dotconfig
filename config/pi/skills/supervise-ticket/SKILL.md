---
name: supervise-ticket
description: Check a ticket is ready, then hand its work-plan steps to worker-bee subagents and commit the diffs they return.
argument-hint: "<ticket reference or handoff packet path>"
disable-model-invocation: true
---

Supervise the implementation of a specified ticket: follow the
[`implement-ticket`](../../../agents/skills/implement-ticket/SKILL.md) skill,
but hand each step of the work plan to a `worker-bee` subagent and commit the
diffs that come back yourself. Read implement-ticket now. This skill replaces
its step 4 and adds to its report.

## 1. Check readiness

Follow implement-ticket's steps 1 to 3 as written, with the user.

## 2. Hand out steps

Dispatch each step to the `worker-bee` profile in the background. Its brief
gives:

- the step and what done looks like for it;
- the ticket reference or handoff packet path, and any stop conditions that
  bear on the step;
- the full path to implement-ticket's SKILL.md.

A worker starts from the branch as it is, so dispatch a step once the commits
it builds on are made. Run steps in parallel only when neither needs the
other's result and they're expected to touch different files.

Choose each step's model from the session's provider:

- its fast tier at medium thinking for mechanical changes with clear
  instructions;
- its everyday tier at medium for well-scoped changes;
- its strongest tier at high for changes that span several modules or turn
  on subtle logic.

## 3. Commit what comes back

For each diff, in the order they come back:

1. Apply it to the work branch. If it no longer applies because of an
   earlier commit, discard it and dispatch the step again from the current
   branch.
2. Run the repository's checks for the affected area. If they fail, dispatch
   the step again with the failure output, one level up: a higher thinking
   level first, then the next tier. When no level is left, stop and tell the
   user. Leave fixing the code to the workers.
3. Commit it, following implement-ticket's commit rules.

When a commit lands out of the order the ticket's story needs, such as before
the commit that adds what it uses, note where it belongs. Reordering waits
for the user's rebase.

When a worker stops for the user, discard its diff, settle what it needs with
the user, then dispatch the step again with the answer.

## 4. Report

Report in implement-ticket's format, combining your own friction with every
worker's, and every worker's calls, testing seams and seams hiding guesses.
Before them, list each step's model and thinking level. Just before the seams
hiding guesses, list the commits that need reordering and where each belongs.
