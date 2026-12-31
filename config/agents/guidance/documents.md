# Documents that outlive the session

These rules cover anything read later by someone who wasn't in the
conversation that produced it: a pull request description, a ticket or its
comments, a handoff, an ADR, project docs or a code comment.

- **Write for a reader without the conversation.** Include a sentence, or a
  word in a title, only if that reader would wonder about it or could act on
  it from the document alone.
- **Leave out the alternatives that were dropped** and the path the work
  took: "the ticket proposed X, so instead we did Z". Give the reasons for
  what was built. Record a rejected alternative only where a reader would
  otherwise propose it again, as an ADR sometimes must.
- **Update in place.** Change text that's no longer true instead of marking it
  superseded; version control keeps the old version. For accepted ADRs, follow
  the project's own rule.
- **In a ticket's description, give the problem and the goal,** in the
  project's domain terms and in terms of how the system behaves. Record
  decisions about what the change does, but leave a step-by-step plan to the
  work itself, such as its work plan or pull request: a plan written before
  the work starts goes stale.
- **Explain rather than compare.** "The same pattern as
  `module-tree-shared`" tells a reader nothing unless they've studied that
  package. State the pattern itself; one "see X for a working example" can
  follow it.
- **Point to a decision, don't restate it.** Link the one place it's recorded
  and restate only what the reader needs in order to act. Take extra care with
  decisions marked as open to revisiting. Commit messages are the exception:
  they explain their own reasons.
- **Don't cite the hash of a commit on an unmerged branch.** A rebase
  changes it. Describe the change or link the pull request. Hashes on the
  main branch are fine.
- **In a handoff for work that may start much later, give search hints, not
  file lists.** Say what to search for and where to look, and date each
  fact that could change ("on 2026-11-06, …"). Don't research the code to
  list files: the list goes stale, and the next session surveys the code
  itself.

## Architecture decision records

Record choices that shape the system and would be costly to reverse. Leave out
gaps left for later, milestones, trials and implementation detail. The context
should make sense without opening linked tickets.

Follow the project's ADR format when it has one. Otherwise, use this
format in preference to a skill's template.

Give the decision a short, descriptive title followed by three sections:

- **Context.** Describe the circumstances that led to the decision and the
  competing considerations. Write for someone unfamiliar with the state of
  the project at the time.
- **Decision.** State what was decided and why. Include any agreed
  conditions for revisiting the decision.
- **Consequences.** Describe what you expect to be true because of the
  decision, including benefits, costs and constraints. Be specific enough
  for a future reader to judge whether those expectations held and whether
  the decision still makes sense.
