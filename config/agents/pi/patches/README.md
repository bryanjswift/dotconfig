# Patches

[`patch-package`](https://github.com/ds300/patch-package) applies these
patches on every `npm ci` or `npm install` in `config/agents/pi`, through the
`postinstall` script. Both of its flags make the install fail instead of
continuing:

- `--error-on-fail` when a patch no longer applies.
- `--error-on-warn` when a patch applies but was saved for a different
  version of the package. This forces a review after every update: a new
  version can add a way to start children that the patch doesn't cover.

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
