---
name: address-findings
description: Act on an assessed code review, fixing the findings that belong on this branch as new commits and reporting a next step for the rest.
disable-model-invocation: true
---

Address the findings of a code review assessed earlier in this conversation:
fix the ones that belong on this branch, and give each of the rest a next
step. Starting this skill hands you the judgment of what to fix. The tests
in step 2 are how you exercise it, and every fix lands as a new commit, so
the user undoes a decision they disagree with by dropping its commits.

## 1. Check the starting point

Stop, and do nothing else, when either of these holds:

- `git status --porcelain` lists anything, untracked files included. Show
  the user the list.
- The conversation holds no assessed review: findings that have been
  checked against the code and judged. Say this skill needs one and suggest
  producing it first. Address only the findings the assessment names.

Otherwise, note the commit the review started from (its base), the commit
it ended on, and `HEAD`. Judge every finding against `HEAD`, and look for
the commits a fix targets anywhere from the review's base to `HEAD`.

List every distinct finding from the assessment. This step is done when the
tree is clean and you hold that list and those three commits.

## 2. Decide each finding

Give every finding exactly one next step: **fix**, **do nothing**, **open a
separate issue**, **update an existing issue**, or **needs your decision**.
The tests below decide. The assessment's verdicts, evidence and
recommendations are inputs to them; where your next step differs from the
assessment's recommendation, the report says why.

Apply the tests in order. A finding that passes them all is a fix.

1. **Real.** Find the finding's evidence again in `HEAD`.
   - Already resolved by a commit after the review: do nothing, and name
     the commit.
   - Contradicted by the code: do nothing.
   - Left unverified by the assessment: design a way to verify it, a
     failing test where one can show it and otherwise tracing the calls and
     guard conditions the claim depends on, then carry it out and continue
     with what it shows. When verifying needs something outside this
     session, such as an outside system, production data, a long load test
     or someone else's action, record the design. The next step is then
     **needs your decision** if the problem would be one the branch created
     (test 3), and an issue otherwise.
   - Partly right: continue with the part that holds.
2. **Worth it.**
   - Always worth it: correctness, security, data loss, an unmet
     requirement, a failing check, a commit message that says something
     untrue.
   - Naming, structure or style is worth it when the repository's
     documented standards ask for it, or when the change is small and makes
     the code plainly clearer.
   - Hardening against input no caller can produce, and changes that only
     reflect a reviewer's taste, aren't worth it: do nothing, with the
     reason.
3. **Created by the branch.** The problem is in code the reviewed commits
   add or change, a requirement of the branch's spec or ticket they leave
   unmet, or one of their commit messages. A problem that was there before
   the branch gets an issue, even in a file the branch touches.
4. **Settled.** The fix follows from the code, the spec, the repository's
   docs or a decision already made. A fix that changes what users see,
   changes an interface, picks between behaviours the spec leaves open or
   widens the branch's scope is **needs your decision**: leave it and carry
   on with the other findings.

Before giving a finding an issue, search the repository's issue tracker,
reading it the way the repository's conventions say and writing nothing to
it. An open issue about the same behaviour makes the next step **update an
existing issue**, with what to add. Otherwise it's **open a separate
issue**, with a proposed title and a sentence on the behaviour. When the
repository names no tracker or the search fails, say so and recommend
opening a separate issue.

This step is done when every finding has a next step and its reason.

## 3. Fix

Work through the findings marked fix one at a time:

1. Find the **targets**: the commits that introduced the code at fault,
   using `git log -L` or `git blame` over the review's base to `HEAD`. A
   fix spanning several commits has several targets. A fix that belongs to
   no commit, such as a requirement no commit attempted, gets an ordinary
   new commit instead.
2. Make the fix. When it changes behaviour, run the existing tests for that
   area first. Write a new test when none of them fails on the problem and
   the test would keep to the repository's testing guidance, such as which
   kinds of test it rules out. Write tests through the `tdd` skill when it's
   installed, with two changes: choose the seams under test yourself,
   without confirming them with the user, and count as a valid red only a
   test that fails on behaviour, with its imports resolving. Note each
   behaviour change left without a test, and why.
3. Run the checks the repository names for the files you changed, new tests
   included. All of them pass before you commit.
4. Commit each finding's change to each target separately, so a commit
   never holds two findings. Use `git commit --fixup=<target>`, with only
   the subject it generates. When the fix makes the target's message untrue
   or adds a reason it doesn't cover, use `--fixup=amend:<target>`; for a
   fix to the message alone, `--fixup=reword:<target>`. Write a revised
   message, and the message of an ordinary new commit, following the
   repository's commit guidance.

When a fix turns out to fail a test from step 2, such as growing past its
targets or needing a decision, restore the files you changed for it and make
its next step **needs your decision**, saying what the fix ran into.

Only add commits. History stays as it is, with no rebase, autosquash,
`git commit --amend` or reset, and nothing is pushed.

This step is done when each finding marked fix has its commits with every
check passing, or has been backed out to **needs your decision**.

## 4. Report

When `HEAD` isn't the commit the review ended on, open with a note naming
both and listing the commits between them by short hash and subject. Then,
in this order, so the decisions sit just above the prompt:

1. **Fixed:** each finding with its commits (short hash and subject), how
   you checked the fix and the seams you tested. Label a behaviour change
   left without a test, with the reason.
2. **Remaining:** each finding in a line or two: what it is, its next step
   and the reason, including the issue details from step 2. Say where a
   later commit already resolved it, and where your next step differs from
   the assessment's recommendation.
3. **Needs your decision:** each decision asked on its own, with the
   options and your recommendation. For a finding that needs outside action
   to verify, include the verification you designed.
