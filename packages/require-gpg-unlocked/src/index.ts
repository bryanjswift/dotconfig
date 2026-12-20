// pi extension that runs require-gpg-unlocked.sh before every bash tool call.
//
// pi has no command hooks, so this adapter hands the script the same JSON a
// Claude Code PreToolUse hook would get and blocks the call when the script
// exits 2. It loads as part of the pi package in config/pi (see README.md
// there). The script stays in config/agents/hooks, where the other harnesses
// use it, and is found relative to this file's real path.

import {spawnSync} from 'node:child_process';
import {realpathSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  type ExtensionAPI,
  isToolCallEventType,
} from '@earendil-works/pi-coding-agent';

const script = path.join(
  path.dirname(realpathSync(fileURLToPath(import.meta.url))),
  '../../../config/agents/hooks/require-gpg-unlocked.sh',
);

export default function (pi: ExtensionAPI) {
  pi.on('tool_call', (event, ctx) => {
    if (!isToolCallEventType('bash', event)) return;

    const result = spawnSync(script, {
      input: JSON.stringify({
        tool_input: {command: event.input.command},
        cwd: ctx.cwd,
      }),
      encoding: 'utf8',
      timeout: 10_000,
    });

    // The script couldn't start (wrong path, not executable) or didn't finish
    // (timed out, killed). Block rather than silently skipping the check.
    if (result.error || result.signal) {
      const why = result.error?.message ?? `killed by ${result.signal}`;
      return {
        block: true,
        reason:
          `The GPG signing check could not run (${why}): ${script}. ` +
          'Stop and ask the user to fix the require-gpg-unlocked pi extension.',
      };
    }

    // Once the script has run, anything other than an explicit denial allows,
    // matching the script's own rule that what it can't check is allowed.
    if (result.status === 2) {
      return {block: true, reason: result.stderr.trim()};
    }
  });
}
