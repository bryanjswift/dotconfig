# Patches

[`patch-package`](https://github.com/ds300/patch-package) applies these
patches on every `npm ci` or `npm install` in `config/pi`, through the
`postinstall` script. Both of its flags make the install fail instead of
continuing:

- `--error-on-fail` when a patch no longer applies.
- `--error-on-warn` when a patch applies but was saved for a different
  version of the package. This forces a review after every update: a new
  version can change what a patch relies on, as each section below says.

## `@nicknisi+pi-subagents+<version>.patch`

### Why it exists

`@nicknisi/pi-subagents` starts every child with no extensions, so
pi-automode and `require-gpg-unlocked.ts` don't see subagents' tool calls. Its
runtime, `@nicknisi/pi-shared`, already accepts a per-spawn `extensionPaths`
list (`SpawnOptions.extensionPaths`), but the package never passes one. The
patch lets the operator supply that list. `../extensions/subagents.ts` uses it
and explains which extensions it lists and why.

The list must come from the operator, never from the model. Don't add it as a
`dispatch` parameter or a profile field: the parent model could then leave
the guardrails out.

### What the patch must do

All changes are in the package's `index.ts`, the file `subagents.ts` imports.
pi runs it as TypeScript, so `dist/` doesn't need patching.

1. Export `OPERATOR_EXTENSION_PATHS_PATCH = 1`. `subagents.ts` refuses to load
   without it, so a missing patch disables `dispatch` instead of running
   children without guardrails.
2. Add `extensionPaths?: string[] | (() => string[])` to `SubagentsOptions`,
   the options object `subagents(pi, options)` takes. A function is called
   again for every child, so paths are looked up when the child starts.
3. Give every newly spawned child the operator's list in place of its own
   `extensionPaths`. In 0.8.5, every spawn (foreground and background
   `dispatch`, inline `&` tasks and `/again`) builds its options in
   `toSpawnOptions()`, so the patch changes that function's return value.
4. Give interrupted runs that are resumed on `session_start` the current
   list too, replacing the one stored with the run. If working out the list
   throws, skip resuming that run and show a warning.
5. If working out the list throws for a new child, let the error stop that
   spawn. Never fall back to starting the child without the list.

### Updating the package

1. Change the exact version of `@nicknisi/pi-subagents` in `package.json`
   and run `npm install`.
2. If the patch fails to apply, the install fails. Edit
   `node_modules/@nicknisi/pi-subagents/index.ts` until it does everything in
   the list above, then run `npx patch-package @nicknisi/pi-subagents` and
   delete the old patch file.
3. If the patch applies, patch-package warns that it was saved for another
   version and the install still fails, because of `--error-on-warn`; the
   patch is applied to `node_modules` all the same. Check that requirements 3
   and 4 still cover every place the new version spawns or resumes a child:
   search `index.ts` and the package's other files for `spawnDetached`,
   `resumeDetached` and `runtime.spawn`. Then run
   `npx patch-package @nicknisi/pi-subagents` to save the patch under the
   new version, delete the old patch file, and run `npm install` again to
   confirm it passes.
4. Run `npm run check`.
5. Check that the guardrails still work in a child and that the parent's
   classifier survives the child ending:
   - A child's bash call gets pi-automode `decision` entries in the
     `-pi-automode.jsonl` log next to the child's session file (when
     pi-automode's logging is on).
   - A child's `git commit` in a repository that requires signing, with the
     key locked, is blocked by the GPG check.
   - A classifier-checked call in the parent, made after the child ends, is
     allowed rather than failing.

Delete the patch and pass the list through the package's own option instead
if `@nicknisi/pi-subagents` gains an equivalent.

## `pi-claude-subscription+<version>.patch`

### Why it exists

`pi-claude-subscription` registers its models at load from a snapshot of
pi's Anthropic catalog that each release bundles (`src/catalog.ts`), and
adds newer models from pi's registry only on `session_start`. pi turns
`enabledModels` into the scoped model list at startup, before
`session_start`, and doesn't rebuild it. So a Claude model newer than the
snapshot is missing from the scoped list and from model cycling, and pi
warns `No models match pattern "claude-sdk/<model>"`, until the package
ships a new snapshot. `../extensions/claude-subscription.ts` loads the
patched copy.

### What the patch must do

The change is in the package's `src/index.ts`, which the wrapper imports.
The package ships only TypeScript source, so there's no `dist/` to patch.

1. Register the provider at load with `claudeModels(getBuiltinModels("anthropic"))`,
   importing `getBuiltinModels` from `@earendil-works/pi-ai/providers/all`.
   pi's extension loader resolves that import to pi's own copy, so the list
   matches the running pi and stays current with each pi upgrade.
2. Leave the `session_start` refresh in place. It still adds Anthropic
   models from pi's registry that the built-in catalog lacks.

### Updating the package

1. Change the exact version of `pi-claude-subscription` in `package.json`
   and run `npm install`. Check the lockfile diff too: the package depends
   on `@anthropic-ai/claude-agent-sdk` with a caret range, so an update can
   bring a new SDK and its bundled `claude` binary.
2. If the patch fails to apply, the install fails. Edit
   `node_modules/pi-claude-subscription/src/index.ts` until it does both
   things in the list above, then run `npx patch-package pi-claude-subscription`
   and delete the old patch file.
3. If the patch applies, the install still fails because of
   `--error-on-warn`, with the patch applied to `node_modules`. Check that
   the patched call is still the provider's first registration and that
   `claudeModels` still accepts pi's models. Then run
   `npx patch-package pi-claude-subscription`, delete the old patch file,
   and run `npm install` again to confirm it passes.
4. Run `npm run check`.
5. Start pi and check that it prints no `No models match pattern` warning
   for a `claude-sdk/` entry in `enabledModels`, and that `/model` lists the
   newest Claude model in its scoped tab.

Delete the patch and `../extensions/claude-subscription.ts`, and list the
package in pi's `packages` again, if a release registers its models from
pi's catalog at load. That also drops the Agent SDK update check that
`claude-subscription.ts` sets up (`../extensions/lib/claude-sdk-update-check.ts`):
it finds the SDK through this package's `node_modules`, so it can't follow
the package to `packages`. Decide then whether to keep loading the package
from here, unpatched, to keep the check.
