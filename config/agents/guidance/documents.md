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
- **Explain rather than compare.** "The same pattern as
  `module-tree-shared`" tells a reader nothing unless they've studied that
  package. State the pattern itself; one "see X for a working example" can
  follow it. A link to where a decision is recorded is still the way to cite
  a decision.
- **Don't cite the hash of a commit on an unmerged branch.** A rebase
  changes it. Describe the change or link the pull request. Hashes on the
  main branch are fine.
- **In a handoff for work that may start much later, give search hints, not
  file lists.** Say what to search for and where to look, and date each
  fact that could change ("on 2026-11-06, …"). Don't research the code to
  list files: the list goes stale, and the next session surveys the code
  itself.
