---
name: pr
description: Use when writing a pull request's title or body.
---

# Writing a pull request

Read “Commit messages” in `~/.agents/guidance/commits.md`. Apply its writing
criteria to the whole change set, using the PR format below. Draft from the
commit messages (`git log <base>..HEAD`) and the diff against the PR's base
branch (`git diff <base>...HEAD`).

## Title

A summary of the change set, as an imperative sentence without a full stop,
like "Fix Log4j configuration loading in the database migrations Lambda".

## Body

```markdown
The intent of this change set is to <goal>. <Why it was needed>.

<A paragraph describing how the change gets there>.

<Optional: a paragraph for a related fix that's included.>

<Optional: effects beyond the goal, such as what breaks or what changes for
someone already using what it touches.>

Closes #<issue>

## Testing Instructions

1. Confirm the repository's checks complete successfully
1. <Step>
1. <Step>
1. Observe <expected result>
```

- The PR body is a primer for the reviewer before they look at the change set
  in the diff view. Its audience is human reviewers.
- Write paragraphs, not bullet lists or headings, above Testing Instructions.
  Keep each one short. Lead with intent and approach; mention files, types
  and functions only when they help a reviewer find the change.
- If the PR targets another PR as the base branch, include a `Stacks on`
  reference to each prior PR in the stack (`Stacks on #98`), one per line.
  Leave it out when the PR targets `main`.
- Use `Closes #<issue>` for each GitHub issue the PR completes, `Related to`
  for other issues the PR mentions (`Related to #74`) and `Refs` for related
  PRs (`Refs #98`), one per line. Leave out a line that has nothing to name,
  and mention issues only on these lines.
- Number every Testing Instructions step `1.`. Make each step something a
  reviewer can do or check, and add a separate "Observe …" step where there's
  a result to see or a thing to verify.
- Don't add an AI attribution line.

## Check the draft

Use the draft checks and accompanying list from `commits.md` against the
whole diff. Flag a change with a different reason for a separate PR beside
the draft rather than covering it in the body.
