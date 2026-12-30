---
name: address-findings
description: Act on an assessed code review, fixing the findings that belong on this branch as new commits and reporting a next step for the rest.
disable-model-invocation: true
---

Address the findings of a code review assessed earlier in this conversation:
fix the ones that belong on this branch, and give each of the rest a next
step. Starting this skill hands you the judgment of what to fix. Each fix
lands in one or more new commits so the user can undo that fix by dropping
its commits.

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

List every distinct finding from the assessment. When the assessment groups
reviewers' findings, each group counts as one finding throughout this skill.
Keep the assessment's identifiers and titles even when your judgment changes.
In every response, including progress updates and follow-ups, give the
identifier and title together on first mention, as in **F3: Retry ignores
the time limit**. The identifier alone is enough after that in the same
response. For findings without identifiers, use a short descriptive title.

This step is done when the tree is clean and you hold that list and those
three commits.

## 2. Decide each finding

Read `~/.agents/guidance/assessing-findings.md` and apply its tests to each
finding at `HEAD`, using the review's base as the starting point. Recheck
the earlier assessment's evidence. If a commit since the review resolved a
finding, **do nothing** and name the commit.

For a claim left unverified, design and run a check: a failing test where
one can show the problem, otherwise trace the calls and guard conditions.
Continue with what the check shows. If verification needs an outside system,
production data, a long load test or someone else's action, record the check
for the decision or proposed issue.

Give each finding one next step and compare it with the earlier
recommendation:

- **Fix**: **fix** in step 3. Both “fix before merge” and “fix in this
  branch” recommend a fix.
- **Dismiss**: **do nothing**.
- **Decision needed**: **needs your decision**. Leave it and carry on with
  the other findings.
- **Follow up separately**: **open a separate issue** or **update an existing
  issue** as described below.

Before giving a finding an issue, search the repository's issue tracker,
reading it the way the repository's conventions say and writing nothing to
it. An open issue about the same behaviour makes the next step **update an
existing issue**, with what to add. Otherwise it's **open a separate
issue**, with a proposed title and a sentence on the behaviour. When the
repository names no tracker or the search fails, say so and recommend
opening a separate issue.

This step is done when every finding has a next step and its reason.

## 3. Fix

Work through the findings marked fix one logical change at a time:

1. Find the **targets**: the commits that introduced the code at fault,
   using `git log -L` or `git blame` over the review's base to `HEAD`. A
   fix spanning several commits has several targets. A fix that belongs to
   no commit, such as a requirement no commit attempted, gets an ordinary
   new commit instead.
2. Make the fix. When it changes behaviour, run the existing tests for that
   area first. Write a new test when none of them fails on the problem and
   the test would keep to the repository's testing guidance, such as which
   kinds of test it rules out. When installed, use the `tdd` skill, choosing
   the seams under test yourself without confirming them with the user.
   Follow `~/.agents/guidance/testing.md` for what counts as red and how to
   check each assertion. Note each behaviour change left untested and why.
3. Run the checks the repository names for the files you changed, new tests
   included. All of them pass before you commit.
4. Commit independently reversible fixes separately. A single logical
   change can resolve several findings, such as a defect and its missing
   regression test. Keep fixes separate when the user could reasonably
   accept one and reject another. A fix with several targets gets a separate
   commit for each target. Follow the repository's commit guidance and
   `~/.agents/guidance/commits.md` for fixes and ordinary new commits.
   For a patch-only fixup, keep just the generated subject.

If a fix no longer meets the criteria from step 2, for example because it
grows past its targets or needs a decision, restore the files you changed
for it and make its next step **needs your decision**, saying what the fix
ran into.

Only add local commits. Don't rewrite history or push.

This step is done when each finding marked fix has its commits with every
check passing, or has been backed out to **needs your decision**.

## 4. Report

When `HEAD` isn't the commit the review ended on, open with a note naming
both and listing the commits between them by short hash and subject.

Report each finding once under its own heading. Keep the sections and
labelled fields below in order so the decisions sit just above the prompt.

In every section, start each finding with **Issue:** before the fields
listed below. In a sentence or two, describe the reviewers' concern so the
user can understand it without scrolling back to the assessment. Say when
it arises, how the reported behaviour differs from what's expected and why
it matters. For a test gap, name the missing case and the regression that
could go unnoticed. State the claim even when you dismiss it.

If the outcome differs from the assessment's recommendation, add
**Change of recommendation:** to that finding. State the original
recommendation and what led you to choose differently.

### Fixed

- **Change:** Describe what the fix does.
- **Verification:** Say how you checked the fix and which seams you tested.
  Name any behaviour change left untested and explain why.
- **Commits:** List each commit's short hash and subject. When a commit
  resolves several findings, identify the other findings it resolves so the
  user knows what dropping it would undo.

### Remaining

- **Next step:** Do nothing, open a separate issue or update an existing one.
- **Reason:** Explain why. If a later commit resolved the finding, name it.
- **Proposed issue** or **Proposed update:** For issue recommendations,
  give the details from step 2.

### Needs your decision

- **Decision:** Ask each question separately. If verification needs outside
  action, describe the check you designed.
- **Options:** List the alternatives and their tradeoffs.
- **Recommendation:** Say which option you favour and why.
