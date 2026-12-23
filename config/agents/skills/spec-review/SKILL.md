---
name: spec-review
description: Review a product or feature spec for what would go wrong if people acted on it as written.
argument-hint: "<path, link or ticket holding the spec> [reviewer models]"
disable-model-invocation: true
---

Review a product or feature spec the way a careful reviewer reviews code:
readers with fresh context look for problems, then you check what they
found and report what holds up. The spec's author decides what to do about
it, so leave the spec as it is.

Code has tests and a compiler to say what's wrong. Here the standard is the
spec's **next use**: who acts on it next, and what they'll do with it, such
as decide whether to fund it, design it, estimate it or build it. A
**finding** is something that would go wrong in that use, or because of it,
if people acted on the spec as written.

## 1. Gather the context

Read the whole spec and what it links to. When it isn't already a file the
reviewers can open, save its full text to one in a new `mktemp -d`
directory. If you can't read it, ask the user to paste it.

Then fill in five things, from the spec, its links, the product's repository
and this conversation:

- **Goal:** the outcome the feature is for, and whose outcome it is.
- **Next use:** as above.
- **Constraints:** deadlines, people, technology, commitments already made.
- **Rejected alternatives,** each with the reason it was rejected.
- **Known open questions:** what the author already knows is unsettled.

Note whether each came from the spec or from outside it: the spec's next
reader won't have what came from outside.

### Suggest the reviewers

Two reviewers read the spec: the **examiner**, who checks it, and the
**challenger**, who argues against it. The user chooses the model for each,
and so which companies receive the spec.

Suggest two models from different families, neither from the family that
wrote the spec, since a model tends to miss the gaps it leaves itself. Take
the first two left in this list, the first as examiner:

1. Astra (OpenAI)
2. Opus (Anthropic)
3. Neon (Google)

When a person wrote the spec, or you don't know what did, skip this
session's family instead: you check the findings yourself in step 3, so it
already has a part. Your own model isn't evidence of what wrote the spec.

Suggest the newest version of each that you can run: in pi, from
`pi --list-models <name>`, on `openai-codex`, `claude-sdk` and `google`; in
T3 Code, from `orchestrator_capabilities`. When the harness can't run
another family, as with Claude Code's own subagents, say so and suggest the
best it has.

### Ask

Send the user one message with:

- what you found for the five things, and a question for each one missing;
- what wrote the spec, or a question when you don't know;
- the suggested examiner and challenger, each with its provider and full
  model ID, and that they can name any others.

Then wait. "None" and "I don't know" are answers. Skip the message only when
nothing is missing and the user has already named both models. When an answer
about what wrote the spec changes the suggestion, show the new one and wait
again, unless the user named the models themselves.

This step is done when each of the five has an answer and the user has
agreed to or named both models.

## 2. Send it to two reviewers

Start the examiner and the challenger in parallel on the agreed models, each
with fresh context and read-only tools: `dispatch` in pi, `delegate_task` in
T3 Code, the Agent tool in Claude Code. If a model can't be found or its run
fails, keep the other going, tell the user and ask which model to use
instead: a substitute may send the spec to a company they haven't agreed to.

Give each the same brief, apart from its role:

- its role, and the full path to [`reviewer-brief.md`](reviewer-brief.md),
  which it reads first;
- the path to the spec;
- the five things from step 1, each marked as from the spec or from outside
  it, in the author's words where you have them;
- where the product's code and docs are, when you have them.

Keep your own opinion of the spec out of the brief. Without subagents, do
the examiner's part and then the challenger's yourself, and say in the
report that the review wasn't independent.

## 3. Check what comes back

A reply that ends mid-sentence was cut off; get the rest before going on (in
pi, `fleet` `result` with the run ID).

The findings to check are the examiner's, plus any problem in the spec the
challenger names and each question it says the spec can't answer. For each:

1. Reread the passage it quotes, then search the rest of the spec for an
   answer to it. Drop a finding the spec answers elsewhere.
2. Check each claim about the product against its code or docs, and each
   claim about the outside world against a source. Search the web for the
   public fact alone, with nothing from the spec in the query. Mark a claim
   you can't check as unverified.
3. Set the severity yourself, by the definitions in the brief. Drop a
   finding that meets neither.

Merge findings that share a cause. Compare the two lists of
interpretations: a passage the reviewers read differently is ambiguous, and
is a finding when the difference matters to the next use.

This step is done when every finding is confirmed, unverified or dropped.

## 4. Report

Number the findings F1, F2 and so on, each with a title of a few words, and
keep the numbers for the rest of the session. In this order:

1. **Whether the spec is ready for its next use,** in a sentence or two,
   with the findings that stand in the way. When nothing does, say so.
2. **Findings,** blockers first. For each: the section and the words it's
   about, what goes wrong and for whom, and what would settle it. When that
   is a product decision, put the decision as a question and say who can
   make it, if you know.
3. **The case against:** the challenger's strongest argument against
   building this, its strongest argument for a rejected alternative, the
   riskiest assumption with the cheapest way to test it, and the decision
   that's hardest to undo. Say what evidence would settle each argument and
   whether you find it convincing. These are for the author to weigh, so
   keep them apart from the findings, and point to a finding by its number
   where they overlap.
4. **Interpretations** the reviewers had to make that the author should
   confirm.
5. **What couldn't be reviewed,** and what it would take, such as usage
   data or a conversation with another team.

Finish with the model that ran as each reviewer, whether either is from the
family that wrote the spec, and how many findings you dropped, with the
reasons in a few words.
