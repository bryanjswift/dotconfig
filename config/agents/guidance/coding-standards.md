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
- When a helper resembles a library function but accepts more, say so in its
  name.
- Name a fixed value with its unit when it has one: `REQUEST_TIMEOUT_MS`.
- When the project has a glossary, name its domain concepts with the
  glossary's terms, in identifiers, test names, error messages and docs. A
  synonym the glossary lists to avoid is avoided only for that concept. When
  a concept has no term in the glossary, raise it rather than inventing one.
- Choose words whose usual meaning matches the behaviour. `withTimeout`
  usually rejects when time runs out; `yield` means generators or giving the
  event loop a turn; `with…` and `apply…` suggest the work itself changes;
  `id` usually names the identity function.

## Parameters

A parameter with a default that covers a function's natural variation stays
even before any caller passes it, such as a `fallback` for the value returned
when nothing matches. It lets the next caller reuse the function instead of
writing a near-copy.

## Documenting functions and types

Give every non-trivial function, exported or not, a doc block saying what it's
for: what it produces or decides and, where the code doesn't make it obvious,
what makes it fail or what it leaves out. A function whose name and signature
already say all of that, such as a one-line accessor, can go without.

Give every type a doc block saying what it stands for, and every field its
own, saying what the field holds and, for an optional field, what its absence
means.

## Choosing between cases

When code chooses between cases of the same input, so exactly one branch
runs, write it so the cases read as mutually exclusive, with the construct
the language uses for that: a `match` or `switch`, or `if` chained with
`else if` and ending in `else`. Do this even when every branch returns;
separate `if` statements read as unrelated checks. Early exits between steps,
where each check is followed by work that produces what the next check tests,
stay separate checks.

## Errors and problems carry data

A function that fails or reports a problem returns the facts it has. The code
that shows them to a person writes the words, since only it knows who's
reading and where.

- Give failures that callers handle differently distinct cases in the error
  type. Group causes that callers handle alike, keeping the underlying cause
  and other facts, such as the property or what was found, as data.
- The presenter, such as a CLI command or a report, words every case with an
  exhaustive choice between them, so a new case can't go unworded.
- Return a failure the types allow, even one you've argued can't happen,
  rather than stopping the program. Only a reader who works through the
  argument can trust the stop, and if the argument is wrong the stop ends work
  that a returned failure would let carry on. Better still, change the types
  so they rule the case out, such as by returning a list that can't be empty.
  Building a checked value without its check is the same trust in another
  form.
- Error messages and logs never include personal data or secrets. Name the
  field or ID involved, not its value: logs and error trackers are read by
  more people than the data is meant for.

## Impossible states

Use the types to make a state that can't happen impossible to represent, so
no code has to handle it and the compiler rejects code that would produce it.
This applies to return types, fields and parameters alike:

- A function that gives either a value or one failure returns a result type,
  not a value and an error that could both be set or both be missing.
- When something moves through states, such as a job that's waiting, running
  or finished, hold its state in one type whose cases are those states, each
  carrying the data that state has. Several flags that together describe the
  state allow combinations no real state matches.
- When a field describes something's condition, such as whether it's
  connected or stopped, make it a set of named cases, such as a union or an
  enum, even when it has only two today. A later case then joins the set, and
  the code that chooses between the cases fails to compile until it handles
  it. A boolean would need a second field that has to agree with the first.
- When two things must agree, such as a type and a list, or a set of cases
  and the code that handles each, derive one from the other so they can't
  drift. Where they can't derive, use a construct that fails to compile at
  the definition, such as an exhaustive `match` or a map keyed by every case.
  Use a test only when the type system can't express the rule, and say in the
  test why it can't.
- A shape holding both a value and problems is for real partial success, such
  as an event that counts despite a missing property. When the value can also
  be missing, put that shape in a result whose failure is a non-empty list, so
  no value always comes with a problem.
- A function leaves out fields it can't compute rather than filling them with
  placeholders. The caller that computes them returns the wider type.

## Keeping side effects apart

Work out what to do in pure functions, and leave the code with side effects
nothing to decide. A function that changes the file system, or has another
side effect, carries out a plan a pure function worked out, one step or a
series of steps. The deciding can then be tested without a file system, and
the side effects stay small enough to check by reading.

## Failing checks

Make a failing check pass by changing the code it checks. A check is a test,
a lint, a type check or anything else a task runs to accept a change.
Skipping a test, silencing a lint or changing an expected value changes the
check itself: do it only when the check is what's wrong, and say in your
summary which check you changed and why.

## Changing a pattern

When a pattern changes, change every instance that unmerged commits
introduced, in those commits, as the commit guidance describes for fixing
earlier commits. Whatever the first implementation does gets copied by people
and agents, and unmerged commits have no history to protect. For instances in
commits already on the main branch, ask how widely to apply the change. Which
commit a fix goes into depends on the change it's part of, not on whether the
files it touches exist on the main branch.
