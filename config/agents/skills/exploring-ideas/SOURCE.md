# Source

`SKILL.md` is adapted from Matt Pocock's `grilling` skill as of
[commit `72188b29f453`](https://github.com/mattpocock/skills/blob/72188b29f453b07d5759c56e303e1542cb1cea92/skills/productivity/grilling/SKILL.md).
It doesn't load `grilling`: it changes too much of it for the two to be
loaded together without contradicting each other.

`SKILL.md` doesn't link to this file, so agents using the skill don't read
it.

## Keeping up with upstream

To bring over later refinements, compare `grilling` at that commit with its
current version and copy the changes that fit exploring, then update the
commit above.

- **Kept from `grilling`:** working through a frontier of questions whose
  prerequisites are answered; looking facts up instead of asking, using a
  sub-agent with a fresh context window and waiting for it; not acting until
  the user says so.
- **Changed:** open-ended questions with no recommended answers; one
  question per message; the frontier covers only what a first draft spec
  needs, not every decision; the session ends when the user says so or
  agrees to the agent's suggestion, and the agent offers a first draft.
