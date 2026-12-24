# pi extensions

A local [pi](https://pi.dev) package that selects personal extensions and
skills. Creating a workspace under [`packages/`](../../packages) doesn't
turn it on. To enable it, list `../../packages/<name>/src/index.ts` in
`pi.extensions` in [package.json](package.json), then run `/reload`.
Keep `pi.skills` in the manifest too: an explicit manifest replaces
conventional resource discovery.

The examples below assume this repository is checked out at
`~/Documents/code/dotconfig`. Adjust the path if yours differs.

## Extensions

- [`automode-router`](../../packages/automode-router/src/index.ts) routes `@czottmann/pi-automode` classifier requests to
  a fast model from the session's own provider. Its header comment explains
  the settings it depends on.
- [`claude-subscription`](../../packages/claude-subscription/src/index.ts) loads
  [`pi-claude-subscription`](https://github.com/jkeskikangas/pi-claude-subscription),
  the `claude-sdk` provider for Claude models on the Claude subscription,
  as a dependency of its workspace, with a local patch that lists Claude
  models newer than the package's bundled snapshot when pi starts. The patch is described in
  [`patches/README.md`](patches/README.md); it needs `npm ci` (see Setup),
  and the package must not also be listed in pi's `packages`. It also runs
  `src/claude-sdk-update-check.ts`, which warns once per pi launch when npm's
  `latest` `@anthropic-ai/claude-agent-sdk` is newer than the installed copy,
  whose bundled `claude` binary the provider runs. The lookup runs in the
  background, and a failed or slow lookup shows nothing. Its header comment
  explains why it compares with npm and not with the `claude` on `$PATH`.
- [`delta-telemetry`](../../packages/delta-telemetry/src/index.ts) records OpenTelemetry metrics, under `pi.delta.*`,
  from the entries the Delta extension gives to pi's event bus on the
  `delta:diagnostics` channel: the connection state changes and retries the
  entries show, which `delta` commands fail and with what code, how many
  records wait to be sent, how long pi's exit waits for Delta, and `delta`
  processes that exit unasked. Its metrics go to the same destination as
  agento11y-pi's, under the same rules for whether metrics are sent at all,
  with a request time of its own and tags worked out when its pipeline is
  made; in a pi where no entry arrives it starts nothing. Its header
  comment explains what it records and when it sends, its `METRICS` table
  lists the metrics, and `check-delta-telemetry.mjs` in the
  `pi-subagent-telemetry` skill checks what it sends against a receiver on
  this machine. It sends through the shared agento11y code described under
  [Telemetry](#telemetry).
- [`lmstudio`](../../packages/lmstudio/src/index.ts) adds the `lmstudio` provider for LM Studio on
  `ncase.home.arpa:1234`, listing the models currently loaded there. Its
  header comment explains the host name and the request settings it relies
  on.
- [`require-gpg-unlocked`](../../packages/require-gpg-unlocked/src/index.ts) runs `../agents/hooks/require-gpg-unlocked.sh`
  before every bash tool call. See
  [`../agents/hooks/README.md`](../agents/hooks/README.md). If
  the script can't start or doesn't finish, every bash call is blocked until
  that's fixed.
- [`subagent-telemetry`](../../packages/subagent-telemetry/src/index.ts) records OpenTelemetry metrics for subagents,
  which `@grafana/agento11y-pi` doesn't see, with the same metric names and
  attributes it uses, plus `pi.subagent.*` attributes that tell subagent
  usage apart and a `pi.subagent.run.duration` histogram. It sends them where
  agento11y-pi sends its own, and only when agento11y-pi would. Its header
  comment lists the metrics and attributes. The `pi-subagent-telemetry`
  skill in `../../.agents/skills` keeps it matched to agento11y-pi after
  updates. It sends through the shared agento11y code described under
  [Telemetry](#telemetry).
- [`subagents`](../../packages/subagents/src/index.ts) loads
  [`@nicknisi/pi-subagents`](https://github.com/nicknisi/pi-extensions/tree/main/packages/subagents),
  which adds the `dispatch` and `fleet` tools for running subagents, so that
  every subagent also runs `require-gpg-unlocked` and pi-automode, and
  pi-exa when the parent session has it, through the package's
  `extensionPaths` option. It needs `npm ci` (see Setup).
  Its header comment explains which extensions subagents load and why, and
  why it rewrites parts of the `dispatch` tool's text to match. It removes
  the package's `fork` option, so children never start with a copy of the
  parent's conversation. It also runs
  each `dispatch` call inside `@dotconfig/shared/dispatch-context`, so that
  `subagent-telemetry` can tell which task started each child.

## Shared code

Declare `@dotconfig/shared` in the dependencies of each workspace using
[shared code](../../packages/shared/src). Import individual modules by
name, such as `@dotconfig/shared/is-record`. pi loads each extension with
its own module loader, so a module variable isn't shared between extensions.
State that has to be shared, such as the current `dispatch` call in
`dispatch-context.ts`, goes on `globalThis` under a `Symbol.for` key.

### Telemetry

`agento11y-settings.ts`, `agento11y-tags.ts` and `agento11y-pipeline.ts` copy how `@grafana/agento11y-pi` reads its
settings, works out its tags and builds its exporter, so that an extension
can send metrics of its own where agento11y-pi sends its, under the same
conditions and with the same tags. `subagent-telemetry` and
`delta-telemetry` send through them, each with a pipeline of its own.
The pipeline's header comment says how to use it, and why each extension
gets its own pipeline. The `pi-subagent-telemetry` skill keeps
these files matched to agento11y-pi after updates.

## Skills

pi loads each folder in `skills/` that holds a `SKILL.md`. These skills use
pi's subagents or are about pi itself, so they live here instead of with the
skills shared with Claude Code in [`../agents/skills`](../agents/skills).
Skills that target both T3 Code and pi, such as `full-stop` and
`review-loop`, live in `../agents/skills` even when they use pi's subagents,
because T3 Code's agents load skills from there.

- `council` asks Claude Fable, GPT Astra and Gemini Neon, as parallel
  subagents, for independent advice on a design decision, then reports where
  they agree and disagree. `SOURCE.md` records the upstream skill it's
  adapted from.
- [`council-rex`](skills/council-rex/SKILL.md) asks the same design council
  to reconsider its advice in continuing pi conversations. It needs Rex and
  Python 3. The [runner](skills/council-rex/scripts/council-rex.py) waits
  for one answer at a time so the coordinator can check it while the other
  members work.
- `supervise-ticket` follows `implement-ticket`, but hands each step of the
  work plan to a `worker-bee` subagent (`agents/worker-bee.md`) and commits
  the diffs that come back.
- `review-pi-extension` reviews one pi extension (an npm package, a `git:`
  package at a commit, or a local extension file) for security and
  correctness, and records the result in the extension review report in
  this project's notes folder. The `extension-reviewer` profile in the
  repository's `.pi/agents/` runs it as a subagent, so sessions started at
  the repository root can dispatch reviews in parallel and finish them
  from the result file each one writes.

### Council Rex session IDs

To associate a delegate with its coordinator, read the `id` in the pi
session header. Match the **whole ID**, not a filename or an ID prefix:

```text
<coordinator>.council-rex.<invocation>.<seat>
```

Split at the last three dots (`id.rsplit('.', 3)` in Python):

- `coordinator` is the coordinator's complete, case-sensitive `PI_SESSION_ID`.
  It can itself contain dots. A missing ID stops the launch.
- `council-rex` is literal. `invocation` is 16 random lowercase hexadecimal
  digits shared by all members of one council. Group by coordinator and
  invocation, since one coordinator can hold several councils.
- `seat` is the member's one-based position in the launch model list, in
  decimal without leading zeros. Seats never change or get renumbered when
  a member fails. Read the model from the conversation, not the seat number.

For example, `work.42.council-rex.5fc9a42701eab376.2` belongs to coordinator
`work.42`. All rounds for that member use this one ID. The random answer
IDs in reports, the separate brief reviewer and Rex's session and block IDs
are not part of this convention.

## Profiles

`agents/` holds the subagent profiles for `@nicknisi/pi-subagents` (see
Setup for linking it).

- `builder` makes one change in its own worktree, after reading the
  project's AGENTS.md and setting the worktree up, and returns it
  uncommitted as a patch.
- `researcher` answers a question from primary sources with pi-exa's
  `web_search_exa` and `web_fetch_exa`, and returns cited findings.
- `commit-reviewer` checks a draft commit message against its diff.
- `worker-bee` is dispatched only by `supervise-ticket`.

## System prompt

`APPEND_SYSTEM.md` is pi's global `APPEND_SYSTEM.md`, which pi adds to its
system prompt. It holds instructions about this pi setup that don't belong
in `../agents/AGENTS.md`, which every harness reads: it steers agents to
change files with `edit` and `write`, which pi-automode allows inside the
working directory without a classifier call, instead of through `bash`.
It's linked into place separately (see Setup). A trusted project's own
`.pi/APPEND_SYSTEM.md` replaces it rather than adding to it.

## Keybindings

`keybindings.json` is pi's user keybindings file. It isn't part of the
package, so it's linked into place separately (see Setup). In fullscreen
mode it makes PgUp/PgDown scroll the transcript by half a page and moves
full-page scrolling to Shift+PgUp/PgDown. `/hotkeys` doesn't list these
transcript bindings (`tui.altScreen.*`), so check them by pressing the keys.

It also turns off model cycling, because Ctrl+P is the previous-pane key in
tmux and Rex. Use the model selector instead.

## Setup

Install the package's dependencies and register the package once per
machine:

```sh
cd ~/Documents/code/dotconfig
npm ci
pi install ~/Documents/code/dotconfig/config/pi
```

pi doesn't install dependencies for a local package. `npm ci` at the root
links the workspaces, installs their dependencies and applies `patches/`.
Run it again after pulling changes to `package-lock.json` or the patches.
Add a dependency at the root with `npm install <name> -w packages/<extension>`.

`pi install` adds the package to `packages` in `~/.pi/agent/settings.json`. pi loads
it in place, so edits here take effect after `/reload` or in a new session.
Don't also symlink these files into `~/.pi/agent/extensions/`, or they load
twice.

To try an extension without adding it to the package, run
`pi -e ./path/to/extension.ts`.

Link the keybindings into pi's agent directory, then run `/reload`:

```sh
ln -s ~/Documents/code/dotconfig/config/pi/keybindings.json \
  ~/.pi/agent/keybindings.json
```

Link `APPEND_SYSTEM.md` into pi's agent directory, then start a new session:

```sh
ln -s ~/Documents/code/dotconfig/config/pi/APPEND_SYSTEM.md \
  ~/.pi/agent/APPEND_SYSTEM.md
```

Link `agents/` into pi's agent directory as the user profiles folder for
`@nicknisi/pi-subagents`:

```sh
ln -s ~/Documents/code/dotconfig/config/pi/agents ~/.pi/agent/agents
```

Link the extensions' config files into pi's agent directory, then start a
new session. `claude-sdk.json` configures the `claude-sdk` provider from
`pi-claude-subscription`, and `pi-exa.json` configures `pi-exa`. pi-exa
rewrites its file when its settings change, and the change lands here
through the link.

```sh
ln -s ~/Documents/code/dotconfig/config/pi/claude-sdk.json \
  ~/.pi/agent/claude-sdk.json
ln -s ~/Documents/code/dotconfig/config/pi/pi-exa.json \
  ~/.pi/agent/pi-exa.json
```

## OpenRouter key

`../../scripts/rotate-openrouter-key` replaces the OpenRouter API key in
`~/.pi/agent/auth.json` with a new one. It reads an OpenRouter management
key from 1Password, saves the new key in the same 1Password item, and
deletes the keys made by earlier runs except the newest. Run it every few
days, with `-n` first to see what it would change:

```sh
~/Documents/code/dotconfig/scripts/rotate-openrouter-key \
  'op://<vault>/<item>/<field>'
```

The argument is the management key's secret reference. `-h` describes the
options and where in the item the new key goes.

## Developing extensions

Use an npm workspace under `packages/<name>/` with `src/index.ts` as the
extension entry point. Put `*.test.ts` files under `test/`, mirroring `src/`
where applicable. Extend `../../tsconfig.base.json` in `tsconfig.json` to
inherit the [package tasks](../../.moon/tasks/packages.yml). pi and
Node load TypeScript source directly; no build output is needed.

After setup, run `moon run :build --concurrency 1` at the repository root
to type-check the packages.

The pi packages are pinned in `devDependencies` to the installed pi version,
so they provide the matching types. Update those pins when pi is upgraded.
They are also `peerDependencies` with `"*"`: pi supplies them at runtime, and
listing them in `dependencies` would load a second copy. `pi-tui` and
`typebox` are there because `@nicknisi/pi-subagents` imports them.

`@nicknisi/pi-subagents` is pinned to an exact version because that is the
version the [subagents workspace](../../packages/subagents/package.json) is tested against. The
`pi-subagents-maintenance` skill in `.agents/skills/` describes how to update
it.
