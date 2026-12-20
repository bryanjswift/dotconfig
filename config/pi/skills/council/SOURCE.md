# Source

`SKILL.md` is adapted from Theo Browne's `council` skill in tstack as of
[commit `1a1d7b076a63`](https://github.com/t3dotgg/tstack/blob/1a1d7b076a633d31a33b2f3b984b7f9a9351246d/skills/council/SKILL.md).

`SKILL.md` doesn't link to this file, so agents using the skill don't read
it.

## Intent

Independent advice from three providers on a design decision, which the user
then makes. Code review happens separately.

## Kept and changed

- **Kept from `council`:** three delegates, one strong model from each of
  three providers at high thinking; using members the user names; reporting
  an unavailable member instead of substituting; working through each
  result while the others run; leaving files the delegates read unchanged
  until they finish; non-blocking delegates; holding scope.
- **Changed:** the delegates advise on design decisions instead of
  reviewing code, because `rv.sh` covers code review. So there are no
  scores, no PR description table and no fixing before the audit; rounds
  end when the delegates agree or stop moving, or after three unless the
  user asks for more, and the user decides.
  Models are named in a table instead of resolved with
  `orchestrator_capabilities`, and delegates run through pi's `dispatch`.
  Each `dispatch` run starts with a fresh context, unlike tstack's
  delegate threads, which stay alive between rounds. So the brief carries
  all context, the answer has a length limit, and the parent passes the
  earlier answers into the next round itself, presenting them neutrally.
- **Before round 1:** upstream gives each delegate "the request and
  relevant context"; agreeing it first is the adaptation's own. A lean
  toward an option gets into a brief from the user's request as well as
  the coordinator's framing: one council's brief made leaving things in
  place the clear default.
  - The coordinator distils the request in its own neutral words, and the
    user shapes it until they agree it. The user sees only the
    distillation, because the whole brief is much longer than the part
    they care about.
  - A member from another provider reviews the distillation for a lean,
    since a model from the coordinator's provider may share its blind
    spots. Reviews repeat on every change until the user releases the
    distillation; a clean review doesn't release it.
  - The rest of the brief only names files and what they hold, so the
    part nobody reviews has nothing to lean with.
  - Options go in a random order so the first doesn't read as the main
    one.
- **Between rounds:** upstream passes nothing between rounds, so all of
  this is the adaptation's own.
  - Every earlier answer is anonymous, the delegate's own included, so a
    delegate weighs its earlier position like any other instead of staying
    consistent with text it's told it wrote. The parent tracks who changed
    their recommendation instead of asking the delegate.
  - Answers carry random IDs, not sequential letters, and are listed by
    ID, because arrival order can point to a provider. A command generates
    the letters because a model's "random" picks repeat.
  - The next round gets each answer's recommendation, rebuttal, reasons,
    strongest objection and assumptions instead of the whole answer, which
    cuts about a quarter to a third of each. They're copied word for word
    so the parent's leaning can't get in through a summary, and listed
    without grouping by recommendation to keep the instructions simple.

## Members

`gemini-4-neon` is the Gemini member because the user treats it as
Google's top tier. Update the Members table when a provider releases a
newer flagship.
