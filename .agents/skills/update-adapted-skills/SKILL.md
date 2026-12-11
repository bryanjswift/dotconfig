---
name: update-adapted-skills
description: Check the skills adapted from other repositories for upstream changes, and decide with the user which to bring in.
disable-model-invocation: true
---

# Updating adapted skills

An adapted skill is one with a `SOURCE.md` beside its `SKILL.md`. Read
"Recording the source" in
[`config/agents/skill-adaptation-notes.md`](../../../config/agents/skill-adaptation-notes.md)
first: it says what a `SOURCE.md` holds and what its pins mean.

## 1. Find the adapted skills

List them with `git ls-files '*/SOURCE.md'`. From each `SOURCE.md`, collect
its pinned upstream files: the GitHub links of the form
`https://github.com/<owner>/<repo>/blob/<sha>/<path>`.

## 2. Find which have upstream changes

For each upstream repository, resolve its current commit with
`gh api repos/<owner>/<repo>/commits/HEAD --jq .sha`. For each pinned file,
fetch both versions and diff them:

```sh
gh api -H 'Accept: application/vnd.github.raw' "repos/<owner>/<repo>/contents/<path>?ref=<sha>"
```

When a file is missing at the current commit, look for it in
`gh api repos/<owner>/<repo>/compare/<pinned sha>...<current sha>` as a
rename or removal, and treat that as a change to discuss.

A skill is done for this run when none of its pinned files changed. List it
as unchanged in the report.

## 3. Work through the changed skills one at a time

Take each changed skill to the end of this step before starting the next.

1. **Read what to preserve.** Read the skill's `SOURCE.md`: its intent, its
   changes to preserve and what it says about which upstream parts matter.
   Read its `SKILL.md` and any other adapted files. If `SOURCE.md` records no intent,
   ask the user what they use the skill for, and record their answer before
   judging any change.
2. **Present the upstream changes.** Group each file's diff into distinct
   changes. For each one, show what upstream changed, and recommend bringing
   it in, bringing it in adapted, or leaving it out, judged against the
   intent and the changes to preserve, with the reason. The user decides.
3. **Apply the decisions.** Edit with the `writing-for-agents` skill. Where a
   decision alters a change to preserve, update that entry in `SOURCE.md`.
4. **Move every pin** of the skill to the commit you compared against, even
   when nothing was brought in.
5. **Commit** as this repository's commit guidance asks.

## 4. Report

For each adapted skill: the commit it's now pinned to, and either "unchanged"
or the upstream changes brought in and left out, one line each.
