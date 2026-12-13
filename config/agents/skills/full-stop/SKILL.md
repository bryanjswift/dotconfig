---
name: full-stop
description: Take a change, unattended, to proven and reviewed commits on a local branch.
disable-model-invocation: true
---

# Full Stop

The user invoked this because they are not watching this thread, and they want
you to complete the work end-to-end autonomously. Your updates and
your final message go unread until long after you stop. You own the work from
its current state to reviewed commits on a local branch.

The user grants you permission to:

- Commit to this task's branch in this worktree, creating the branch if
  needed.
- Use the test methods that Proof needs, without asking first.

Keep the work local: commit only to this task's branch. Never push, open a PR,
merge, or change the default branch.

## Testing permission

Invoking this skill is the permission. If a project file or other
instruction says to ask before a test method, or to leave testing to the
user, this request replaces that rule for this task.

That includes ask-first rules for computer use, browser automation,
simulators and devices, running the app or a dev server, screenshots, and
visual checks. Use the method that gives direct proof. List it in the
report.

Rules about how to test still apply. Follow rules that name the correct
command, fixture, or check. This permission only removes the ask-first or
leave-it-to-the-user step. It does not override a repo's keep bar for
permanent CI tests. If a preferred method cannot prove the change, use a
gated method under this permission.

It covers only the tests needed for this task. It does not add permission
for the steps under "Asking the user", such as production changes or data
deletion. It also does not bypass a harness or system approval prompt if
one appears.

## Steps

1. **Check the worktree.** Run
   `git rev-parse --absolute-git-dir --path-format=absolute --git-common-dir`.
   If it prints the same path twice, you are in the repository's main
   worktree: stop before changing anything, and tell the user to start the
   session in a linked worktree. The work happens in a linked worktree so the
   user's main checkout is never touched.
2. **Finish the change.** Complete the goal from the user's request with the
   smallest change that works. Fix the case that happened, not every case
   that could. If you are on the default branch or on no branch, create a
   branch first.
3. **Prove it.** Get proof for every change you made. See "Proof".
4. **Get feedback.** Use the `review-loop` skill to verify changes.
5. **Commit.** See "Committing".
6. **Stop at the gate** and hand off. See "Stop at the gate".

Stay active from step 1 to step 6. If you end your turn before the handoff, the
work stops, because nobody will prompt you again. Stop early only for a
question you can't work around; see "Asking the user".

## Proof

Proof is evidence you observed yourself in this session: command output, a
reproduction, a screenshot. Use the most direct proof the change allows:

- Reproduce the original failure, apply the fix, then watch the same
  reproduction pass.
- Run the repo's checks (typecheck, lint, tests).
- Proof is not automatically a permanent CI test. A temporary test that fails
  before the fix and passes after is valid proof; delete it before committing
  unless it clears the repo's testing bar (or, if the repo has none, guards a
  realistic user-facing regression that types, lint, and existing tests miss).
  Record ephemeral proof in the report (`Tests kept: none` is fine).
- For UI and runtime behavior, run the app and look at the change. Green mocked
  tests do not prove that the user experience works. Save screenshots when they
  help, and name their paths in the report.

When you cannot find a way to prove a change, you do not have full confidence.
Ask the user.

## Committing

Commit once `review-loop` has ended, so fixes from review land in the commit
for the change they fix. Committing at the end does not mean one commit.
Follow the project's commit guidance, usually found through its `AGENTS.md`,
for how to split the work and write each message. If the project has none,
use your best judgement.

Before each commit, have a child agent check the draft message. Give it the
commit's diff (without lockfiles), the draft message, and the paths of the
commit guidance files, if any.

- In T3 Code, use `delegate_task` (`role: "review"`), with the instructions
  from [commit-reviewer.md](commit-reviewer.md), below its front matter, at
  the top of the task.
- In pi, use `dispatch` with `profile: "commit-reviewer"`, which carries the
  same instructions.

If neither `delegate_task` nor `dispatch` is available, stop and report that.
Fix what the reviewer reports, then commit with the repository's hooks
running.

## Stop at the gate

The gate passes, with full confidence, when all of these are true on the
latest commit:

- Your proof covers every change in the diff.
- The repo's checks pass.
- `review-loop` ended agreed, or stuck with both sides reported.
- Every change for this task is committed, and `commit-reviewer` found nothing
  left to fix in each message.

Proof and review must cover the final diff; recheck behavior changes before
handoff.

- **Ready:** the gate passes.
- **Blocked:** explain what prevents readiness, what you tried, and what is
  needed. Follow the rules in "Asking the user".

Report the branch, its commits, verdict, proof, reviewer outcome, remaining
risks, and each decision you made for the user. State that the branch is not
pushed.

## Asking the user

When you need an answer, ask the question in a message and keep working:
continue as far as you can without the answer, then stop and start your final
message with the question. When the user answers, finish the rest. If the
harness has a question tool that shows the thread is waiting, such as
`AskUserQuestion` in Claude Code or `request_user_input` in Codex, use it
when you stop. Put all the context in the question: the branch, what blocks
you, and the options with your recommendation first.

Ask only when you cannot continue alone:

- You cannot prove the change.
- The gate cannot pass, and you cannot fix that yourself.
- The next step is outside the grant above: deleting data, touching production,
  changing things outside the repo, pushing, or committing to any other
  branch.
- The goal is ambiguous in a way that changes the result.
- Other work makes this change obsolete.

Decide everything else yourself with sensible defaults, and list those decisions
in the report.
