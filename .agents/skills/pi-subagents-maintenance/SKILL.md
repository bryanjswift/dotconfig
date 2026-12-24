---
name: pi-subagents-maintenance
description: Keep pi subagents started through packages/subagents running the GPG check and pi-automode. Use when updating @nicknisi/pi-subagents, pi or pi-automode; when the extension fails to load or the `dispatch` tool is missing; when changing which extensions subagents load; or when changing the `dispatch` text the wrapper rewrites.
---

# Maintaining pi subagents

`packages/subagents/src/index.ts` loads `@nicknisi/pi-subagents` and
passes it an `extensionPaths` list, so that every subagent runs
`@dotconfig/require-gpg-unlocked` and pi-automode. The package applies the list to
every child it starts or resumes. This skill keeps that true across updates.

Paths below are relative to the repository root.

## Read first

- The header comment of `packages/subagents/src/index.ts`: which
  extensions subagents load, how they're found, how it fails closed, why
  `automode-router` is left out, and why it rewrites parts of the
  `dispatch` tool's text (`DISPATCH_TEXT`).
- `config/pi/README.md`: setup (`npm ci`) and the version pins.

## What the guardrails depend on

Since 0.9.0, the package:

1. calls the `extensionPaths` function again for every child: foreground
   and background `dispatch`, inline `&` tasks, `/again`, and interrupted
   runs resumed on `session_start`;
2. puts that list ahead of anything a task supplies, so nothing the model
   controls (a `dispatch` parameter or a profile field) removes it;
3. doesn't start a child when the function throws or any listed extension
   fails to load, and leaves a resumed run interrupted so it's tried again.

## What each change needs

- **Updating `@nicknisi/pi-subagents`:**
  1. Set the new version, exact, in `packages/subagents/package.json`, and
     the `@nicknisi/pi-shared` version it depends on, exact, in
     `packages/subagent-telemetry/package.json`. Then run `npm install` at
     the repository root. They stay exact because those are the versions the
     extensions are tested against, and they match so that npm installs one
     copy of pi-shared.
  2. Read the package's `CHANGELOG.md`, and `@nicknisi/pi-shared`'s if its
     version changed too, for every release since the old version. Look for
     changes to the three behaviours above, for any new way for a task
     or profile to set a child's extensions, and for any new way to start a
     child with the parent's conversation. If you find one, stop and tell
     the user before going on.
  3. Run `moon run subagents:check`. It fails if `SubagentsOptions` no
     longer has `extensionPaths`.
  4. Run both checks below.
- **Updating pi:** update the pinned pi packages as `config/pi/README.md`
  describes, run `moon run :build --concurrency 1`, then run the guardrail
  check below. The
  package builds subagents from pi's SDK (`createAgentSession`,
  `DefaultResourceLoader`, `DefaultPackageManager`), so a pi update can
  change how children load extensions.
- **Updating pi-automode:** The wrapper finds pi-automode through the source
  file of its `automode_inspect` tool. If that tool is renamed or removed,
  `dispatch` refuses to start subagents; update `AUTOMODE_TOOL` in
  `packages/subagents/src/index.ts`. Run the guardrail check below.
- **Adding an extension to the subagents' list:** read the wrapper's
  header first. An extension that registers something shared with the parent,
  such as a provider or virtual model, breaks the parent once the subagent
  ends. Subagents don't receive `session_start`. An extension that fails to
  load stops every subagent. `DISPATCH_TEXT` names the extensions children
  load, so update its description text too. Run both checks below.
- **Changing `DISPATCH_TEXT`:** run the dispatch text check below.

## Don't

- Don't let the model choose the extension list: no `dispatch` parameter and
  no profile field for it. The parent model could then leave the guardrails
  out.
- Keep each child's context clean: its task carries everything it needs.
  `packages/subagents/src/clean-context.ts` takes the package's `fork` option
  away for this reason; ask the user before offering it.
- Don't add `automode-router` to the subagents' list.
- Don't lower `EXTENSION_PATHS_VERSION` or remove the version check in
  the wrapper to get past a failure. Older versions of the package ignore
  `extensionPaths`, so they would run subagents without guardrails.

## Checking the dispatch text

The wrapper rewrites passages of the package's `dispatch` description,
prompt rules and refusal message, because the package's wording sent models
the wrong way (see its header comment). A passage the package no longer
contains is silently left unrewritten. Run this yourself; it makes no model
calls and starts no subagents:

```sh
node .agents/skills/pi-subagents-maintenance/scripts/check-dispatch-text.mjs
```

It exits 0 when every passage matched and was rewritten and the `fork` option
is hidden, and 1 otherwise.
For each passage it reports as missing, find the package's new wording in
the entry the wrapper imports, `@nicknisi/pi-subagents`'s `dist/index.js`,
and update that `from`, and its `to` if the meaning changed. Then read the package's whole `dispatch`
description, `promptGuidelines` and refusal message for new text that
contradicts what children get here, such as which tools or extensions they
have, and add a rewrite for it. You're done when the check passes and none
of that text contradicts the setup.

## Checking the guardrails

`scripts/check-guardrails.sh` (in this skill's directory) runs one `pi -p`
session with the user's normal pi setup in a scratch repository. It dispatches
a subagent that runs `echo` and a signed `git commit`, then reports whether:

- `dispatch` came from this checkout's `packages/subagents/src/index.ts`;
- pi-automode checked the subagent's calls (from its decision log);
- the GPG check blocked the subagent's commit;
- the parent's classifier still works after the subagent ends.

Ask the user to run it rather than running it yourself. It uses their pi
configuration and makes model calls, and pi-automode blocks agents from
reading its own logs. Afterwards, read `report.txt` in the run folder the
script prints; it exits 0 when passed, 1 when failed and 2 when inconclusive.
The pi-automode checks need its decision logging (`autoMode.log.enabled`)
turned on.

pi loads `config/pi` from the `packages` entry in
`~/.pi/agent/settings.json`, normally the main checkout, whichever checkout
the script runs from. The report fails when `dispatch` came from another
checkout. To check a change in a linked worktree, tell the user to run
`npm ci` at the worktree's root, point that entry at its `config/pi` for the
run, and point it back afterwards; or to run the check from the main checkout
once the change is there.

The subagent's commands are harmless on purpose. In an earlier version, the
parent's classifier refused to dispatch a task containing `curl --insecure`.
Keep commands that the classifier might treat as dangerous out of the
subagent's task.

The check doesn't cover resuming interrupted runs; verify that by reading
the package's code, in the repository root's `node_modules`: the
`session_start` handler in `@nicknisi/pi-subagents/index.ts` and
`spawnChild()` in `@nicknisi/pi-shared/subagents.ts`.
