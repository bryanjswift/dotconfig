---
name: handoff-packet
description: Write a handoff packet so a fresh session can pick up the current work, using a fixed template that puts stop conditions before the next action.
argument-hint: "What will the next session be used for?"
disable-model-invocation: true
metadata:
  attribution: >-
    Template from "AI agent handoff template: what the next session needs"
    by Suhail Mohebi, https://suhailmohebi.com/notes/handoff-packets/
---

# Writing a handoff packet

Write a handoff packet that lets a fresh session, with none of this
conversation, continue the work. If the user passed arguments, treat them as
what the next session will focus on, and shape the packet around that.

## Where to save it

Save it where the user's instructions say notes for agents go, such as a
`handoffs/` folder next to their project memory. If they say nothing, save it
to the OS temporary directory (`$TMPDIR`, else `/tmp`; `%TEMP%` on Windows),
not the workspace. Name the file after the issue key or the topic, such as
`bsg-1234.md`. Give the user the file's full path.

## Before writing

- Check what's true now rather than relying on memory of the conversation:
  the branch and whether it's clean, the commit it's on, and whether tests
  run. Each claim in CURRENT STATE and EVIDENCE should be something you
  checked.
- Find where each decision is already recorded (an issue, a spec, an ADR, a
  commit, a README). The packet points to those and doesn't repeat them.

## What goes in it

Use the template below, with its section headings in capitals and in order.
Then add a SUGGESTED SKILLS section.

- **Reference, don't duplicate.** Point to artifacts by path or URL. In
  DECISIONS, list only the decisions recorded nowhere else, such as a work
  plan or how to implement something, and say where the rest live.
- **Put work only this conversation holds in the packet**, such as an agreed
  work plan, since the packet is its only home.
- **Lead with what's true**, and describe outcomes, not activity.
- **Give each decision its revisit condition**: what would reopen it. For a
  work plan, the condition also says who may revisit it: whether the next
  worker reshapes it (split, merge, reorder) and reports the change, or asks
  first.
- **Write stop conditions as observable triggers** with a required response.
  Cover authority (a decision that is the user's), proof (a claim that can't
  be verified), collision (work that conflicts with something else), scope (a
  change that grows past the boundary) and quality (a check that fails).
- **Keep NEXT ACTION to one bounded step**, not the rest of the project.
- **FIRST CHECK names what to read before acting**, including the user's
  recorded working preferences or memory, if they have any.
- **SUGGESTED SKILLS** names the skills the next session should call with
  the Skill tool, and what each is for.
- **Redact anything sensitive**, such as API keys, passwords and personal
  details. Refer to people by role where you can.
- **Keep it short.** Include only the smallest proof that makes a claim
  believable, not logs or transcripts.

## Template

```
HANDOFF PURPOSE
What outcome is being transferred, and to whom?

CURRENT STATE
What is true now? What is complete, partial, untouched, or unknown?

SCOPE BOUNDARY
What is included? What must remain unchanged?

DECISIONS
- Choice — short reason — revisit condition

OPEN QUESTIONS
- Question — why it matters — evidence needed

EVIDENCE
- Claim — focused proof — relevant artifact

STOP CONDITIONS
- If [observable condition], pause and [required response].

NEXT ACTION
One bounded action that advances the outcome.

FIRST CHECK
What should the next worker inspect before acting?

EXPECTED ARTIFACT
What concrete result should this action leave behind?

RETURN POINT
When does ownership return, and what decision comes next?
```

## Before handing over

Read the packet cold, as someone who has never seen this conversation. They
should be able to explain the current state, respect the scope boundary and
start the next action without asking. Fix whatever stops them.
