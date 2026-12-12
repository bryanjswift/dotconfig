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

/** A `setTimeout` call, as `recordTimers` saw it. */
interface TimerCall {
  delay: number;
  /** The test's timer of the same length, set just before it, has run. */
  early: boolean;
  /** Its callback has been entered. */
  entered: boolean;
  /** It was entered before the test's timer of the same length ran. */
  tooSoon: boolean;
  /** It was cleared before its callback was entered. */
  cleared: boolean;
  /**
   * The test's timer 5 ms longer than it, set just after it, has run, and
   * so has every timer due by then.
   */
  late: boolean;
  /** By then it had been neither entered nor cleared. */
  tooLate: boolean;
}

/**
 * Runs `fn` with `globalThis.setTimeout` and `clearTimeout` replaced by
 * ones that record each call, keyed by the handle they return (the real
 * one), and restores them however `fn` ends.
 *
 * Just before each timer it sets one of the test's own for the same length,
 * and just after it one for 5 ms more. Node runs timers of the same length
 * in the order they were set, so a callback entered before the first has
 * run was entered before its delay ended, however much time passed between
 * setting the two. The second starts no sooner than the timer itself, so
 * when it has run, and every timer then due has run too (`setImmediate`),
 * the timer's own delay has ended and its callback must have been entered:
 * time passing between setting the two only makes that check more lenient.
 */
async function recordTimers<T>(
  fn: (calls: WeakMap<object, TimerCall>) => Promise<T>,
): Promise<T> {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const calls = new WeakMap<object, TimerCall>();
  const set = (
    callback: (...args: unknown[]) => void,
    delay = 0,
    ...args: unknown[]
  ) => {
    // Node runs a longer one at once, and so the test's 5 ms longer one.
    const probed = typeof delay === 'number' && delay <= 2 ** 31 - 6;
    const call: TimerCall = {
      delay,
      early: false,
      entered: false,
      tooSoon: false,
      cleared: false,
      late: false,
      tooLate: false,
    };
    if (probed) {
      realSet(() => {
        call.early = true;
      }, delay).unref();
    }
    const handle = realSet(
      (...a: unknown[]) => {
        call.entered = true;
        call.tooSoon = probed && !call.early;
        callback(...a);
      },
      delay,
      ...args,
    );
    if (probed) {
      realSet(() => {
        setImmediate(() => {
          call.late = true;
          call.tooLate = !call.entered && !call.cleared;
        });
      }, delay + 5).unref();
    }
    calls.set(handle, call);
    return handle;
  };
  const clear = (handle?: Parameters<typeof clearTimeout>[0]) => {
    const call = handle && typeof handle === 'object' && calls.get(handle);
    if (call && !call.entered) call.cleared = true;
    realClear(handle);
  };
  globalThis.setTimeout = set as unknown as typeof setTimeout;
  globalThis.clearTimeout = clear as typeof clearTimeout;
  try {
    return await fn(calls);
  } finally {
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
  }
}

/**
 * What a session decided after a failure, which in these tests is its
 * watch exiting: each timer it keeps for a restart or a reconnect.
 */
interface Decision {
  /** Starts the watch again within the connection, or reconnects later. */
  kind: 'restart' | 'reconnect';
  /**
   * The wait it decided on: for a restart, the one its timing gives the
   * failure's count, `retryBaseMs` doubling up to `retryMaxMs`; for a
   * reconnect, the one it set as `nextConnectAt`, read on its own clock.
   */
  wait: number;
  /** The `setTimeout` call whose handle it kept for that wait. */
  timer: TimerCall | undefined;
  /** Its connection as it showed it once it had decided. */
  shown: string;
  /** A reconnect: it ran `delta auth status` after its timer ran. */
  tried: boolean;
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

/** The session's fields `followWatchExits` reads; it checks they exist. */
const FIELDS = [
  'watchFailures',
  'watchRestartTimer',
  'nextConnectAt',
  'reconnectTimer',
];

/**
 * Starts a session whose watch exits right after it is ready, and follows
 * what it decides each time, until it has decided on `reconnects`
 * reconnects and has had to start each of their timers, and until it has
 * then tried the last of them. Everything is seen on the session's side,
 * so nothing depends on how long `delta` takes to start:
 *
 * - Each decision is the handle the session keeps of the timer for its
 *   wait (`watchRestartTimer`, `reconnectTimer`), with the `setTimeout`
 *   call that made it (`recordTimers`).
 * - Its `delta` is a `cli` that counts the watches it launches and sees
 *   each `auth status`, with which every try to connect begins.
 *
 * `problems` lists each decision whose timer wasn't set for its wait, ran
 * before its wait or not by 5 ms after it, or was cleared, and each watch
 * launched beyond what the decisions allow: one for the first connection
 * and one for each restart or reconnect once its timer ran. The session
 * also launches one more rightly when a watch misses its readiness limit
 * (the test's is a minute), when it replaces a stale watch (after somebody
 * else takes over a turn, which nobody does here), and when Delta has more
 * of the session than it knows of (here nothing else writes the thread).
 */
async function followWatchExits(
  fake: FakeDelta,
  sessions: DeltaSession[],
  timing: typeof FAST_TIMING,
  reconnects: number,
) {
  return recordTimers(async (calls) => {
    const list: Decision[] = [];
    const problems: string[] = [];
    let launches = 0;
    const config = testConfig(fake);
    const real = createDeltaCli({
      binary: config.deltaBinary,
      source: config.source,
      acknowledge: config.acknowledge,
      participateName: config.participateName,
      cwd: fake.root,
    });
    const cli: DeltaCli = {
      ...real,
      authStatus: () => {
        const d = list.findLast((x) => x.kind === 'reconnect');
        if (d?.timer?.entered) d.tried = true;
        return real.authStatus();
      },
      spawnWatch: (...args) => {
        launches++;
        const begun = list.filter((d) => d.timer?.entered).length;
        if (launches > 1 + begun) {
          problems.push(
            `watch ${launches} launched with ${begun} restarts and reconnects begun`,
          );
        }
        return real.spawnWatch(...args);
      },
    };
    const clock = sessionClock();
    const {session, host} = privateSession(fake, sessions, {
      cli,
      timing,
      now: clock.now,
    });
    const s = inside(session);
    for (const name of FIELDS) {
      assert.ok(Object.hasOwn(s, name), `the session has no ${name}`);
    }
    const decided = (kind: Decision['kind'], handle: unknown) => {
      const n = s.watchFailures as number;
      list.push({
        kind,
        wait:
          kind === 'restart'
            ? Math.min(timing.retryMaxMs, timing.retryBaseMs * 2 ** (n - 1))
            : (s.nextConnectAt as number) - clock.last,
        timer: calls.get(handle as object),
        shown: session.status().connection,
        tried: false,
      });
    };
    for (const [name, kind] of [
      ['watchRestartTimer', 'restart'],
      ['reconnectTimer', 'reconnect'],
    ] as const) {
      let value: unknown = s[name];
      Object.defineProperty(s, name, {
        configurable: true,
        enumerable: true,
        get: () => value,
        set: (v: unknown) => {
          value = v;
          if (v !== undefined) decided(kind, v);
        },
      });
    }
    // The decisions up to the last reconnect followed.
    const counted = () => {
      let seen = 0;
      const end = list.findIndex(
        (d) => d.kind === 'reconnect' && ++seen === reconnects,
      );
      return end < 0 ? list : list.slice(0, end + 1);
    };
    const reconnecting = () => counted().filter((d) => d.kind === 'reconnect');
    const all = () => [...problems, ...mistimed(counted())];
    simpleRun(session, host, 'a', 'b');
    await waitFor(
      () =>
        all().length > 0 ||
        (reconnecting().length === reconnects &&
          counted().every((d) => d.timer?.late)),
      `${reconnects} reconnects`,
      MANY_STARTS_MS,
    ).catch((err: Error) => {
      throw new Error(`${err.message}, after ${describeAll(list)}`);
    });
    if (all().length === 0) {
      await waitFor(
        () => reconnecting().every((d) => d.tried),
        'a try after the last wait',
        30_000,
      );
    }
    return {session, host, list: counted(), problems: all()};
  });
}

/** Each decision whose timer wasn't set for its wait or didn't keep to it. */
function mistimed(list: Decision[]): string[] {
  const count = {restart: 0, reconnect: 0};
  return list
    .map((d) => {
      const which = `${d.kind} ${++count[d.kind]}`;
      if (!d.timer) return `${which}'s timer wasn't set with setTimeout`;
      if (d.timer.delay !== d.wait) {
        return `${which} set a ${d.timer.delay} ms timer for its ${d.wait} ms wait`;
      }
      if (d.timer.tooSoon) return `${which} began before its ${d.wait} ms wait`;
      if (d.timer.cleared) return `${which}'s timer was cleared`;
      if (d.timer.tooLate) {
        return `${which} hadn't begun 5 ms after its ${d.wait} ms wait`;
      }
      return '';
    })
    .filter(Boolean);
}

/** The decisions so far, for a message. */
function describeAll(list: Decision[]): string {
  if (list.length === 0) return 'no decisions';
  return list
    .map(
      (d) =>
        `${d.kind} ${d.wait} ms${d.timer?.entered ? '' : ' (timer not run)'}${d.kind === 'reconnect' && d.timer?.entered && !d.tried ? ' (not tried)' : ''}`,
    )
    .join(', ');
}

/**
 * Whether each wait is longer than the one before, or the cap. Not which
 * waits they are: where the count behind them starts over is the subject
 * of issue 57, and a fix there needn't change these tests.
 */
function grows(waits: number[], cap: number): boolean {
  return waits.every((w, i) => i === 0 || w > (waits[i - 1] ?? 0) || w === cap);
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
      // Its restarts within the connection, then eight reconnects whose wait
      // grows from `retryBaseMs` to its cap (`reconnectMaxMs`): 20, 40, 80,
      // 160, 320, then 400 ms.
      const {host, list, problems} = await followWatchExits(
        fake,
        sessions,
        timing,
        8,
      );
      assert.deepEqual(problems, []);
      const restarts = timing.maxConsecutiveFailures;
      assert.deepEqual(
        list.slice(0, restarts + 1).map((d) => d.kind),
        [...Array(restarts).fill('restart'), 'reconnect'],
      );
      const waits = list
        .filter((d) => d.kind === 'reconnect')
        .map((d) => d.wait);
      const said = `waits before reconnecting: ${waits.join(', ')} ms`;
      assert.ok(grows(waits, timing.reconnectMaxMs), said);
      assert.deepEqual(
        waits.slice(-3),
        Array(3).fill(timing.reconnectMaxMs),
        said,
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
      // Its restarts within the connection, then seven reconnects whose wait
      // grows from `retryBaseMs` to the cap: 20, 40, 80, 160, then 300 ms.
      // Uncapped, the sixth and seventh would be 640 and 1280 ms.
      const {session, host, list, problems} = await followWatchExits(
        fake,
        sessions,
        timing,
        7,
      );
      assert.deepEqual(problems, []);
      const waits = list
        .filter((d) => d.kind === 'reconnect')
        .map((d) => d.wait);
      const said = `waits before reconnecting: ${waits.join(', ')} ms`;
      assert.ok(
        waits.every((w) => w <= cap),
        said,
      );
      assert.ok(grows(waits, cap), said);
      assert.deepEqual(waits.slice(-3), [cap, cap, cap], said);
      assert.deepEqual(
        list.filter((d) => d.shown !== 'offline'),
        [],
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
