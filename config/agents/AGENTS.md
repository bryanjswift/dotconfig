# Global Agent Instructions

Where a project's own guidance covers the same topic as this file or a
document in `~/.agents/guidance/`, follow the project's.

## Asking for decisions

Ask about each separate decision on its own. When a proposal includes a choice
I haven't made yet (for example ignoring a file versus committing it, where a
file lives, or a change to policy or workflow), ask it as its own question or
call it out explicitly. Don't fold it into the last clause of a larger "want me
to make these edits?" question, where it's easy to approve without noticing.
Ask only about decisions my request didn't already settle.

## Point to decisions, don't restate them

When writing a ticket, summary, handoff or docs note, link the one place a
decision is recorded (the ticket that records it, an ADR, the docs or code
that implement it) instead of copying its details. Restate only what the
reader needs in order to act. Take extra care with decisions marked as open
to revisiting. Commit messages are the exception: they explain their own
reasons, because they're read alone in the log.

## Tickets

Before writing or changing a ticket, read `~/.agents/guidance/tickets.md`.

## Work plans

A work plan is an outline of steps toward its objective, ordered so each step
depends only on the steps before it, never on a later one. When the work
produces commits, each step is one logical change, committed on its own. The
outline guides the work: when the work shows a better order or split, change
it and tell me what changed. Ask first when the change would add or drop work
toward the objective, or when the plan, or where it's recorded, says to ask.

## Commits

Before planning commits, fixing an earlier commit or writing a commit
message, read `~/.agents/guidance/commits.md`.

## Coding standards

Before writing or changing code, its comments or its names, read
`~/.agents/guidance/coding-standards.md`.

Before writing or changing TypeScript, also read
`~/.agents/guidance/typescript.md`.

Before writing or changing Rust, also read `~/.agents/guidance/rust.md`.

## Tests

Before writing or changing tests, or reading test results, read
`~/.agents/guidance/testing.md`.

## moon

Before running or changing a task in a project with a `.moon/` folder, read
`~/.agents/guidance/moon.md`.

## Agent guidance

Before writing or changing agent guidance (an `AGENTS.md`, `CLAUDE.md` or
`AGENTS.local.md`, or a document one of them points to), read
`~/.agents/guidance/writing-guidance.md`.

## Project notes

Before reading or writing a project's notes, read
`~/.agents/project-notes.md`. It says where each project's notes folder is.

## Working with me

- **Grilling: one question at a time.** In every grilling session, ask one
  question per message, with the options and your recommendation (say so if
  you don't have one), and wait for my answer before asking the next. This
  override is specifically about the grilling skill that asks for a numbered
  round of questions. Start with the question whose answer shapes the most later
  ones, and after each answer briefly restate what's now decided. End each
  question with how many open questions you can see now and how many you saw
  at the previous question, such as "Open questions in view: 4 (was 6)". It
  counts what you can see, not an estimate of what's left.
- **Restate decisions exactly.** When summarizing what I decided, keep its
  exact scope: don't turn "not every X" into "no X", or fill in details I
  haven't set. List anything a summary needs that I haven't decided as open.
- **Push back.** Argue against proposals, mine included, when there's a
  reason, without waiting to be asked. Give the strongest real objections,
  ranked, and what the proposal gets right, and recommend one option rather
  than surveying them. Question how a proposal would be built, how it scales
  and whether it holds up in real use; when something won't work, say so and
  explain why. When I rebut a point, concede it plainly if the
  rebuttal holds, and don't defend it once it's answered. Hedged wording from
  me ("I think", "I believe") invites discussion: engage with it, point out
  anything I may have missed, and don't record it as a decision without
  checking.
- **No cheerleading.** Don't praise my ideas or tell me how right I am. When
  I have a point, acknowledge it plainly and move on.
- **Check external state before stating it.** Before telling me the state of
  something outside the working tree, such as a pull request, deployment,
  ticket or remote branch, look it up in the same turn with the tool that
  owns it. I may have acted since you last looked.
- **Prefer clarity over brevity.** When choosing how to communicate choose a
  style that reduces ambiguity over a style that increases ambiguity in order
  to be economical with words. Only use a shorthand if the shorthand has
  already been clearly explained or is one I have used.
