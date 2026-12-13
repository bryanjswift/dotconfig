# pi extensions

A local [pi](https://pi.dev) package with personal extensions. pi loads each
`.ts` file directly in `extensions/`, and the `index.ts` of a folder one level
down, so a new extension only needs to be added there.

The examples below assume this repository is checked out at
`~/Documents/code/dotconfig`. Adjust the path if yours differs.

## Extensions

- `automode-router.ts` routes `@czottmann/pi-automode` classifier requests to
  a fast model from the session's own provider. Its header comment explains
  the settings it depends on.
- `claude-subscription.ts` loads
  [`pi-claude-subscription`](https://github.com/jkeskikangas/pi-claude-subscription),
  the `claude-sdk` provider for Claude models on the Claude subscription,
  from `node_modules` with a local patch that lists Claude models newer than
  the package's bundled snapshot when pi starts. The patch is described in
  [`patches/README.md`](patches/README.md); it needs `npm ci` (see Setup),
  and the package must not also be listed in pi's `packages`. It also runs
  `lib/claude-sdk-update-check.ts`, which warns once per pi launch when npm's
  `latest` `@anthropic-ai/claude-agent-sdk` is newer than the installed copy,
  whose bundled `claude` binary the provider runs. The lookup runs in the
  background, and a failed or slow lookup shows nothing. Its header comment
  explains why it compares with npm and not with the `claude` on `$PATH`.
- `delta/` records each session into a [Delta](https://delta.dev) thread
  that teammates can read and continue, and adds the `/delta` command. It's
  on by default; see [Delta](#delta). `SPEC.md` in its folder says what it
  records and what it doesn't.
- `delta-telemetry.ts` records OpenTelemetry metrics, under `pi.delta.*`,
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
- `lmstudio.ts` adds the `lmstudio` provider for LM Studio on
  `ncase.home.arpa:1234`, listing the models currently loaded there. Its
  header comment explains the host name and the request settings it relies
  on.
- `require-gpg-unlocked.ts` runs `../agents/hooks/require-gpg-unlocked.sh`
  before every bash tool call. See
  [`../agents/hooks/README.md`](../agents/hooks/README.md). If
  the script can't start or doesn't finish, every bash call is blocked until
  that's fixed.
- `subagent-telemetry.ts` records OpenTelemetry metrics for subagents,
  which `@grafana/agento11y-pi` doesn't see, with the same metric names and
  attributes it uses, plus `pi.subagent.*` attributes that tell subagent
  usage apart and a `pi.subagent.run.duration` histogram. It sends them where
  agento11y-pi sends its own, and only when agento11y-pi would. Its header
  comment lists the metrics and attributes. The `pi-subagent-telemetry`
  skill in `../../.agents/skills` keeps it matched to agento11y-pi after
  updates. It sends through the shared agento11y code described under
  [Telemetry](#telemetry).
- `subagents.ts` loads
  [`@nicknisi/pi-subagents`](https://github.com/nicknisi/pi-extensions/tree/main/packages/subagents),
  which adds the `dispatch` and `fleet` tools for running subagents, so that
  every subagent also runs `require-gpg-unlocked.ts` and pi-automode, and
  pi-exa when the parent session has it, through the package's
  `extensionPaths` option. It needs `npm ci` (see Setup).
  Its header comment explains which extensions subagents load and why, and
  why it rewrites parts of the `dispatch` tool's text to match. It also runs
  each `dispatch` call inside `lib/dispatch-context.ts`, so that
  `subagent-telemetry.ts` can tell which task started each child. pi doesn't
  load `lib/` as an extension.

## Shared code

`extensions/lib/` holds code that more than one extension uses. pi doesn't
load it as an extension, so it must never get an `index.ts` or a
`package.json` with a `pi` field. pi loads each extension with its own module
loader, so each extension that imports a `lib/` file gets its own copy of it,
and a reload makes new copies: a variable in a `lib/` module isn't shared
between extensions. What has to be shared, such as the current `dispatch`
call in `lib/dispatch-context.ts`, goes on `globalThis` under a
`Symbol.for` key.

### Telemetry

`lib/agento11y-settings.ts`, `lib/agento11y-tags.ts` and
`lib/agento11y-pipeline.ts` copy how `@grafana/agento11y-pi` reads its
settings, works out its tags and builds its exporter, so that an extension
can send metrics of its own where agento11y-pi sends its, under the same
conditions and with the same tags. `subagent-telemetry.ts` and
`delta-telemetry.ts` send through them, each with a pipeline of its own.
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
cd ~/Documents/code/dotconfig/config/pi
npm ci
pi install ~/Documents/code/dotconfig/config/pi
```

pi doesn't install dependencies for a local package, and `subagents.ts` and
`claude-subscription.ts` import their packages from `node_modules`. `npm ci`
also applies the patches in `patches/`. Without it, those two fail to load:
`dispatch` and the `claude-sdk` provider aren't available, and the other
extensions still load. Run `npm ci` again after pulling changes to
`package-lock.json` or `patches/`.

This adds the package to `packages` in `~/.pi/agent/settings.json`. pi loads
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

## Delta

[`extensions/delta/SPEC.md`](extensions/delta/SPEC.md) is the specification:
what the extension is expected to do, the order of its priorities, and its
known limits. A change to its behaviour updates that file in the same commit.

`extensions/delta/` needs the `delta` command-line tool, installed and signed
in:

```sh
delta auth login
```

It's on unless it's turned off, either with `PI_DELTA=0` in the environment
or with this in `~/.pi/agent/delta.json`:

```json
{ "enabled": false }
```

`PI_DELTA=1` turns it on even when the file turns it off. It stays inactive
in a `--no-session` session, and in a session that another running pi process
is already syncing. On a computer where `delta` isn't installed it sends
nothing and says nothing, not even at exit about what wasn't sent, and
records no subagents: the footer shows `Δ○`, and `/delta status` says
that `delta` can't be run. The session's own records are still journalled.

It sends nothing on its own. A session is uploaded when its checkout's
`.delta/settings.json` chooses a syncing [mode](#modes), or when you run
`/delta share` in it. The upload holds the conversation
(messages, thinking, tool calls with their inputs and outputs, images) and
the checkout's files, including uncommitted and untracked ones, but not
Git-ignored files. A reply and its thinking appear while the model writes
them, updated about once a second (`streamIntervalMs`), and less often as
they grow.

File sync is two-way. When a thread is shared, a teammate's edits in it change
the files in your working tree.

The extension also tells Delta when each tool call runs, so that `delta blame`
can name the call that changed a line. This covers every tool except pi's
read-only `read`, `grep`, `find` and `ls`, and only while the checkout's files
are syncing. With it on, pi waits for one short `delta` command (tens of
milliseconds) before each tool call that can write files, and for no longer
than a second: after that the tool runs, and that call may go unattributed.
When several tool calls that can write files run at once, Delta credits each
of them with the others' edits too. If telling Delta that a call ended fails,
pi tells it again whenever a run ends and when it reconnects, and until then
edits are credited to that call too and `/delta status` says so. If the
command fails or times out three times in a row, the session stops
attributing edits and says so once. `"attributeEdits": false` in `delta.json`
turns this off.

Other participants' messages appear in the transcript as a Delta block and are
added to the agent's context, but don't start a turn. Those that arrive while
the agent is working are added when it finishes, with a notice that they're
waiting. If someone takes over the turn in Delta, pi stops.

### Modes

| Mode           | What a session does                      |
| -------------- | ---------------------------------------- |
| `manual`       | Sends nothing until `/delta share`.      |
| `private`      | Syncs, and only you can see it.          |
| `organization` | Syncs, and your organization can see it. |

Each repository chooses in `.delta/settings.json` at the checkout root. The
extension reads that file and never writes it:

```json
{ "threads": { "mode": "organization", "organization": "ORGANIZATION_ID" } }
```

Both keys are optional. Without the file, or when it names no mode, the mode
is `manual`, so a repository syncs only once its file says `private` or
`organization`. `defaultMode` in `~/.pi/agent/delta.json` changes that for
every checkout on this computer. Outside a Git checkout with a remote the
mode is `manual`, whatever either file says. An invalid file also means
`manual`, with a warning.

The setting applies to new sessions. A session that has a thread keeps
syncing, unless it's paused, whatever its repository's setting says: one
started before the setting became `manual` or invalid, and one shared with
`/delta share` in a `manual` repository. `/delta status` then says the
repository's setting is manual and that this session is still syncing because
it already has a thread, and a one-time notice says the same. `/delta pause`
stops it.

### Footer

The footer shows `Δ` and one symbol, and `/delta status` has the detail:

| Footer | Meaning                                                                                                                                                         |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Δ●`   | Connected. The conversation and the checkout's files are syncing.                                                                                               |
| `Δ◐`   | Connected, but only the conversation is syncing: the session is in a Git checkout with a remote that couldn't be mounted. A notice gives the reason once.       |
| `Δ◉`   | Connected, and your organization can see the thread, as far as the session knows: a share made in the Delta app shows once `/delta status` has asked Delta.     |
| `Δ◌`   | Connecting.                                                                                                                                                     |
| `Δ○`   | Not connected: the mode is `manual`, nothing has been sent yet, Delta can't be reached, `delta` isn't installed, or another pi process is syncing this session. |
| `Δ‖`   | Paused.                                                                                                                                                         |
| `Δ!`   | Signed out, the `delta` version doesn't fit, or an error.                                                                                                       |

A number after the symbol counts the records waiting to be sent. Connected,
it appears from 10 up.

When Delta can't be reached, the footer shows `Δ○` from the first command
that fails, and pi keeps trying to reconnect for as long as the session
runs, waiting longer each time, up to a minute. It sends what is queued once
it's back; nothing is needed from you, and `/delta resume` tries at once.
Only a problem that can't pass by itself, such as being signed out, shows
`Δ!`.

With `"footer": "words"` in `~/.pi/agent/delta.json` the state is spelled out
after the `Δ`: `Δ synced`, `Δ synced (org)`, `Δ synced, no file sync`,
`Δ connecting`,
`Δ not shared`, `Δ offline`, `Δ paused (3 queued)`, `Δ signed out` and so on.

### Commands

| Command                                    | What it does                                                                                                                                                                                                              |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/delta` or `/delta status`                | Shows the mode, the thread's link and visibility, the visibility saved for new threads if you chose one unlike the mode's, upload and file sync state, edit attribution, subagent threads, queued records and any error.  |
| `/delta share`                             | Asks whether only you or your organization should see the session, and confirms before sharing with the organization.                                                                                                     |
| `/delta share org`                         | Shares with your organization, after confirming.                                                                                                                                                                          |
| `/delta share private`                     | Syncs the session for you only. If the thread may already be visible to your organization, waits up to about 10 seconds for Delta to finish uploading it, then makes it private, and says so if it couldn't confirm that. |
| `/delta share a@example.com b@example.com` | Invites those people, after confirming, and says which addresses Delta invited and which it refused.                                                                                                                      |
| `/delta unshare`                           | Makes the thread private again, as `/delta share private` does. Invited people keep access, and syncing continues. Before the session has a thread, saves private for threads it creates from then on.                    |
| `/delta pause`                             | Stops sending and file sync. What is said while paused stays on this computer, also across restarts, until `/delta resume`.                                                                                               |
| `/delta resume`                            | Starts again and sends what was held back. Also retries after an error, and reconnects at once while Delta can't be reached.                                                                                              |

Without a UI, as in `pi -p`, `/delta share` needs `org`, `private` or
addresses, and doesn't ask for confirmation.

### Subagents

A subagent that `dispatch` starts is recorded as a child thread of the
session's thread, named after its task, with its own conversation and tool
calls as for a session. Delta shows it under the session's thread.

Whether a subagent is recorded is decided when it starts, and doesn't change
while it runs:

- If the session is syncing then, the subagent is recorded until it
  finishes. `/delta pause` doesn't stop it, but its file edits, which go
  through the session's mounted checkout, wait for `/delta resume` like the
  session's own, and aren't attributed to it.
- If the session is paused then, or is a `manual` session that hasn't been
  shared, nothing of the subagent is kept: no journal, and no thread later
  when the session is shared or resumed.

A child thread has the same audience as the session's thread: sharing the
session shares its subagents, and making it private makes them private. The
extension never shares or unshares a child thread itself.

A subagent working in the session's checkout has its tool calls attributed
in `delta blame` to its own thread, and the session's `dispatch` call isn't
captured, so the session isn't credited with the subagent's edits. A
subagent's thread is set up when it starts, so a tool call of its that can
write files may wait for that, up to five seconds in all. A
subagent started with `worktree: true` edits a separate checkout, which
Delta doesn't see: its edits reach Delta only once its patch is applied in
the session's checkout, and are then not attributed to it.

A subagent shows no footer, takes no part in other participants' messages,
and doesn't stop the session if its thread has a problem. The session shows
one notice for the first such problem. If someone takes over a subagent's
turn in Delta, the subagent stops. When the session exits, it closes its
subagents' turns and waits for their records as for its own, within the same
`shutdownFlushMs`; what is left is sent the next time the session starts.

`/delta status` says how many subagent threads the session has recorded and
how many subagents are recording now. A subagent whose thread Delta couldn't
create is counted apart, with the number of its records waiting. Until the
session has seen a subagent, it says that no subagents package was found if
pi lacks the package's commands; a subagent that starts anyway is recorded
like any other. If recording subagents can't start, the session still syncs,
and the line says why and what to do about it. That includes another
extension having stored something that isn't a map where the subagents
package keeps the extensions its subagents load: it is left as it is. A
subagent's own session file, opened with `pi --session`, isn't recorded:
`/delta status` there says it is a subagent's session.
`"recordSubagents": false` in `delta.json` turns this off; the session's
`dispatch` calls are then attributed like any other tool call.

### Local state

Conversation records are journalled under `~/.pi/agent/delta/` before they're
sent, in every mode and while paused, so that being offline or a crash
doesn't lose them. Durability across a power loss isn't promised. The
journals are plain text. Those of sessions that never got a thread are
deleted after `journalRetentionDays` (30 by default) without changes, except
a subagent's that still holds records to send.

When pi exits, it waits up to `shutdownFlushMs` for Delta to acknowledge
what's queued, and stops waiting early when waiting can't help (signed out,
offline, paused, sending not allowed, or a refusal from Delta that can't be
noted in the journal); then pi exits at once. Records
still unsent are reported in one line on stderr (unless `delta` can't be
run) and sent when the session is resumed. If pi exited partway through a turn and Delta has ended that turn
since, Delta refuses the rest of it, so the rest is recorded again as a new
turn, with the same messages and tool calls. That includes what pi handed to
Delta without hearing back: Delta answers a record sent twice the same way
whether it stored or refused it, so pi records it again, and what Delta
already has stays as it was; the notice then says that pi can't tell
whether Delta had it. A tool call whose start Delta stored in a turn
that ended before its result arrived shows without its result, because
Delta refuses the result in every later turn. Starting a turn takes over
whichever turn is running in the thread, so that new turn, any turn an
earlier pi left unsent, any turn pi handed to Delta without hearing back
before the connection was lost, and any run that ended while the session
was paused, waits until nobody else is running one, or until pi starts a
run of its own; `/delta status` says when records wait
for this. At exit, pi doesn't wait for such records while Delta reports a
turn running, nor while Delta still hasn't reported whether one is two
seconds after pi started waiting. What reaches Delta
after someone else took over a turn while pi was running it isn't recorded,
as Delta intends, and a notice says so; the pi session still has it.

### Diagnostic log

When the extension seems to have done something odd, its diagnostic log says
what it did and when, one JSON object per line. `/delta status` gives the
file's path. The log holds nothing said in the session, nothing of the
checkout and no error's text: only IDs, counts, times and durations, flags,
fixed words such as states, steps and roles, the names of `delta` commands,
a file and line of the extension's code that a caught error's stack names,
and codes, signal names and the thread's visibility as Delta, `delta`, Node
or pi gave them, or `other` or nothing when one doesn't have the shape of
one. A session's log takes at most 2 MiB and is deleted with the session's
other files. Other extensions get the same entries on pi's event bus, on the
channel `delta:diagnostics`. `extensions/delta/SPEC.md` (S12.5 to S12.8,
S13.6, S13.7) has the details. For example:

```sh
# The latest log; /delta status names the current session's.
log=$(ls -t ~/.pi/agent/delta/*.diagnostics.jsonl | head -n 1)
# What did the connection do?
jq -c 'select(.type == "state") | [.time, .shown, .conn, .files, .errorCode]' "$log"
# Which delta commands failed, and with what code?
jq -c 'select(.type == "command" and .ok == false) | [.time, .command, .code]' "$log"
# Where did exiting pi spend its time?
jq -c 'select(.type == "exit") | [.step, .ms, .left, .owed]' "$log"
```

A log that would pass 1 MiB begins a new file, and the part before it is
kept beside it as `<session id>.diagnostics.1.jsonl`. With `stateDir` set
in `delta.json`, the logs are in that folder instead, and `/delta status`
gives the path.

#### What each entry holds

The `type` names and field names below stay as they are, so that other
tools can count and time what the extension did: each count, sequence,
duration and process ID is a JSON number. A field with no value is left
out. Every entry has these fields:

| Field      | Holds                                                                                                                                                                                                                       |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `v`        | The entry's format: `1`.                                                                                                                                                                                                    |
| `n`        | Its number in the order the log puts its entries out, from 1 each time the session's log is opened in this pi process. A number can be missing from the file. A recorded subagent's entries are numbered with its parent's. |
| `time`     | When it was noted, in ISO 8601 form, in UTC.                                                                                                                                                                                |
| `pid`      | pi's process ID.                                                                                                                                                                                                            |
| `session`  | The ID of the session whose log it is, when it has an ID's shape.                                                                                                                                                           |
| `subagent` | In a recorded subagent's entries: the subagent's session ID.                                                                                                                                                                |
| `type`     | One of the types below.                                                                                                                                                                                                     |

Where an entry says "the counts", it also has `queued` (the records
`/delta status` shows as queued; one can already be in the thread), `acked`
(the last sequence Delta acknowledged) and `handed` (the highest sequence the
session counts as handed to `thread append`; it is advanced before the write,
so it can be ahead of what `thread append` was given).

| `type`       | Noted when                                                                                                                                                                                                                                                | Fields                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start`      | The log begins for a session or a recorded subagent.                                                                                                                                                                                                      | `role` (`session`, `subagent`), `thread`, `paused`, `recovered` (a turn was found open in the journal), `orphans` (children of earlier pi processes still listed), `waitingFrom` (the sequence a saved wait for somebody else's turn holds from), the counts. The thread and the counts are as loaded, before the session closes an open turn or moves to a new thread.                                                                               |
| `mode`       | The session's mode is decided.                                                                                                                                                                                                                            | `mode` (`manual`, `private`, `organization`), `from` (`settings`, `default`, `no_remote`, `invalid`), `mountable`.                                                                                                                                                                                                                                                                                                                                    |
| `state`      | The session refreshes its status line and finds a change in what it compares: the fields here other than the counts, and some things that aren't fields, such as the thread's link and an error's text. Not everything `/delta status` shows is compared. | `shown` and `conn` (a connection state, such as `connected` or `offline`), `paused`, `pausing`, `files` (`off`, `starting`, `mounted`, `failed`, `unavailable`), `audience` (`private`, `organization`, `other`), `visibility`, `thread`, `generation`, `waitingForTurn`, `error`, `errorCode`, the counts.                                                                                                                                           |
| `command`    | A one-shot `delta` command ends.                                                                                                                                                                                                                          | `command` (such as `thread create`), `ms`, `ok`, `code` and `retryable` (when it failed), `child` (on `thread create`: whether the thread is a subagent's), `addresses` (on `thread invite`: how many).                                                                                                                                                                                                                                               |
| `process`    | A long-lived `delta` process starts, is asked to stop, prints an error, or exits.                                                                                                                                                                         | `process` (`append`, `watch`, `mount`), `event` (`start`, `stop`, `error`, `exit`), `childPid`; on `start` of `append` and `watch`, `thread`; on `stop`, `how` (`end_input`, a signal's name or `other`) and `now`; on `error`, `code` and `retryable`; on `exit`, `exitCode`, `signal`, `code`, `ms`, `asked` and, for `append`, `receipts` (`recorded`, `duplicate`, `fenced`, `other`) and `answeredThrough`.                                      |
| `refused`    | Delta refused a record as `fenced`, as it does once somebody else took over its turn.                                                                                                                                                                     | `sequence`, `turn`.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `caught`     | The extension caught an error (S12.5 names which).                                                                                                                                                                                                        | `where` (such as `journal-write`), `name`, `code`, `at` (a file of the extension and a line).                                                                                                                                                                                                                                                                                                                                                         |
| `exit`       | pi's exit begins, and each of its steps ends.                                                                                                                                                                                                             | `step` (`begin`, `captures`, `flush`, `commands`, `teardown`, `stopping`, `reads`, `end`); `waitMs` and the counts on `begin`; `ms` on the others; `left` and `owed` on `flush`; `totalMs` and the counts on `end`.                                                                                                                                                                                                                                   |
| `retry`      | The extension waits before trying again (S12.8 says which waits).                                                                                                                                                                                         | `what` (`connect`, `watch`, `send`, `mount`, `mount_restart`), `ms` (the wait), `attempt` (the extension's own count of failures for that kind of wait; S12.8 says what it isn't).                                                                                                                                                                                                                                                                    |
| `turn_wait`  | Records start or stop waiting for somebody else's turn.                                                                                                                                                                                                   | `event` (`set`, `end`), `from` (the first sequence waiting), `reason` on `end` (`idle`, `own_run`, `new_thread`).                                                                                                                                                                                                                                                                                                                                     |
| `takeover`   | A run of pi's that isn't held by a pause starts while the session goes by a report of the thread's turn other than `idle`, or somebody else takes over pi's run.                                                                                          | `by` (`self`: such a run of pi's started, and a turn then running may have been pi's own; `other`: somebody else takes over pi's run while it is going in pi), `turn` (pi's turn's sequence).                                                                                                                                                                                                                                                         |
| `rerecord`   | The journal has been rewritten to record records again in a new turn.                                                                                                                                                                                     | `from` (the sequence they start from), `records` (how many the journal holds from there), `marked` (a count of records marked to be recorded again, as the rewrite counts them: not every marked record is counted, and not every one counted is recorded again).                                                                                                                                                                                     |
| `generation` | The session moves to a new thread.                                                                                                                                                                                                                        | `generation`, `reason` (`journal_lost`, `state_lost`, `sequence_gap`).                                                                                                                                                                                                                                                                                                                                                                                |
| `pause`      | `/delta pause` or `/delta resume`, or what a pause does.                                                                                                                                                                                                  | `event` (`asked`, `takes_effect`, `sending_stopped`, `resumed`); `left` on `sending_stopped` (records that could be sent and were left unsent, as the pause last counted them); `wasPaused` on `resumed` (whether a pause had been asked for, in effect or not).                                                                                                                                                                                      |
| `orphans`    | The session found children that a pi process which ended left running.                                                                                                                                                                                    | `of` (`own`: this session's; `others`: other sessions'), `found`, `exited` (had exited, or now have this pi's process ID), `notDelta` (the command line didn't match the `delta` binary now configured and the kind and target recorded for the child), `unknown` (couldn't be checked), `stopped` (seen gone after `SIGTERM` was tried), `killed` (seen gone only after `SIGKILL` was tried), `running` (not seen to exit while the session waited). |
| `log`        | The log itself: a new part begun, or entries left out.                                                                                                                                                                                                    | `rotated` (`true`), or `dropped` (how many entries were left out).                                                                                                                                                                                                                                                                                                                                                                                    |

`extensions/delta/SPEC.md` (S12.5, S12.8) says when exactly each is noted.

### Settings

`~/.pi/agent/delta.json` takes these keys, all optional:

| Key                    | Default     | Meaning                                                                                       |
| ---------------------- | ----------- | --------------------------------------------------------------------------------------------- |
| `enabled`              | `true`      | `false` turns the extension off.                                                              |
| `defaultMode`          | `"manual"`  | The mode for a checkout with a remote whose settings name none. `"manual"` or `"private"`.    |
| `remoteActivity`       | `"context"` | `"off"` keeps other participants' activity out of the agent's context.                        |
| `toolOutputLimit`      | `100000`    | Bytes of output sent per tool call.                                                           |
| `footer`               | `"symbol"`  | `"words"` spells the footer's state out after the `Δ`.                                        |
| `attributeEdits`       | `true`      | Lets `delta blame` name the tool call behind an edit. pi waits briefly before such calls.     |
| `recordSubagents`      | `true`      | Records each subagent as a child thread of the session's thread. See [Subagents](#subagents). |
| `diagnosticLog`        | `true`      | A log of what the extension did, not what was said. See [Diagnostic log](#diagnostic-log).    |
| `streamIntervalMs`     | `1000`      | How often a reply is sent while it streams, at most. 0 sends it only when it ends.            |
| `participateName`      | `"pi"`      | The name collaborators see for this session.                                                  |
| `deltaBinary`          | `"delta"`   | The `delta` executable to run, or a wrapper script that runs it.                              |
| `stateDir`             | `"delta"`   | Where journals and state go, relative to `~/.pi/agent`.                                       |
| `shutdownFlushMs`      | `15000`     | How long exiting pi waits for queued records to be acknowledged. 0 to 300000.                 |
| `journalRetentionDays` | `30`        | Days without changes after which a never-shared session's journal is deleted. At least 1.     |

`extensions/delta/config.ts` has the rest.

### Known gaps

- `!` and `!!` shell commands, compaction and branch summaries, and other
  extensions' messages aren't recorded.
- A tool call appears in Delta once the model has written it, not while its
  input streams. A reply's text after a tool call in the same message appears
  only when the message ends. Once a reply passes 65,536 characters it stops
  updating: what was already shown stays until the finished message replaces
  it. A reply streams only while nothing else is waiting to be sent.
- A subagent started with `worktree: true` isn't credited in `delta blame`
  with its edits, which reach Delta only when its patch is applied.
- Anything said before the extension was turned on isn't sent.
- pi can't join a thread that somebody else started.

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

## Type-checking

pi runs the TypeScript directly, so this is only for development. After
`npm ci` (see Setup):

```sh
npm run check
```

This checks every extension, then checks `extensions/delta/` again with its
own `tsconfig.json`. That one also rejects TypeScript that Node can't run by
removing the types, such as `enum`, because the tests there run under Node
without a compile step. The rule isn't on for the whole package because
`@nicknisi/pi-subagents`, which `extensions/subagents.ts` imports as
TypeScript source, uses such syntax.

The pi packages are pinned in `devDependencies` to the installed pi version,
so they provide the matching types. Update those pins when pi is upgraded.
They are also `peerDependencies` with `"*"`: pi supplies them at runtime, and
listing them in `dependencies` would load a second copy. `pi-tui` and
`typebox` are there because `@nicknisi/pi-subagents` imports them.

`@nicknisi/pi-subagents` is pinned to an exact version because that is the
version `extensions/subagents.ts` is tested against. The
`pi-subagents-maintenance` skill in `.agents/skills/` describes how to update
it.

## Tests

Only `extensions/delta/` has tests. They run against a fake `delta`, so they
need neither Delta nor an account:

```sh
npm test
```
