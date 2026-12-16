# Where agent guidance lives here

This repository holds the guidance for every project as well as its own.
`~/.agents/guidance/writing-guidance.md` says which guidance belongs where;
this says where each kind lives here.

- **Every project:** `config/agents/AGENTS.md` and `config/agents/guidance/`,
  which agents read as `~/.agents/AGENTS.md` and `~/.agents/guidance/` (see
  the README's [coding agents](../../README.md#coding-agents) section). Those
  links point at this working tree, so an edit there reaches every project's
  sessions as soon as it's saved, on whatever branch is checked out.
- **This repository alone:** `AGENTS.md` and `docs/agents/`.

## Where a skill lives

- `config/agents/skills` holds shared skills written or adapted here,
  including skills for T3 Code, whose agents load skills from there.
  For unmodified upstream skills shared across projects, manage
  `config/agents/skills-lock.json` from `config/agents/`. After adding or
  removing a shared skill, run the [installer](../../README.md#coding-agents).
- `config/pi/skills` holds skills that only pi runs (see
  [`config/pi/README.md`](../../config/pi/README.md#skills)), and
  `config/pi/agents` holds the profiles pi's `dispatch` runs.
- `.agents/skills` holds skills for working in this repository only.
