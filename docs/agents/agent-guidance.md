# Where agent guidance lives here

This repository holds the guidance for every project as well as its own.
`~/.agents/guidance/writing-guidance.md` says which guidance belongs where;
this says where each kind lives here.

- **Every project:** `config/agents/AGENTS.md` and `config/agents/guidance/`,
  which agents read as `~/.agents/AGENTS.md` and `~/.agents/guidance/` (see
  the README's [coding agents](../../README.md#coding-agents) section). Those
  links point at this working tree, so an edit there reaches every project's
  sessions as soon as it's saved, on whatever branch is checked out.
- **This repository alone:** `AGENTS.md`, `CODING_STANDARDS.md` and
  `docs/agents/`.

## Where a skill lives

- `config/agents/skills` holds skills shared across harnesses, including any
  skill that targets T3 Code, whose agents load skills from there. A shared
  skill is active once it's linked as the
  [README](../../README.md#coding-agents) describes; link it when its edits
  are done.
- `config/pi/skills` holds skills that only pi runs (see
  [`config/pi/README.md`](../../config/pi/README.md#skills)), and
  `config/pi/agents` holds the profiles pi's `dispatch` runs.
- `.agents/skills` holds skills for working in this repository only.
