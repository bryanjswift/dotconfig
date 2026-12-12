// Losing Delta and getting it back: a session that can't reach Delta keeps
// trying and sends what is queued once it can, and one that can't write its
// journal says so (SPEC.md sections 6.1, 6.2 and 6.9).

import assert from 'node:assert/strict';
import {chmodSync, existsSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import {createDeltaCli, type DeltaCli} from '../cli.ts';
import type {DeltaSession} from '../session.ts';
import {formatStatus} from '../slash.ts';
import {
  connected,
  contiguous,
  dispositions,
  drained,
  FAST_TIMING,
  type FakeDelta,
  footer,
  inside,
  privateSession,
  simpleRun,
  sleep,
  testConfig,
  waitFor,
  withFake,
} from './helpers.ts';

/**
 * The session's `delta`, watched from the session's side as it acts, so that
 * nothing seen depends on how long `delta` takes to start:
 *
 * - `exits`: each `thread watch` that exited after it was ready, with when
 *   the session saw it exit, what it then showed as its connection, and when
 *   it then meant to try to reconnect (`retryAt`; 0 while it restarts the
 *   watch within the connection instead).
 * - `tries`: when each try to connect began, at its `auth status`.
 *
 * `of(session)` names the session once it exists.
 */
function watched(fake: FakeDelta) {
  const config = testConfig(fake);
  const real = createDeltaCli({
    binary: config.deltaBinary,
    source: config.source,
    acknowledge: config.acknowledge,
    participateName: config.participateName,
    cwd: fake.root,
  });
  const exits: {at: number; retryAt: number; shown: string}[] = [];
  const tries: number[] = [];
  let session: DeltaSession | undefined;
  const cli: DeltaCli = {
    ...real,
    authStatus: () => {
      tries.push(Date.now());
      return real.authStatus();
    },
    spawnWatch: (threadId, externalId, handlers) =>
      real.spawnWatch(threadId, externalId, {
        ...handlers,
        onExit: (exit) => {
          // The session handles the exit at once, scheduling what comes next.
          handlers.onExit(exit);
          if (!session) return;
          exits.push({
            at: Date.now(),
            retryAt: inside(session).nextConnectAt,
            shown: session.status().connection,
          });
        },
      }),
  };
  return {
    cli,
    exits,
    tries,
    of: (s: DeltaSession) => {
      session = s;
    },
    /** When the first try to connect after `at` began. */
    triedAfter: (at: number) => tries.find((t) => t >= at),
  };
}

/**
 * How much sooner than planned a timer may seem to fire by `Date.now()`:
 * Node starts a timer from the time its event loop last read the clock.
 */
const CLOCK_SLACK_MS = 25;

/** Long enough for many `delta` starts one after another on a slow machine. */
const MANY_STARTS_MS = 120_000;

describe('thread append exiting', () => {
  it('resends after the sender restarts, with no gaps (S6.2)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({failFirst: {append: 1}, receiptDelayMs: 30});
      const {session, host} = privateSession(fake, sessions);
      for (let i = 0; i < 3; i++) simpleRun(session, host, `q${i}`, `a${i}`);
      await waitFor(
        () => (fake.producer('session-1')?.records.length ?? 0) >= 4,
        'some records',
      );
      // Kill the append child mid-stream.
      for (const pid of fake.state().pids.append) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
      for (let i = 3; i < 5; i++) simpleRun(session, host, `q${i}`, `a${i}`);
      await waitFor(() => session.status().queued === 0, 'drained', 15000);
      const records = fake.producer('session-1')?.records ?? [];
      assert.equal(records.length, 21);
      assert.ok(contiguous(records.map((r) => r.sequence)));
    });
  });
});

describe('a journal that cannot be written', () => {
  it('stops sending and says why when the journal cannot be written (S6.9)', {
    skip: process.getuid?.() === 0 ? 'root ignores file modes' : false,
  }, async () => {
    await withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'a', 'b');
      await waitFor(() => session.status().queued === 0, 'drained');
      const file = path.join(fake.stateDir, 'session-1.journal.jsonl');
      assert.ok(existsSync(file));
      chmodSync(file, 0o444);
      try {
        const before = fake.producer('session-1')?.records.length ?? 0;
        simpleRun(session, host, 'c', 'd');
        await waitFor(() => session.status().connection === 'error', 'error');
        assert.match(session.status().error?.message ?? '', /journal/i);
        assert.ok(session.status().error?.fix);
        await sleep(150);
        assert.equal(fake.producer('session-1')?.records.length, before);
      } finally {
        chmodSync(file, 0o644);
      }
    });
  });
});

describe('a failure that can pass by itself never needs the user', () => {
  it('a watch that exits right after ready is not restarted in a busy loop (S6.2)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({watchExitAfterReady: true});
      const delta = watched(fake);
      const {session, host} = privateSession(fake, sessions, {cli: delta.cli});
      delta.of(session);
      simpleRun(session, host, 'a', 'b');
      // Its restarts within the connection, then eight reconnects whose wait
      // grows from `retryBaseMs` to its cap (`reconnectMaxMs`): 20, 40, 80,
      // 160, 320, then 400 ms.
      const exits = FAST_TIMING.maxConsecutiveFailures + 8;
      await waitFor(
        () => delta.exits.length >= exits,
        `${exits} exits of its watch`,
        MANY_STARTS_MS,
      );
      const offline = delta.exits.slice(0, exits).filter((e) => e.retryAt > 0);
      assert.equal(
        offline.length,
        8,
        `${offline.length} of ${exits} exits of its watch went offline`,
      );
      for (const [i, exit] of offline.entries()) {
        const tried = delta.triedAfter(exit.at);
        if (tried === undefined) continue; // the last may still be waiting
        assert.ok(
          tried >= exit.retryAt - CLOCK_SLACK_MS,
          `try ${i + 1} began ${exit.retryAt - tried} ms before its wait ended`,
        );
      }
      const waits = offline.map((e) => e.retryAt - e.at);
      for (const wait of waits.slice(-3)) {
        assert.ok(
          wait >= FAST_TIMING.reconnectMaxMs - CLOCK_SLACK_MS,
          `waits before reconnecting: ${waits.join(', ')} ms`,
        );
      }
      // Each time its watch exits, it shows that it isn't connected.
      assert.deepEqual(
        delta.exits.filter((e) => e.shown !== 'offline'),
        [],
      );
      assert.ok(!host.statuses.some((s) => s?.startsWith('Δ!')));
    });
  });

  it('keeps reconnecting after its retries are used up, and sends what is queued (S6.2, S12.1, S12.2)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      await connected(session);
      const auths = () => fake.calls().filter((c) => c.includes('auth')).length;
      const connects = auths();
      fake.script({offline: true});
      simpleRun(session, host, 'a question', 'offline answer');
      // Its retries within the connection used up, it tries to connect anew.
      // A few `delta` starts, one after another.
      await waitFor(() => auths() > connects, 'a try to reconnect', 30_000);
      assert.equal(session.status().connection, 'offline');
      assert.match(footer(host) ?? '', /^Δ○\d+$/);
      const status = formatStatus(session.status());
      assert.match(status, /Syncing: no \(not connected to Delta/);
      assert.match(status, /sent when it reconnects/);
      // The records wait for the connection, not for somebody's turn.
      assert.doesNotMatch(status, /waiting until nobody/);
      assert.ok(
        !host.statuses.some((s) => s?.startsWith('Δ!')),
        JSON.stringify(host.statuses),
      );
      assert.deepEqual(host.notes, []);

      fake.script({});
      await drained(session, 'sent without /delta resume');
      assert.deepEqual(dispositions(fake, 'offline answer'), ['recorded']);
      assert.equal(footer(host), 'Δ●');
      assert.deepEqual(host.notes, []);
    }));

  it('reconnects an idle session with nothing queued (S6.2)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      await connected(session);
      fake.script({offline: true});
      await sleep(1500);
      assert.equal(session.status().connection, 'offline');
      const watches = fake.state().pids.watch.length;
      fake.script({});
      await waitFor(
        () =>
          session.status().connection === 'connected' &&
          fake.state().pids.watch.length > watches &&
          inside(session).watch?.alive === true,
        'watching the thread again',
      );
      assert.equal(footer(host), 'Δ●');
      assert.deepEqual(host.notes, []);
    }));

  it('retries a watch that exits at once at the capped delay (S6.2)', () =>
    withFake(async (fake, sessions) => {
      fake.script({watchExitAfterReady: true});
      const cap = 300;
      const delta = watched(fake);
      const {session, host} = privateSession(fake, sessions, {
        cli: delta.cli,
        timing: {...FAST_TIMING, reconnectMaxMs: cap},
      });
      delta.of(session);
      simpleRun(session, host, 'a', 'b');
      // Its restarts within the connection, then seven reconnects whose wait
      // grows from `retryBaseMs` to the cap: 20, 40, 80, 160, then 300 ms.
      // Uncapped, the sixth and seventh would be 640 and 1280 ms.
      const exits = FAST_TIMING.maxConsecutiveFailures + 7;
      await waitFor(
        () => delta.exits.length >= exits,
        `${exits} exits of its watch`,
        MANY_STARTS_MS,
      );
      const offline = delta.exits.slice(0, exits).filter((e) => e.retryAt > 0);
      assert.equal(
        offline.length,
        7,
        `${offline.length} of ${exits} exits of its watch went offline`,
      );
      const waits = offline.map((e) => e.retryAt - e.at);
      assert.ok(
        waits.every((w) => w <= cap),
        `waits before reconnecting: ${waits.join(', ')} ms`,
      );
      for (const wait of waits.slice(-3)) {
        assert.ok(
          wait >= cap - CLOCK_SLACK_MS,
          `waits before reconnecting: ${waits.join(', ')} ms`,
        );
      }
      for (const [i, exit] of offline.entries()) {
        const tried = delta.triedAfter(exit.at);
        if (tried === undefined) continue; // the last may still be waiting
        assert.ok(
          tried >= exit.retryAt - CLOCK_SLACK_MS,
          `try ${i + 1} began ${exit.retryAt - tried} ms before its wait ended`,
        );
      }
      assert.notEqual(session.status().connection, 'error');
      assert.ok(!host.statuses.some((s) => s?.startsWith('Δ!')));
    }));

  it('tries again at once on /delta resume (S9.4)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, reconnectMaxMs: 60_000, retryMaxMs: 60_000},
      });
      await connected(session);
      fake.script({offline: true});
      simpleRun(session, host, 'a question', 'offline answer');
      await sleep(2500);
      fake.script({});
      const asked = Date.now();
      session.resume();
      await drained(session);
      assert.ok(Date.now() - asked < 2000, `${Date.now() - asked} ms`);
    }));
});
