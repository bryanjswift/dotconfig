// Loads @nicknisi/pi-subagents (the `dispatch` and `fleet` tools) so that
// every subagent runs this package's guardrails, require-gpg-unlocked.ts and
// pi-automode, plus pi-exa's web tools when the parent has them.
//
// The package starts children with no extensions. A local patch (see
// ../patches/README.md) adds an operator-set `extensionPaths` option, which is
// resolved again for every spawn and every resumed run:
//
// - require-gpg-unlocked.ts is found next to this file.
// - pi-automode is found through the file the parent loaded it from, the
//   source of its `automode_inspect` tool, so children run the same version.
//
// - pi-exa is found the same way, through the source of its `deep_search_exa`
//   tool, the one tool it registers whatever its MCP server returns.
//
// The guardrails fail closed. If the patch isn't applied, this extension
// throws at load and `dispatch` doesn't exist, rather than running children
// without guardrails. If either guardrail can't be found when a child starts,
// that child doesn't start. pi-exa isn't a guardrail: without it, children
// start without web tools.
//
// A child sees pi-exa's tools only when its `dispatch` tool list names them.
// pi-exa applies its own settings (pi-exa.json, such as `/exa-disable` or
// deep search off) on `session_start`, so children don't follow them, and the
// tool list is the only control. Children are disposed without
// `session_shutdown`, so a child that used Exa doesn't close its MCP client.
//
// automode-router.ts is left out on purpose. Children share the parent's model
// registry, so they already route classifier requests through the parent's
// `automode/same-provider-fast`, and pick the classifier model from the
// parent's provider. A child's own copy would replace the parent's virtual
// model, and once the child ended every classifier request in the parent
// failed on the child's stale context.
//
// Children don't receive `session_start`, so an extension added to the list
// must not depend on it to set itself up.

import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as piSubagents from "../node_modules/@nicknisi/pi-subagents/index.ts";

const here = path.dirname(realpathSync(fileURLToPath(import.meta.url)));
const gpgCheck = path.join(here, "require-gpg-unlocked.ts");
const AUTOMODE_TOOL = "automode_inspect";
const EXA_TOOL = "deep_search_exa";

function toolSource(pi: ExtensionAPI, name: string): string | undefined {
  const source = pi.getAllTools().find((tool) => tool.name === name)?.sourceInfo?.path;
  return source && path.isAbsolute(source) && existsSync(source) ? source : undefined;
}

function guardrailExtensions(pi: ExtensionAPI): string[] {
  if (!existsSync(gpgCheck)) {
    throw new Error(`Subagents not started: the GPG check is missing at ${gpgCheck}.`);
  }
  const automode = toolSource(pi, AUTOMODE_TOOL);
  if (!automode) {
    throw new Error(
      `Subagents not started: pi-automode isn't loaded in this session (no \`${AUTOMODE_TOOL}\` tool from a file).`,
    );
  }
  return [gpgCheck, automode];
}

function childExtensions(pi: ExtensionAPI): string[] {
  const exa = toolSource(pi, EXA_TOOL);
  return [...guardrailExtensions(pi), ...(exa ? [exa] : [])];
}

export default function (pi: ExtensionAPI) {
  if (piSubagents.OPERATOR_EXTENSION_PATHS_PATCH !== 1) {
    throw new Error(
      "@nicknisi/pi-subagents is missing the extensionPaths patch, so its subagents would run " +
        "without guardrails. Run `npm ci` in config/pi; see patches/README.md there.",
    );
  }
  piSubagents.default(pi, { extensionPaths: () => childExtensions(pi) });
}
