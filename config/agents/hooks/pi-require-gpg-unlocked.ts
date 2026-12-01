// pi extension that runs require-gpg-unlocked.sh before every bash tool call.
//
// pi has no command hooks, so this adapter hands the script the same JSON a
// Claude Code PreToolUse hook would get and blocks the call when the script
// exits 2. Symlink this file into ~/.pi/agent/extensions/; the script is
// found next to this file's real path. See README.md beside it.

import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";

const script = path.join(
  path.dirname(realpathSync(fileURLToPath(import.meta.url))),
  "require-gpg-unlocked.sh",
);

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", (event, ctx) => {
    if (!isToolCallEventType("bash", event)) return;

    const result = spawnSync(script, {
      input: JSON.stringify({ tool_input: { command: event.input.command }, cwd: ctx.cwd }),
      encoding: "utf8",
      timeout: 10_000,
    });

    // Like the script itself, anything other than an explicit denial allows.
    if (result.status === 2) {
      return { block: true, reason: result.stderr.trim() };
    }
  });
}
