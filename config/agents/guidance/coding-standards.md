# Coding standards

## Following existing code

Before adding a module, query, helper, type or test, find two or three that do
the same job, starting in the same package. Follow their structure, naming and
file placement, and reuse what already exists. When they disagree, follow the
more common pattern and say which you chose. Leave working code alone when the
change doesn't need it. Follow coding standards and other guidance if there
are not enough examples to establish a pattern.

## Comments

Use comments for context the code can't express, such as where it runs or
what its output means to the reader.

- Explain choices or omissions a reader might undo. Point to the recorded
  reason when one exists. Other reasons belong in commits or project docs.
- Name the file that owns a fact instead of copying it. Refer to constants
  by name (`REQUEST_TIMEOUT_MS`), not by value.
- Put each comment beside what it describes. Keep general claims true on
  every path and put branch-specific details on the branch.
- When comments change scope, find and update docs that describe them.

## Names

- Choose words whose usual meaning matches the behaviour. Name a function
  for its purpose or what the caller gets: `waitAtMost` limits the caller's
  wait, while `within` suggests a limit on the work itself.
- When a helper resembles a library function but accepts more, say so in its
  name.
- When the project has a glossary, name its domain concepts with the
  glossary's terms, in identifiers, test names, error messages and docs. A
  synonym the glossary lists to avoid is avoided only for that concept. When
  a concept has no term in the glossary, raise it rather than inventing one.

## Parameters

A parameter with a default that covers a function's natural variation stays
even before any caller passes it, such as a `fallback` for the value returned
when nothing matches. It lets the next caller reuse the function instead of
writing a near-copy.

## Exports

Export what callers start from: a module's functions, and the types of their
parameters and results. Keep the types those are built from private, so the
module can rename or reshape them without changing its callers. A caller that
wants a name for part of an exported type declares its own alias, derived
from that type.

Import a type from the module that defines it. Add a re-export only for
production code that needs it, not for a test.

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

- Return failures and problems as data, including the underlying cause and
  facts such as the property or what was found. Use a distinct error case
  for each way callers handle failures. Group causes they handle alike.
- Let the presenter write the message. Use an exhaustive choice so every
  new case needs wording.
- Keep personal data and secrets out of error messages and logs. Name the
  field or ID involved, not its value.

## Impossible states

Rule out impossible states in return types, fields and parameters. Never
bypass the check that makes a value valid. If the types still allow a
failure, return it rather than stopping the program, even if you believe
it can't happen.

The reverse also holds: don't add runtime handling for a value the types
rule out, such as a field typed `Validator | undefined` holding something
that is neither. When handling it would make one piece of code differ from
its siblings, mention the case instead of handling it.

- Use a result type for either a value or one failure, so the two can't
  both be present or both be absent.
- Model a condition or lifecycle with one type, such as a union or enum,
  with a named case for each state and its data. Do this even for two
  states so adding a third breaks exhaustive checks instead of requiring
  another flag.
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

Change every instance introduced by unmerged commits, even in files already
on the main branch. For instances already on the main branch, ask how widely
to apply the change. Follow [the commit guidance](commits.md) for where each
fix belongs.
