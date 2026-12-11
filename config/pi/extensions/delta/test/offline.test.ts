// Losing Delta and getting it back: a session that can't reach Delta keeps
// trying and sends what is queued once it can, and one that can't write its
// journal says so (SPEC.md sections 6.1, 6.2 and 6.9).

import assert from 'node:assert/strict';
import {chmodSync, existsSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import {formatStatus} from '../slash.ts';
import {
  connected,
  contiguous,
  dispositions,
  drained,
  FAST_TIMING,
  footer,
  inside,
  privateSession,
  simpleRun,
  sleep,
  waitFor,
  withFake,
} from './helpers.ts';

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
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'a', 'b');
      // Its restarts within the connection, then reconnects whose wait has
      // grown to its cap (`reconnectMaxMs`).
      await sleep(3000);
      const watches = fake.state().pids.watch.length;
      await sleep(1000);
      const more = fake.state().pids.watch.length - watches;
      assert.ok(
        more <= Math.ceil(1000 / FAST_TIMING.reconnectMaxMs) + 1,
        `${more} watches in 1 s`,
      );
      assert.equal(session.status().connection, 'offline');
    });
  });

  it('keeps reconnecting after its retries are used up, and sends what is queued (S6.2, S12.1, S12.2)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      await connected(session);
      fake.script({offline: true});
      simpleRun(session, host, 'a question', 'offline answer');
      // Longer than every retry within the connection takes.
      await sleep(1500);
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
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, reconnectMaxMs: 300},
      });
      simpleRun(session, host, 'a', 'b');
      await sleep(2500);
      const before = fake.state().pids.watch.length;
      await sleep(1500);
      const during = fake.state().pids.watch.length - before;
      // About one watch per 300 ms once the delay has reached its cap.
      assert.ok(during >= 2 && during <= 7, `${during} watches in 1.5 s`);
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
