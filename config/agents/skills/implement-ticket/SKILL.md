---
name: implement-ticket
description: Check a ticket or handoff packet is ready to build from, then work through its plan, committing as it goes.
argument-hint: "<ticket reference or handoff packet path>"
disable-model-invocation: true
---

Implement a specified ticket: check that what specifies it is enough to
start, then carry out its work plan, committing as you go, until the work is
done or you need something from the user.

## 1. Identify the ticket

You know the ticket when the user named exactly one ticket or handoff
packet, after this skill's name or earlier in the conversation, or when the
whole conversation has been about a single ticket. Otherwise, ask which
before doing anything else; you may offer your best guess.

## 2. Read what specifies the work

Read the ticket in full, the way this repository's conventions say: the
description and every comment. Look for a related handoff packet where the
`handoff-packet` skill saves them (see "Where to save it" in
[`../handoff-packet/SKILL.md`](../handoff-packet/SKILL.md)), and read it if
there is one. If the user gave a packet's path, start from the packet and
read the ticket it names.

## 3. Check readiness

Before writing any code, work out:

- what done looks like;
- a work plan whose items each end in a commit;
- what's out of scope;
- a reasonable way to test the work that follows the repository's testing
  rules.

A gap is a guess where a wrong answer would change the outcome, or a place
where the packet and the ticket disagree. Two kinds of guess aren't gaps:

- One where every reasonable answer gives the same outcome. Make it and note
  it for the report.
- One that hides behind a seam: the contract holds whatever the right answer
  turns out to be, so only the implementation behind it changes.

If there are gaps, resolve each one with the user before writing any code.
If the gaps are too large for a few questions to close, say the ticket needs
specifying and suggest the `specify-ticket` skill.

When no gaps are left, post the plan, what's out of scope and each guess
hiding behind a seam, then start without waiting.

## 4. Work through the plan

If the `tdd` skill is installed, load it and follow it, with two changes:

- Choose the seams under test yourself, without confirming them with the
  user first.
- A valid red fails on behaviour, with its imports resolving. A missing
  function isn't a valid red; a stub with the needed signature that throws
  is.

Without `tdd`, test the way the repository's guidance says.

Commit each work-plan item when it's done, following the repository's
commit guidance. To change a commit you've already made, add a `fixup!` or
`amend!` commit for it. Leave rewriting history to the user's direction: no
rebase, no `git commit --amend`, no reset. Keep commits local; push only
when the user tells you to.

Carry on through the whole plan. As you go, note friction for the report:
each workaround, retry or blocked step. Stop only when you need guidance or
something else from the user, including when a stop condition in the packet
triggers.

## 5. Report

When the plan is done, report in this order, so the last part sits just
above the prompt:

1. **Friction:** each workaround, retry or blocked step, with what it cost
   and what would have avoided it.
2. The calls you made yourself along the way.
3. **Testing seams:** where the tests check the work.
4. **Seams hiding guesses:** each guess, the seam that hides it and the
   contract it keeps, called out for the user to revisit.
