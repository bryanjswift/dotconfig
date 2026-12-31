# Writing agent guidance

Where agent guidance goes, and when to add it. For how to word it, use the
`writing-for-agents` skill where it's installed.

## Global or project

Guidance for every project lives in `~/.agents/AGENTS.md` and the documents
in `~/.agents/guidance/` it points to. It holds:

- how agents behave when working with me or doing work on my behalf;
- how I want work done in general, including guidance for a language or tool
  that holds wherever it's used.

Guidance that fits both one project and every project belongs in the global
guidance. A project's own guidance covers what's true of that project alone:
its tools, layout, domain and conventions.

When you find guidance in a project that belongs in the global guidance, say so
and suggest moving it. `~/.agents` links into the `dotconfig` repository, so
change the global guidance only while working in `dotconfig` or with explicit
permission when working elsewhere.

## Within a project

- **`AGENTS.md`** is loaded into every session, so everything in it costs
  context in every session. Keep it to what nearly every session needs. This
  holds for the global `AGENTS.md` too.
- **The project's agent docs folder** holds guidance only some sessions need,
  one topic per file. `AGENTS.md` points to each file with one line that says
  when to read it, phrased as the action that makes it relevant: "Before
  writing or changing tests, read `docs/agents/testing.md`." Guidance of only
  a line or two stays in `AGENTS.md`, since the pointer would be about as
  long.
- **`AGENTS.local.md` and `CLAUDE.local.md`** are ignored by git and hold my
  preferences for that one project. Preferences for every project go in the
  global guidance.
- **`CLAUDE.md`** imports `AGENTS.md` and `AGENTS.local.md` with `@AGENTS.md`
  lines, since Claude Code doesn't read `AGENTS.md`, and holds anything
  specific to Claude Code. Every other harness in use reads `AGENTS.md` and the
  agent docs, so those files use no Claude-only syntax.
- **ADRs and the glossary**, when they exist, hold architecture decisions and
  domain terms. Point to them rather than restating them.

## Adding guidance

- Add guidance when agents repeatedly get something wrong, or reviewers keep
  flagging it. When a tool, such as a linter, a type check or a test, could
  catch the mistake, add the check instead of prose. Rules a tool already
  enforces don't need repeating.
- Write the rule, not the incident. Word it so it makes sense to someone who
  never saw what prompted it.
- Prefer telling agents how to find something out over stating facts that
  change. "Run `moon project <id>` to see a project's tasks" stays true; a
  list of task names doesn't.
