# Skill adaptation notes

What has carried across adapting skills from other repositories to this
setup. Each adapted skill's `SOURCE.md` records what was decided for that
skill. To check adapted skills for upstream changes, the user runs
`/skill:update-adapted-skills`.

## What has mattered

- **An unchanged starting point.** A new adaptation starts as a copy of
  upstream, pinned to a commit, with its `SOURCE.md` written before anything
  changes, so every later edit is a recorded change from a known text.
- **The user's workflow before the wording.** Upstream skills assume their
  author's workflow, such as GitHub pull requests with CI and review bots.
  Most of an adaptation is the user deciding how a step fits the way they
  work: `full-stop` ends at local commits because review here happens on
  local branches, through `rv.sh`.
- **Folding in over depending.** When an upstream skill leans on another the
  user won't use, take the parts it needs: `full-stop` folded in tstack's
  `full-send`, which wasn't kept.
- **Harness mapping.** Each upstream tool is replaced by the harness's
  equivalent, using the reference below, and a skill says to stop in a
  harness where it can't work.
- **Writing for agents.** Edit with the `writing-for-agents` skill.

## Recording the source

`SOURCE.md` sits beside `SKILL.md`, which doesn't link to it, so agents
running the skill never read it. It's an overview of what had to change from
upstream and why, so those changes survive an update; it isn't a changelog,
and the details stay in `SKILL.md`. It holds:

- the intent: what the user adapted the skill for, in their terms, confirmed
  with them. An upstream change that touches nothing adapted is judged
  against it;
- every upstream file the skill draws on, as a GitHub link pinned to a full
  commit SHA (`https://github.com/<owner>/<repo>/blob/<sha>/<path>`), which
  `update-adapted-skills` reads. A pin means upstream was compared up to that
  commit, whether or not its changes were brought in. When a skill folds in
  another upstream skill, name both and say which parts came from which;
- the changes to preserve, each with its reason;
- the reason for any choice a later reader might "fix", such as
  `review-loop` using different models from `council`;
- the license text, when the license requires it.

## Where a skill lives

- `config/agents/skills` holds skills shared across harnesses, including any
  skill that targets T3 Code, whose agents load skills from there. A shared
  skill is active once it's linked as the
  [README](../../README.md#coding-agents) describes; link it
  when its edits are done.
- `config/pi/skills` holds skills that only pi runs (see
  [`config/pi/README.md`](../../config/pi/README.md#skills)).
- `.agents/skills` holds skills for working in this repository only.

## Harness reference

| Upstream (T3 Code)                        | pi                                               |
| ----------------------------------------- | ------------------------------------------------ |
| `orchestrator_capabilities` lists models  | `pi --list-models <search>`                      |
| `delegate_task` starts a child thread     | `dispatch` starts a child agent                  |
| a child thread stays alive between rounds | every `dispatch` run starts with a fresh context |
| `watch_pull_request` waits on a PR        | no equivalent                                    |
| `AskUserQuestion` / `request_user_input`  | no question tool                                 |

What that means for a skill run in pi:

- **Fresh context:** every brief carries everything the child needs, and the
  parent passes earlier rounds on itself.
- **Fixed working folder:** the session's folder can't change mid-run, and
  `cd` doesn't carry over between `bash` calls, so a skill that needs
  another worktree has the user start the session there.
- **Read-only children:** a child has `read`, `grep`, `find` and `ls`, so
  anything it would get from a command, such as a diff, is written to a file
  for it to read.
- **Cut-off results:** a result past 4,000 characters is cut; `fleet` `result`
  with the run ID prints the whole answer.
- **Questions:** the agent asks in a message, carries on as far as it can,
  and finishes once the user replies.
- **Other vendors' models:** only pi's `dispatch` and T3 Code's
  `delegate_task` run them; Claude Code's and Codex's subagents can't.

## Choices that recur

- **Invocation.** Upstream skills often start on a phrase, which can fire by
  accident. Make a skill user-invoked (`disable-model-invocation: true` and,
  for Codex, `policy.allow_implicit_invocation: false` in
  `agents/openai.yaml`) unless another skill has to reach it.
- **Models.** Ask the user which tier a skill needs, and name models by family
  with a lookup for the newest version, not a hardcoded ID. The order of
  `enabledModels` in pi's settings doesn't show which model is a provider's top
  tier.
- **Shared instructions.** Point to one copy of shared text, by a symlink in
  the skill folder when the copy lives elsewhere in this repository
  (`full-stop/commit-reviewer.md`). A new pi profile adds a line to
  `dispatch`'s description in every pi session, so prefer a file in the skill
  folder for text only one skill uses.
- **Testing.** The first real run is the test; fix what it shows by amending
  the unpushed commit or with a fixup.
