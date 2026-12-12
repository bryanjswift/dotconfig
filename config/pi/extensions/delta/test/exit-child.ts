// Run by exit.test.ts in its own Node process: a session against the fake
// `delta`, one completed turn, then shutdown. It prints `shutdown-done` when
// `shutdown()` resolves and returns without calling `process.exit()`, as pi's
// print mode does, so the process ends only when nothing keeps Node alive.
//
// Arguments: <case> <fake binary> <state dir> <checkout root>, where <case>
// is `synced`, `manual`, `paused` or `offline` (synced, then Delta can't be
// reached and a turn is queued while the session tries to reconnect), or
// `exit-now` (synced, then `process.exit()` without `shutdown()`, as when pi
// ends on an error: only the exit backstop stops the `delta` processes).

import {renameSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {defaultConfig} from '../config.ts';
import {startDeltaSession} from '../session.ts';
import type {Switches} from './switches.ts';

const [kind, binary, stateDir, root] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
];

const host = {
  idle: true,
  notify() {},
  setStatus() {},
  isIdle: () => host.idle,
  abort() {},
  sendContext() {},
};

const session = startDeltaSession({
  config: {
    ...defaultConfig(root),
    enabled: true,
    defaultMode: 'private',
    deltaBinary: binary,
    stateDir,
    shutdownFlushMs: 10_000,
  },
  sessionId: `exit-${kind}`,
  sessionFile: '/tmp/session.jsonl',
  cwd: root,
  host,
  timing: {
    retryBaseMs: 20,
    retryMaxMs: 200,
    // Long enough that a leaked grace timer shows.
    killGraceMs: 3000,
    quietMs: 80,
    saveDelayMs: 20,
    reconnectDelayMs: 200,
  },
  detectCheckout: async () =>
    kind === 'manual'
      ? {hasRemote: false, mountable: false, reason: 'not a Git checkout'}
      : {root, hasRemote: true, mountable: true},
  stderr: () => {},
});
if (!session) throw new Error('no session');

async function until(condition: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > 8000) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

await until(() => session.status().mode !== undefined, 'mode');
host.idle = false;
session.onAgentStart();
session.onMessageEnd({role: 'user', content: 'a prompt'});
session.onMessageEnd({
  role: 'assistant',
  content: [{type: 'text', text: 'an answer'}],
  stopReason: 'stop',
});
host.idle = true;
session.onAgentSettled({aborted: false});

if (
  kind === 'synced' ||
  kind === 'paused' ||
  kind === 'offline' ||
  kind === 'exit-now'
) {
  await until(
    () =>
      session.status().queued === 0 &&
      session.status().connection === 'connected' &&
      session.status().mount.state === 'mounted',
    'synced',
  );
}
if (kind === 'paused') {
  session.pause();
  await until(() => session.status().connection === 'paused', 'paused');
}
if (kind === 'offline') {
  // The fake keeps its script next to its `bin` directory (helpers.ts).
  const script = path.join(path.dirname(path.dirname(binary)), 'fake');
  const offline: Switches = {offline: true};
  // Renamed over it, as `FakeDelta.script` does, never half written.
  const file = path.join(script, 'script.json');
  const written = `${file}.${process.pid}.t`;
  writeFileSync(written, JSON.stringify(offline));
  renameSync(written, file);
  await until(() => session.status().connection === 'offline', 'offline');
  session.onAgentStart();
  session.onMessageEnd({role: 'user', content: 'a prompt while offline'});
  session.onAgentSettled({aborted: false});
  await new Promise((r) => setTimeout(r, 500));
}
if (kind === 'exit-now') {
  process.stdout.write('shutdown-done\n', () => process.exit(0));
} else {
  await session.shutdown();
  process.stdout.write('shutdown-done\n');
}
