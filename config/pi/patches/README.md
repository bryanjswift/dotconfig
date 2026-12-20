# Patches

[`patch-package`](https://github.com/ds300/patch-package) applies these
patches on every `npm ci` or `npm install` at the repository root, through
the root package's `postinstall` script, which points it at this folder with
`--patch-dir config/pi/patches`. The extension workspaces' dependencies
are installed in the root's `node_modules`, where
the patches apply. Both of its flags make the install fail instead of
continuing:

- `--error-on-fail` when a patch no longer applies.
- `--error-on-warn` when a patch applies but was saved for a different
  version of the package. This forces a review after every update: a new
  version can change what a patch relies on, as each section below says.

## `pi-claude-subscription+<version>.patch`

### Why it exists

The patch makes two changes.

The first registers models from pi's own catalog.
`pi-claude-subscription` registers its models at load from a snapshot of
pi's Anthropic catalog that each release bundles (`src/catalog.ts`), and
adds newer models from pi's registry only on `session_start`. pi turns
`enabledModels` into the scoped model list at startup, before
`session_start`, and doesn't rebuild it. So a Claude model newer than the
snapshot is missing from the scoped list and from model cycling, and pi
warns `No models match pattern "claude-sdk/<model>"`, until the package
ships a new snapshot.

The second closes the `claude` process of each pi-automode classifier call
once the call returns. The classifier's detailed stage sends the
`classifier_decision` tool and ends on a call to it that never gets a
result. The provider keeps such a process for pi's tool results, and its
idle sweep skips processes waiting on tool calls, so each one stayed until
the pool grew past `maxSessions` (10 in `../claude-sdk.json`) and pushed it
out. A busy session left up to that many idle `claude` processes per pi
process, each with its own transcript under `~/.claude/projects/`.

[`claude-subscription`](../../../packages/claude-subscription/src/index.ts) loads the patched copy.

### What the patch must do

The package ships only TypeScript source, so there's no `dist/` to patch.

1. In `src/index.ts`, which the wrapper imports, register the provider at
   load with `claudeModels(getBuiltinModels("anthropic"))`, importing
   `getBuiltinModels` from `@earendil-works/pi-ai/providers/all`. pi's
   extension loader resolves that import to pi's own copy, so the list
   matches the running pi and stays current with each pi upgrade.
2. Leave the `session_start` refresh in place. It still adds Anthropic
   models from pi's registry that the built-in catalog lacks.
3. In `src/provider.ts` and `src/session.ts`, treat a request as one-shot
   when it has no tools, as the package already does, or when its
   `options.sessionId` starts with `pi-automode-`. pi-automode's
   `classifierCacheSessionId()` builds that id, and pi passes it through
   the `automode/same-provider-fast` route from `packages/automode-router/src/index.ts`
   unchanged. A one-shot request's process:
   - runs with `persistSession: false`,
   - stays out of the reuse pool, so it can't push out an idle session that
     pi will continue,
   - records no resume anchor,
   - is closed as soon as its step ends, even when that step ends on a
     tool call.

   Main-session requests carry pi's session id, so they keep their
   processes as before.

### Updating the package

1. Change the exact version of `pi-claude-subscription` in
   `packages/claude-subscription/package.json` and run `npm install` at the repository root.
   Check the root lockfile's diff too: the package depends on
   `@anthropic-ai/claude-agent-sdk` with a caret range, so an update can
   bring a new SDK and its bundled `claude` binary.
2. If the patch fails to apply, the install fails. Edit
   `node_modules/pi-claude-subscription/src/index.ts` at the repository root
   until it does both things in the list above, then run
   `npx patch-package --patch-dir config/pi/patches pi-claude-subscription`
   at the repository root and delete the old patch file.
3. If the patch applies, the install still fails because of
   `--error-on-warn`, with the patch applied to `node_modules`. Check that
   the patched call is still the provider's first registration and that
   `claudeModels` still accepts pi's models. Check that requirement 3 still
   covers each place the provider persists, pools, anchors or drops a
   session: search `src/provider.ts` and `src/session.ts` for
   `tools.length`, `persistSession`, `sessions.push`, `registry.put` and
   `drop(`. If pi-automode was updated too, check that
   `classifierCacheSessionId()` still starts its id with `pi-automode-`.
   Then run
   `npx patch-package --patch-dir config/pi/patches pi-claude-subscription`
   at the repository root, delete the old patch file, and run `npm install`
   there again to confirm it passes.
4. Run `moon run claude-subscription:check` at the repository root.
5. Start pi and check that it prints no `No models match pattern` warning
   for a `claude-sdk/` entry in `enabledModels`, and that `/model` lists the
   newest Claude model in its scoped tab.
6. With pi-automode on and a `claude-sdk` model selected, run a few
   commands the fast classifier sends on to the detailed stage. While pi
   waits between turns, `ps -axo pid,ppid,command | grep '[c]laude.*mcp__pi__classifier_decision'`
   should list no processes whose parent is that pi process.

Drop each change from the patch once a release covers it: the first if a
release registers its models from pi's catalog at load, the second if it
closes the processes of requests nothing continues. Once neither is left,
delete the patch, remove `packages/claude-subscription` and its entry in
`../package.json`, and list the package in pi's `packages` again. That
also drops the wrapper's Agent SDK update check (`src/claude-sdk-update-check.ts`):
it finds the SDK through this package's own dependency on
`pi-claude-subscription`, so it can't follow the package to `packages`.
Decide then whether to keep loading the package from here, unpatched, to
keep the check.
