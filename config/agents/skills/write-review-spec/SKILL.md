---
name: write-review-spec
description: Write the specification that rv.sh reviews check a ticket's change against, and save it in the project's notes.
argument-hint: "<ticket reference>"
disable-model-invocation: true
---

Write a ticket's review spec: the file `rv.sh` takes as `--spec`, which
reviewers check the change against.

## 1. Identify the ticket

You know the ticket when the user named exactly one, after this skill's name
or earlier in the conversation, or when the whole conversation has been
about a single ticket. Otherwise, ask which ticket before doing anything
else; you may offer your best guess.

## 2. Read the guide

Run `rv.sh --spec-guide`. It says what the spec holds and what it leaves
out, so follow it for the content. If the command fails, stop and show the
user the error.

## 3. Gather the decisions

Read each of these now, even if you read it earlier in the conversation:

- the ticket, the way this repository's conventions say: the description and
  every comment;
- the ticket's handoff packet, if there is one where the `handoff-packet`
  skill saves them (see "Where to save it" in
  [`../handoff-packet/SKILL.md`](../handoff-packet/SKILL.md)). Take the
  decisions about behaviour and scope that it records.

Add what the user decided in this conversation. Where sources disagree, use
the later decision; if you can't tell which is later, ask the user.

Write from these decisions alone, even when the change is already built. A
spec drawn from the branch's code or diff agrees with whatever was built, so
it hides what the change missed.

## 4. Save it

Save the spec in the `specs/` folder of the project's notes folder, creating
`specs/` if needed. The user's instructions say where the notes folder is; if
there isn't one, save to the OS temporary directory instead. Name the file
the way the specs already there are named, or after the issue key, such as
`bsg-1234.md`, when there are none. If the ticket already has a spec there,
read it, then update that file to match the decisions as they stand.

Do the guide's final check on the saved file.

## 5. Report

Give the user the file's full path. List each detail the sources left
unsettled that the spec leaves to the implementation, so they can settle any
of them before a review relies on it, and each disagreement between sources
with the decision you used.
