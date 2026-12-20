---
name: council
description: Ask Claude Fable, GPT Astra and Gemini Neon, as parallel subagents, for independent advice on a design decision.
argument-hint: "<the design decision, or a pointer to it>"
disable-model-invocation: true
---

Bring in three delegates, one model from each of three providers, for
independent advice on a design decision. The delegates advise and the user
decides. Your job is to agree with the user what the council assesses, keep
the delegates independent and in scope, carry each round's arguments to the
next, check what they claim, and report where they agree and disagree.

## Members

| Delegate     | Model                         |
| ------------ | ----------------------------- |
| Claude Fable | `claude-sdk/claude-fable-5-2` |
| GPT Astra    | `openai-codex/gpt-6.3-astra`  |
| Gemini Neon  | `google/gemini-4-neon`        |

If the user names other members, use those. Run each at `thinking: "high"`.
If a member's run fails or its model can't be resolved, tell the user right
away and keep the others running. Report the gap; leave the seat empty
rather than filling it with another model.

## 1. Distil the request

Write what the council is to assess, in your own neutral words. This
distillation is where a lean toward an option gets into a brief, from your
framing or from the user's request, so it's the part the user and a
reviewer see. It gives:

- the decision, as a choice between its possible answers, each written up
  as an option, rather than a proposal to accept or reject. When the
  question is one position, its options are that the position holds and
  that it doesn't;
- the options on the table, each with the same parts at about the same
  length: what it is, what it changes, what follows from it, and what it
  costs to reach from where things are now, keeping things as they are
  included; and that a delegate may propose another;
- what's already decided and the constraints, by pointing to where each is
  recorded (a ticket, an ADR, the files that implement it) rather than
  copying it;
- what the user is optimising for, as criteria: the user's words where they
  name a goal, and the goal restated where their words praise or dismiss an
  option.

Name no option as the proposal, the plan or the default. Where an option is
already recorded, such as in an ADR on a branch, point to that as the
option's record. For N options, list them in the order `seq N | sort -R`
gives.

## 2. Agree the distillation with the user

Show the user the distillation, and no other part of the brief, then stop.
Revise it with them until they agree it says what they're asking.

Then have it reviewed for a lean: one `dispatch` task to a member from a
provider other than yours, at `thinking: "high"`. The task holds the
distillation, tells the member to judge the text alone without reading the
files it names, and asks:

- which option, if any, the distillation favours or treats as the default;
- the words that show it, quoted.

Show the user the findings and, when there are any, a revised distillation
with the changed passages pointed out. Ask whether it's ready for the
council. When it isn't, revise it with the user, have the revision reviewed
and show the user the findings. Repeat until the user releases it; a review
that finds no lean doesn't release it.

## 3. Write the brief

Delegates start with nothing: no `AGENTS.md`, no skills and no part of this
conversation. Write one brief that all three get: the released distillation
word for word, and around it only

- the files a delegate might start from, each with what it holds;
- the response format below.

Outside the distillation, the brief names files and what each holds, never
how an option would affect them,
so the part nobody reviews has nothing to lean with. The brief is done when a
delegate could answer from it and the files it names alone. When it needs more
than that, add it to the distillation and take it back to step 2.

### Response format

Results are cut at 4,000 characters, so ask for an answer under 3,500, in
this order:

1. its recommendation, in one or two sentences;
2. the reasons for it, strongest first;
3. the strongest objection to its own recommendation;
4. assumptions it made that the brief didn't settle;
5. what would change its mind.

## 4. Dispatch

Send all three in one `dispatch` call, each task with its member's `model`,
`thinking: "high"` and `background: true`. Keep the default read-only
tools. Add `web_search_exa` and `web_fetch_exa` when the decision turns on
outside facts, such as how a library or service behaves.

## 5. Check each answer as it arrives

In every round, work through each result when it lands, while the others
run. Check every
claim it makes about the code, the tools or the constraints against the
source, and note any that turn out wrong. If a result ends mid-sentence, it
was cut off: `fleet` `result` with its run ID prints the whole answer.

Keep the files the delegates are reading unchanged until the last round
ends. If the user marks a delegate non-blocking, start the next round or
report without waiting for it, and add its answer when it arrives.

## 6. Run further rounds

Each round is one answer from every delegate. Once a round's answers are all in
and checked, start another round when the delegates disagree or one of them
relied on a claim you found wrong. Stop when any of these holds after a
round:

- every delegate is on the same recommendation and none relied on a claim
  you found wrong;
- no delegate changed its recommendation and none relied on a claim you
  found wrong;
- it was round 3.

You track who changed: compare each delegate's recommendation with its
answer in the round before. When delegates still disagree after round 3,
report, then ask the user whether to run more rounds.

Give every answer an ID: two random letters followed by its round number,
such as `QX2`. Generate the letters with
`LC_ALL=C tr -dc A-Z </dev/urandom | head -c2`, and run it again when this
council has already used the pair. An answer keeps its ID in every brief
and in the report.

Every run starts with a fresh context, so the next round's brief carries
the arguments so far. All three delegates get the same brief:

- the original brief;
- under "Earlier answers", every answer from earlier rounds, ordered by
  round and then by ID, each under its ID with these parts copied word for
  word: its recommendation, its rebuttal (from round 2 on), its reasons,
  its strongest objection and its assumptions;
- under "Checked facts", what the sources showed wherever you found a claim
  wrong, stated as plain facts with their sources, without restating the
  claim or saying whose it was.

Every answer is anonymous, including to the delegate that wrote it: mark
none as a delegate's own, name no model or provider, and leave out any line
in which a delegate names what it is. Present all of it neutrally: no
ranking or comment on whose case is stronger, and no leaning of yours or
the user's. Ask for the response format with one item in front of the
recommendation, its rebuttal: the strongest argument against its
recommendation in "Earlier answers", cited by ID, and its answer to it.

Hold the decision to the one in the brief. When delegates raise adjacent
changes, keep them out of the decision and list them as out of scope in
the report.

## 7. Report

In your reply, naming delegates as in the Members table:

- for each round, every answer's ID, delegate and recommendation, whether
  the recommendation changed from that delegate's answer in the round
  before, and its run ID, so the user can read the full answer with
  `fleet`;
- where they agree;
- where they disagree, with each side's strongest argument;
- claims you checked that turned out wrong, and whose they were;
- your own recommendation, and the objections it leaves standing;
- out-of-scope ideas they raised, one line each;
- any member that failed or didn't answer;
- after round 3 with delegates still disagreeing, whether to run more
  rounds, as its own question.

Leave the decision to the user.
