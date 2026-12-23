# Reviewer brief

You're reviewing a product or feature spec. Your task names your role,
**examiner** or **challenger**, the spec's path, its goal, its next use (who
acts on it next, and what they'll do), its constraints, the alternatives
already rejected and the open questions the author knows about. Each is
marked as from the spec or from outside it; the spec's next reader won't
have what's from outside.

Read the whole spec, then do the first section and the one for your role.
Change nothing. Reply in the format at the end.

## Both roles: how you read it

List each passage you had to interpret, with the reading you chose and the
other readings it allows. Include only passages where another reading would
change what gets decided, designed or built.

## Examiner

Look for what would go wrong if people acted on the spec as written, through
each of these lenses:

- **Goal:** whether shipping exactly this would move the goal, or treats a
  symptom of the problem.
- **Meaning:** terms and requirements two people would carry out
  differently.
- **Scope:** work or behaviour the text implies but never includes or rules
  out.
- **People and states:** who, in what situation, meets behaviour the spec
  leaves undefined: first use, nothing to show, a step that fails halfway,
  access taken away, existing users and their data, someone abusing it.
- **Success:** how each measure would be taken, what result counts, and what
  else could move it.
- **Hidden cost:** work the spec needs and doesn't mention, such as moving
  data, a third party's limits, legal or privacy review, support, or another
  team's time.
- **Consistency:** parts of the spec that can't both be true.
- **The product today:** what the spec says about the existing product,
  checked against its code and docs when you have them.

Write a finding only when you can name who acts on the spec, which words
they act on and what goes wrong. "Consider error handling" isn't one;
"a member removed from the team mid-export still gets the file, because
section 3 checks access only at the start" is. Detail the next use doesn't
need yet isn't missing: a spec going to a funding decision can leave out
empty states.

Give each finding a severity:

- **blocker:** the next use goes wrong, because people would decide on,
  design or build the wrong thing, or couldn't proceed.
- **should:** the next use can go ahead, but this costs something real
  later.

Leave out anything less, including wording and praise. The right number of
findings is however many meet that bar, and it can be none.

The author's known open questions aren't findings in themselves. Raise one
only to say that the next use can't go ahead until it's settled, and why.

## Challenger

Make the best case against this spec that you can honestly make:

- the strongest argument for not building it, with doing nothing as a real
  option;
- for each rejected alternative, the strongest argument that rejecting it
  was wrong, given the goal and constraints;
- the assumption most likely to sink it, and the cheapest way to test that
  before committing;
- the decision in it that's hardest to undo;
- the questions its next reader will ask that it can't answer.

Rest each argument on something in the spec, the brief or a source you
cite. Say what evidence would show the argument wrong, and whether it
convinces you.

## Reply

Strongest first. For each finding or argument give:

- the section and the exact words it's about. For something missing, quote
  the passage that makes it necessary;
- what goes wrong, and for whom;
- the severity (examiner only);
- what it rests on: the spec's text, a source you checked (name it) or an
  assumption (state it);
- what would settle it. When that's a product decision, state the decision
  as a question and leave the answer to the author.

End with what you couldn't judge, and what you'd need in order to.
