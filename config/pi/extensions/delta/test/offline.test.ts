// Losing Delta and getting it back: a session that can't reach Delta keeps
// trying and sends what is queued once it can, and one that can't write its
// journal says so (SPEC.md sections 6.1, 6.2 and 6.9).

import assert from 'node:assert/strict';
import {chmodSync, existsSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import type {DeltaSession} from '../session.ts';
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

/** What a session decided when its watch exited after it was ready. */
interface Decision {
  /** Started the watch again within the connection, or reconnects later. */
  kind: 'restart' | 'reconnect';
  /**
   * How long it waits first: for a reconnect, the wait it set, read on its
   * own clock; for a restart, the one its timing gives the failure's count,
   * `retryBaseMs` doubling up to `retryMaxMs`.
   */
  wait: number;
  /** Its connection as it showed it once it had decided. */
  shown: string;
  /** The test's timer for the same wait, set just before, had run. */
  early: boolean;
  /** The test's timer for 5 ms more than the wait had run. */
  late: boolean;
  /** The session's own timer for the wait had run. */
  fired: boolean;
  /** Its timer ran before the test's timer for the same wait. */
  tooSoon: boolean;
  /** Its timer ran only after the test's timer for 5 ms more, or not yet. */
  tooLate: boolean;
  /** A reconnect's try began (`connecting`) after its timer ran. */
  tried: boolean;
}

/**
 * Each decision the session makes when its watch exits after it was ready,
 * seen as it makes it: the fields it keeps its watch's failures, its
 * timers and its next try in are replaced with ones that tell the test when
 * they are set. A watch the session stops itself, such as one that missed
 * its readiness limit, leads to no decision and isn't counted.
 *
 * Just before the session sets the timer for a wait, the test sets two of
 * its own: one for the same wait and one for 5 ms more. Node runs timers of
 * the same length in the order they were set, so a session's timer for that
 * wait runs after the test's first. The test looks at the second's end only
 * once every timer due by then has run (`setImmediate`), so the session's
 * must have run by then. Neither depends on how busy the machine is, on how
 * long `delta` takes to start, or on comparing clocks. `clock` must be the
 * session's `now`, so that a reconnect's wait is known exactly.
 */
function decisions(
  session: DeltaSession,
  timing: typeof FAST_TIMING,
  clock: {last: number},
): Decision[] {
  const s = inside(session);
  const list: Decision[] = [];
  let next: Decision | undefined;
  const intercept = (
    name: string,
    onSet: (value: unknown, old: unknown) => void,
  ) => {
    let value: unknown = s[name];
    Object.defineProperty(s, name, {
      configurable: true,
      enumerable: true,
      get: () => value,
      set: (v: unknown) => {
        const old = value;
        value = v;
        onSet(v, old);
      },
    });
  };
  // Before the session starts its timer, so the test's are set first.
  const waiting = (kind: Decision['kind'], wait: number) => {
    const d: Decision = {
      kind,
      wait,
      shown: '',
      early: false,
      late: false,
      fired: false,
      tooSoon: false,
      tooLate: false,
      tried: false,
    };
    setTimeout(() => {
      d.early = true;
    }, wait);
    setTimeout(() => {
      setImmediate(() => {
        d.late = true;
        if (!d.fired) d.tooLate = true;
      });
    }, wait + 5);
    next = d;
  };
  const decided = () => {
    if (!next) return;
    next.shown = session.status().connection;
    list.push(next);
    next = undefined;
  };
  const fired = (kind: Decision['kind']) => {
    const d = list.findLast((x) => x.kind === kind);
    if (!d || d.fired) return;
    d.fired = true;
    d.tooSoon = !d.early;
  };
  intercept('watchFailures', (n, old) => {
    if ((n as number) <= (old as number)) return;
    const doubled = timing.retryBaseMs * 2 ** ((n as number) - 1);
    waiting('restart', Math.min(timing.retryMaxMs, doubled));
  });
  intercept('watchRestartTimer', (timer, old) => {
    if (timer !== undefined) decided();
    else if (old !== undefined) fired('restart');
  });
  intercept('nextConnectAt', (at) => {
    if ((at as number) > 0 && Number.isFinite(at)) {
      waiting('reconnect', (at as number) - clock.last);
    }
  });
  intercept('reconnectTimer', (timer, old) => {
    if (timer !== undefined) decided();
    else if (old !== undefined) fired('reconnect');
  });
  intercept('conn', (conn) => {
    const d = list.findLast((x) => x.kind === 'reconnect');
    if (conn === 'connecting' && d?.fired) d.tried = true;
  });
  return list;
}

/** A clock for a session's `now` that keeps the time it last gave. */
function sessionClock() {
  const clock = {
    last: 0,
    now: () => {
      clock.last = Date.now();
      return clock.last;
    },
  };
  return clock;
}

/** Decisions whose timer ran before its wait ended or well after. */
function mistimed(list: Decision[]): string[] {
  const count = {restart: 0, reconnect: 0};
  return list
    .map((d) => {
      const n = ++count[d.kind];
      if (d.tooSoon) return `${d.kind} ${n} began before its ${d.wait} ms wait`;
      if (d.tooLate) {
        return `${d.kind} ${n} hadn't begun 5 ms after its ${d.wait} ms wait`;
      }
      return '';
    })
    .filter(Boolean);
}

/**
 * The session's watch must become ready within this however slowly `delta`
 * starts: one that misses it is stopped and started again, which isn't what
 * these tests are about.
 */
const READY_MS = 60_000;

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
      const timing = {...FAST_TIMING, watchReadyTimeoutMs: READY_MS};
      const clock = sessionClock();
      const {session, host} = privateSession(fake, sessions, {
        timing,
        now: clock.now,
      });
      const list = decisions(session, timing, clock);
      simpleRun(session, host, 'a', 'b');
      // Its restarts within the connection, then eight reconnects whose wait
      // grows from `retryBaseMs` to its cap (`reconnectMaxMs`): 20, 40, 80,
      // 160, 320, then 400 ms. Each counted once its timer has had to run;
      // then the try after the last must begin.
      const reconnects = () =>
        list.filter((d) => d.kind === 'reconnect').slice(0, 8);
      await waitFor(
        () =>
          mistimed(list).length > 0 ||
          (reconnects().length === 8 && reconnects().every((d) => d.late)),
        'eight reconnects',
        MANY_STARTS_MS,
      );
      assert.deepEqual(mistimed(list), []);
      await waitFor(
        () => reconnects().every((d) => d.tried),
        'a try after the last wait',
        30_000,
      );
      const restarts = timing.maxConsecutiveFailures;
      assert.deepEqual(
        list.slice(0, restarts + 1).map((d) => d.kind),
        [...Array(restarts).fill('restart'), 'reconnect'],
      );
      const waits = reconnects().map((d) => d.wait);
      assert.deepEqual(
        waits.slice(-3),
        Array(3).fill(timing.reconnectMaxMs),
        `waits before reconnecting: ${waits.join(', ')} ms`,
      );
      // The test never reads the connection at a moment of its own
      // choosing: what the session shows between a watch coming back and
      // exiting again is the subject of issue 57, not of this test. It reads
      // what the session shows as it decides, after each exit.
      assert.deepEqual(
        list.filter((d) => d.shown !== 'offline'),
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
      const timing = {
        ...FAST_TIMING,
        reconnectMaxMs: cap,
        watchReadyTimeoutMs: READY_MS,
      };
      const clock = sessionClock();
      const {session, host} = privateSession(fake, sessions, {
        timing,
        now: clock.now,
      });
      const list = decisions(session, timing, clock);
      simpleRun(session, host, 'a', 'b');
      // Its restarts within the connection, then seven reconnects whose wait
      // grows from `retryBaseMs` to the cap: 20, 40, 80, 160, then 300 ms.
      // Uncapped, the sixth and seventh would be 640 and 1280 ms.
      const reconnects = () =>
        list.filter((d) => d.kind === 'reconnect').slice(0, 7);
      await waitFor(
        () =>
          mistimed(list).length > 0 ||
          (reconnects().length === 7 && reconnects().every((d) => d.late)),
        'seven reconnects',
        MANY_STARTS_MS,
      );
      // Each timer ran no sooner than the wait the session set, and before a
      // timer of the test's 5 ms longer; a try began after each.
      assert.deepEqual(mistimed(list), []);
      await waitFor(
        () => reconnects().every((d) => d.tried),
        'a try after the last wait',
        30_000,
      );
      const waits = reconnects().map((d) => d.wait);
      assert.ok(
        waits.every((w) => w <= cap),
        `waits before reconnecting: ${waits.join(', ')} ms`,
      );
      assert.deepEqual(
        waits.slice(-3),
        [cap, cap, cap],
        `waits before reconnecting: ${waits.join(', ')} ms`,
      );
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
