// Checks that every passage packages/subagents/src/index.ts rewrites in the
// `dispatch` tool (its DISPATCH_TEXT) still appears in the installed
// @nicknisi/pi-subagents. The wrapper leaves a passage that no longer matches
// as it is, without an error, so a package update can silently bring back the
// text that misleads models. See ../SKILL.md for when to run it.
//
// Loads the package unwrapped with a stub `pi`, reads the `dispatch`
// description and prompt rules it registers, and runs `dispatch` on one task
// that it refuses before starting any child, to get the refusal text. Then
// checks the same through the wrapper, to confirm the rewrites apply, and that
// the wrapper hides the package's `fork` option. Makes no model calls and starts no subagents. The package's runtime files go to a
// temporary directory, so its startup cleanup never touches real runs.
//
// Usage: node check-dispatch-text.mjs [repository root]
//   (default: the repository this script is in)
//
// Exit status: 0 every passage matched and was rewritten and `fork` is hidden,
// 1 otherwise.

import {mkdtempSync, rmSync} from 'node:fs';
import {createRequire, findPackageJSON} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(
  process.argv[2] ?? path.join(here, '..', '..', '..', '..'),
);
const piDir = path.join(root, 'config', 'pi');
const stateDir = mkdtempSync(path.join(os.tmpdir(), 'check-dispatch-text-'));
process.env.PI_SUBAGENTS_DIR = stateDir;

// pi loads extensions through jiti; use the copy that config/pi's pinned
// pi-coding-agent depends on.
const piPackage = pathToFileURL(path.join(piDir, 'package.json')).href;
const piCodingAgent = findPackageJSON(
  '@earendil-works/pi-coding-agent',
  piPackage,
);
if (piCodingAgent === undefined) {
  console.error("Check couldn't run: run npm ci at the repository root.");
  process.exit(1);
}
const {createJiti} = createRequire(piCodingAgent)('jiti');
const entry = path.join(root, 'packages/subagents/src/index.ts');
const jiti = createJiti(entry);

async function dispatchText(load) {
  const tools = [];
  const pi = new Proxy(
    {},
    {
      get: (_target, prop) =>
        prop === 'registerTool'
          ? (tool) => tools.push(tool)
          : prop === 'getAllTools'
            ? () => []
            : () => {},
    },
  );
  load(pi);
  const dispatch = tools.filter((tool) => tool.name === 'dispatch').at(-1);
  if (!dispatch) throw new Error('no `dispatch` tool was registered');
  const refused = await dispatch.execute(
    'check',
    {tasks: [{task: 'check', tools: ['edit']}]},
    undefined,
    undefined,
    {cwd: stateDir, hasUI: false},
  );
  return {
    taskOptions: Object.keys(
      dispatch.parameters.properties.tasks.items.properties,
    ),
    description: dispatch.description,
    promptGuidelines: (dispatch.promptGuidelines ?? []).join('\n'),
    result: JSON.stringify(refused),
  };
}

let failed = false;
try {
  // The same entry the wrapper imports.
  const pkg = await jiti.import('@nicknisi/pi-subagents');
  const ext = await jiti.import(entry);
  const original = await dispatchText((pi) => pkg.default(pi));
  const rewritten = await dispatchText((pi) => ext.default(pi));
  for (const [part, rewrites] of Object.entries(ext.DISPATCH_TEXT)) {
    for (const {from} of rewrites) {
      // The result is compared as JSON, so look for the passage JSON-escaped.
      const needle =
        part === 'result' ? JSON.stringify(from).slice(1, -1) : from;
      const found = original[part].includes(needle);
      const applied = !rewritten[part].includes(needle);
      if (!found || !applied) failed = true;
      const status = !found
        ? 'MISSING from the package'
        : applied
          ? 'ok'
          : 'NOT REWRITTEN';
      console.log(`${status.padEnd(25)} ${part}: ${from.slice(0, 70)}…`);
    }
  }
  const forkFound = original.taskOptions.includes('fork');
  const forkHidden = !rewritten.taskOptions.includes('fork');
  if (!forkFound || !forkHidden) failed = true;
  const forkStatus = !forkFound
    ? 'MISSING from the package'
    : forkHidden
      ? 'ok'
      : 'NOT HIDDEN';
  console.log(`${forkStatus.padEnd(25)} task options: fork`);
} catch (error) {
  failed = true;
  console.error(
    `Check couldn't run: ${error instanceof Error ? error.stack : error}`,
  );
} finally {
  rmSync(stateDir, {recursive: true, force: true});
}

console.log(
  failed
    ? '\nFAILED: update DISPATCH_TEXT in packages/subagents/src/index.ts, or ' +
        'packages/subagents/src/clean-context.ts for `fork`.'
    : '\nPASSED',
);
process.exit(failed ? 1 : 0);
