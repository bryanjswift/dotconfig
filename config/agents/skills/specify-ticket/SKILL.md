---
name: specify-ticket
description: Read a ticket in full, then grill until the questions that need the user's judgement are answered.
argument-hint: "<ticket reference>"
disable-model-invocation: true
---

Specify a ticket: answer the questions about its implementation that need
the user's judgement before work can start. A handoff packet and a review
spec can be written from this conversation afterward; implementation comes
later, outside this skill.

## 1. Identify the ticket

You know the ticket when the user named exactly one, after this skill's name
or earlier in the conversation, or when the whole conversation has been
about a single ticket. Otherwise, ask which ticket before doing anything
else; you may offer your best guess.

## 2. Read the ticket

Find and read the ticket the way this repository's conventions say. Read it
in full: the description and every comment. Linked tickets can wait until a
question needs one. Only read from the tracker.

If the repository records no tracker, or the read fails, stop and tell the
user why.

## 3. Grill

Load the `grilling` and `domain-modeling` skills. If either can't be loaded,
stop and tell the user which one.

Follow them as written to grill the user about the ticket's implementation,
with two exceptions.

First, keep the questions at the ticket's altitude: what the change does,
what it covers, and which part of the system is responsible for what. Each
question should be one the user can weigh from the ticket, the code as it
stands and what this session has settled. How the code gets there is the
implementer's call. A decision of that kind is a **leaf** of the design
tree, as is one whose answer follows from what's already settled or from the
project's conventions: note it and move on. When you ask whether you share
an understanding, list the leaves, so the user can take any of them back.

Second, while grilling, record only what was true before this session and
can be checked without it, in the tracker or anywhere else.
What the user clarifies or decides here, glossary terms and ADRs included,
waits until they confirm you share an understanding.

## 4. Record what was decided

When no questions are left, put the understanding, its leaves, and what you'd
record and where (the ticket, other tickets, `GLOSSARY.md`, ADRs) in one
message, and ask the user to confirm it. Their confirmation covers both the
understanding and the updates, so make the updates, applying any corrections
that came with it.

## 5. Suggest what to run next

Once the agreed updates are made, suggest they run the `handoff-packet`
skill with no argument, then the `write-review-spec` skill if the change will
be reviewed with `rv.sh`. Both are theirs to start.
