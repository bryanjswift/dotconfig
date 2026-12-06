---
name: specify-ticket
description: Read a ticket in full, then grill until the questions implementation depends on are answered.
argument-hint: "<ticket reference>"
disable-model-invocation: true
---

Specify a ticket: answer the questions about its implementation that need
answering before work can start. A handoff packet is written from this
conversation afterward; implementation comes later, outside this skill.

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

Follow them as written to grill the user about the ticket's implementation.

## 4. Suggest the handoff

When the user confirms you share an understanding, suggest they run the
`handoff-packet` skill with no argument. Writing the packet is theirs to
start.
