---
name: pi-subagents-patch
description: Keep the local patch to @nicknisi/pi-subagents in config/pi working, so pi subagents keep running the GPG check and pi-automode. Use when updating @nicknisi/pi-subagents, pi or pi-automode; when patch-package fails on the @nicknisi/pi-subagents patch during `npm ci` or `npm install` in config/pi; when subagents.ts fails to load or the `dispatch` tool is missing; when changing which extensions subagents load; or when changing the `dispatch` text subagents.ts rewrites.
---

# Keeping the pi-subagents patch working

`config/pi/extensions/subagents.ts` loads `@nicknisi/pi-subagents` so
that every subagent runs `require-gpg-unlocked.ts` and pi-automode. The package
starts subagents with no extensions, so this depends on a local patch, applied
by patch-package on every `npm ci` or `npm install` in `config/pi`.

Paths below are relative to the repository root.

## Read first

- The `@nicknisi+pi-subagents+<version>.patch` section of
  `config/pi/patches/README.md`: why the patch exists, the five things it
  must do, and the steps for updating the package or recreating the
  patch with `npx patch-package @nicknisi/pi-subagents`. Treat its list of
  requirements as the specification.
- The header comment of `config/pi/extensions/subagents.ts`: which
  extensions subagents load, how they're found, how it fails closed, why
  `automode-router.ts` is left out, and why it rewrites parts of the
  `dispatch` tool's text (`DISPATCH_TEXT`).
- `config/pi/README.md`: setup (`npm ci`) and the version pins.

## What each change needs

- **Updating `@nicknisi/pi-subagents`:** follow "Updating the package" in
  `patches/README.md`. Expect the install to fail even when the patch applies,
  because `--error-on-warn` forces the review described there. Then run both
  checks below.
- **Updating pi:** update the pinned pi packages as `config/pi/README.md`
  describes, run `npm run check`, then run the check below. The package builds
  subagents from pi's SDK (`createAgentSession`, `DefaultResourceLoader`), so a
  pi update can change how children load extensions.
- **Updating pi-automode:** `subagents.ts` finds pi-automode through the source
  file of its `automode_inspect` tool. If that tool is renamed or removed,
  `dispatch` refuses to start subagents; update `AUTOMODE_TOOL` in
  `subagents.ts`. Run the check below.
- **Adding an extension to the subagents' list:** read the `subagents.ts`
  header first. An extension that registers something shared with the parent,
  such as a provider or virtual model, breaks the parent once the subagent
  ends. Subagents don't receive `session_start`. `DISPATCH_TEXT` names the
  extensions children load, so update its description text too. Run both
  checks below.
- **Changing `DISPATCH_TEXT`:** run the dispatch text check below.

## Don't

- Don't let the model choose the extension list: no `dispatch` parameter and
  no profile field for it (see "Why it exists" in `patches/README.md`).
- Don't add `automode-router.ts` to the subagents' list.
- Don't remove `--error-on-fail` or `--error-on-warn` from the `postinstall`
  script, or remove the `OPERATOR_EXTENSION_PATHS_PATCH` check in
  `subagents.ts`, to get past a failure. They exist so a broken patch disables
  `dispatch` instead of running subagents without guardrails.
- Don't edit `node_modules` without saving the patch again with
  `npx patch-package @nicknisi/pi-subagents`; the next install discards it.

## Checking the dispatch text

`subagents.ts` rewrites passages of the package's `dispatch` description,
prompt rules and refusal message, because the package's wording sent models
the wrong way (see its header comment). A passage the package no longer
contains is silently left unrewritten. Run this yourself; it makes no model
calls and starts no subagents:

```sh
node .agents/skills/pi-subagents-patch/scripts/check-dispatch-text.mjs
```

It exits 0 when every passage matched and was rewritten, and 1 otherwise.
For each passage it reports as missing, find the package's new wording in
`node_modules/@nicknisi/pi-subagents/index.ts` and update that `from`, and
its `to` if the meaning changed. Then read the package's whole `dispatch`
description, `promptGuidelines` and refusal message for new text that
contradicts what children get here, such as which tools or extensions they
have, and add a rewrite for it. You're done when the check passes and none
of that text contradicts the setup.

## Checking the guardrails

`scripts/check-guardrails.sh` (in this skill's directory) runs one `pi -p`
session with the user's normal pi setup in a scratch repository. It dispatches
a subagent that runs `echo` and a signed `git commit`, then reports whether:

- `dispatch` came from `subagents.ts`;
- pi-automode checked the subagent's calls (from its decision log);
- the GPG check blocked the subagent's commit;
- the parent's classifier still works after the subagent ends.

Ask the user to run it rather than running it yourself. It uses their pi
configuration and makes model calls, and pi-automode blocks agents from
reading its own logs. Afterwards, read `report.txt` in the run folder the
script prints; it exits 0 when passed, 1 when failed and 2 when inconclusive.
The pi-automode checks need its decision logging (`autoMode.log.enabled`)
turned on.

The subagent's commands are harmless on purpose. In an earlier version, the
parent's classifier refused to dispatch a task containing `curl --insecure`.
Keep commands that the classifier might treat as dangerous out of the
subagent's task.

The check doesn't cover resuming interrupted runs (requirement 4 in
`patches/README.md`); verify that by reading the patched code.
