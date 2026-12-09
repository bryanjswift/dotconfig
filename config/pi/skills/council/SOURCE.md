# Source

`SKILL.md` is adapted from Theo Browne's `council` skill in tstack as of
[commit `1a1d7b076a63`](https://github.com/t3dotgg/tstack/blob/1a1d7b076a633d31a33b2f3b984b7f9a9351246d/skills/council/SKILL.md).

`SKILL.md` doesn't link to this file, so agents using the skill don't read
it.

## Keeping up with upstream

To bring over later refinements, compare `council` at that commit with its
current version and copy the changes that fit design advice, then update the
commit above.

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
  all context, the answer has a length limit, and the parent passes every
  earlier answer into the next round itself, presenting them neutrally.

## Members

`gemini-4-neon` is the Gemini member because the user treats it as
Google's top tier. Update the Members table when a provider releases a
newer flagship.
