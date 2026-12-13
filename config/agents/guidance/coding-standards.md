# Coding standards

## Comments

A comment carries what the code can't: the context the code runs in, a choice
or an omission a reader would otherwise undo, with a pointer to where its
reason is recorded when it's recorded elsewhere, and what the output means to
whoever reads it. Other reasons for a change belong in its commit message or
the project's docs. Control flow, lists, names and values stay in the code,
the one place they can't drift from.

- Name a constant, not its value: "waits at most `REQUEST_TIMEOUT_MS`", not
  "waits at most 5 seconds".
- Put a note beside what it's about (the entry, the constant, the branch),
  not in a list at the top of the file.
- Point to a fact another file owns, by naming the file.
- When a comment turns out untrue on some path, cut it back to its promise,
  what holds on every path, and put the detail for one path in a comment at
  that branch.
- When a change alters what a file's comments cover, search for documents
  that describe those comments ("its header lists…") and update them.

## Names

- Name a function for what it's for or what the caller gets: `allowedStatuses`
  for the statuses an order may take, rather than `makeReadonlySet`;
  `waitAtMost`, which says the caller waits, rather than `within`, which
  reads as limiting the work.
- Choose words whose usual meaning matches the behaviour. `withTimeout`
  usually rejects when time runs out; `yield` means generators or giving the
  event loop a turn; `with…` and `apply…` suggest the work itself changes;
  `id` usually names the identity function.

## Parameters

A parameter with a default that covers a function's natural variation stays
even before any caller passes it, such as a `fallback` for the value returned
when nothing matches. It lets the next caller reuse the function instead of
writing a near-copy.
