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
import {parseWatchEvent} from '../watch.ts';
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
  /** When it was entered, in the order callbacks were entered. */
  order: number;
  /** It was entered before the test's timer of the same length ran. */
  tooSoon: boolean;
  /** It was cleared before its callback was entered. */
  cleared: boolean;
  /** The check after the test's timer 5 ms longer, set after it, has run. */
  late: boolean;
  /** That check found it neither entered nor cleared. */
  tooLate: boolean;
  /** Called just before its callback is entered, and just after it returns. */
  onEnter?: () => void;
  onReturn?: () => void;
}

/**
 * Runs `fn` with `globalThis.setTimeout` and `clearTimeout` replaced by
 * ones that record each call, keyed by the handle they return (the real
 * one), and restores them once `fn` settles, whether it resolves or
 * throws.
 *
 * Just before each timer it sets one of the test's own for the same length,
 * and just after it one for 5 ms more. What they establish is the order in
 * which Node runs callbacks, not how much time passed. Node runs timers of
 * the same length in the order they were set, so a callback entered before
 * the first was entered before its delay ended, however much time passed
 * between setting the two. The second starts no sooner than the timer
 * itself, so by the time it is due the timer is due too, and Node runs both
 * in that pass of its timers; the check waits for the end of that pass
 * (`setImmediate`). A timer whose callback hasn't run by then wasn't run
 * when it was due. Time passing between setting the two only makes that
 * check more lenient, and a stall that brings both due in one pass passes
 * a callback that ran well after its delay in elapsed time.
 */
async function recordTimers<T>(
  fn: (calls: WeakMap<object, TimerCall>) => Promise<T>,
): Promise<T> {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const calls = new WeakMap<object, TimerCall>();
  let entries = 0;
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
      order: 0,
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
        call.onEnter?.();
        call.entered = true;
        call.order = ++entries;
        call.tooSoon = probed && !call.early;
        callback(...a);
        call.onReturn?.();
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
  /** Its kind and number among decisions of that kind, for messages. */
  name: string;
  /**
   * The wait it decided on: for a restart, the one its timing gives the
   * failure's count, `retryBaseMs` doubling up to `retryMaxMs`; for a
   * reconnect, the one it set as its schedule's `at`, read on its own clock.
   */
  wait: number;
  /** The `setTimeout` call whose handle it kept for that wait. */
  timer: TimerCall | undefined;
  /** Its connection as it showed it once it had decided. */
  shown: string;
  /**
   * Once its timer's callback had returned: for a reconnect, whether
   * `connectQueued` was true; for a restart, whether `opChain` had changed
   * while the callback ran.
   */
  queued: boolean | undefined;
  /**
   * A reconnect: `authStatus()` was called after its timer's callback
   * began, while it was the last reconnect decided on.
   */
  tried: boolean;
  /** `thread watch` launches since its timer ran and before the next's. */
  launches: number;
  /** The last of those launches: whether it ended without saying `ready`. */
  lastLaunch: {unready: boolean} | undefined;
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
  'connectQueued',
  'opChain',
];

/** Its reconnect schedule's fields it reads (`reconnect.ts`), checked too. */
const RECONNECT_FIELDS = ['at', 'timer'];

/** How long `followWatchExits` waits for the last try and its watch. */
const LAST_TRY_MS = 30_000;

/**
 * Starts a session whose watch exits right after it is ready, and follows
 * what it decides each time, until it has decided on `reconnects`
 * reconnects and has had to start each of their timers, and until it has
 * then tried the last of them and launched its watch. The helper sees what
 * the session does, and its waits allow for a `delta` that is slow to
 * start:
 *
 * - Each decision is the handle the session keeps of the timer for its
 *   wait (`watchRestartTimer`, its schedule's `timer`), with the `setTimeout`
 *   call that made it (`recordTimers`).
 * - Its `delta` is a `cli` that sees each `auth status`, by which the
 *   helper knows a try to reconnect has got as far as sign-in, and each
 *   `thread watch` launch, which it counts against the decision whose
 *   timer ran last (or the first connection, before any has).
 *
 * `problems` lists each decision whose timer wasn't set for its wait, ran
 * before its wait or not when it was due, was cleared, or started nothing
 * when it ran, and each launch beyond the first since a decision's timer
 * ran, or before any had. While the stand-in does what it is asked, each
 * restart and reconnect here leads to exactly one, and the helper's last
 * wait is for the last one's. Nothing here asks the stand-in to fail a
 * command, but starved of the processor it can: a lock on its state that
 * has been held for two seconds can be broken by another of its
 * processes, and the session stops a command at its time limit. The
 * session then takes another path, which can be a right one: a try to
 * connect can start again a watch that ended without saying `ready`. So a
 * launch whose predecessor under the same decision ended that way is
 * listed as that, in words that don't say whose fault it is. The session
 * can also rightly launch another watch when one misses its readiness
 * limit (`slowLimits` puts that past these waits), when it replaces a
 * watch that has gone stale, and when Delta has more of the session than
 * it knows of; this fixture isn't meant to bring about either of the last
 * two.
 *
 * `timing` must make the session wait for its watch to become ready, and
 * keep its count of failures (`stableMs`), for longer than these waits
 * (`slowLimits`), so that on a machine slow enough to reach either limit
 * the test ends in its own wait instead.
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
    // The first connection's launches, counted as a decision's are.
    const first: Pick<Decision, 'launches' | 'lastLaunch'> = {
      launches: 0,
      lastLaunch: undefined,
    };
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
      spawnWatch: (threadId, externalId, handlers) => {
        let last: Decision | undefined;
        for (const d of list) {
          if (d.timer?.entered && d.timer.order > (last?.timer?.order ?? 0)) {
            last = d;
          }
        }
        const since = last ?? first;
        const n = ++since.launches;
        if (n > 1) {
          const when = last
            ? `since ${last.name}'s timer ran`
            : 'before any restart or reconnect began';
          problems.push(
            since.lastLaunch?.unready
              ? `watch launch ${n} ${when}, after launch ${n - 1} ended without saying ready`
              : `watch launch ${n} ${when}`,
          );
        }
        // This launch alone: a later launch asks only about the one before it.
        const launch = {unready: false};
        since.lastLaunch = launch;
        let ready = false;
        return real.spawnWatch(threadId, externalId, {
          onJson: (value) => {
            if (parseWatchEvent(value)?.type === 'ready') ready = true;
            handlers.onJson(value);
          },
          onExit: (exit) => {
            if (!ready) launch.unready = true;
            handlers.onExit(exit);
          },
        });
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
    for (const name of RECONNECT_FIELDS) {
      assert.ok(
        Object.hasOwn(s.reconnect, name),
        `the schedule has no ${name}`,
      );
    }
    const count = {restart: 0, reconnect: 0};
    const decided = (kind: Decision['kind'], handle: unknown) => {
      const n = s.watchFailures as number;
      const timer = calls.get(handle as object);
      const d: Decision = {
        kind,
        name: `${kind} ${++count[kind]}`,
        wait:
          kind === 'restart'
            ? Math.min(timing.retryMaxMs, timing.retryBaseMs * 2 ** (n - 1))
            : (s.reconnect.at as number) - clock.last,
        timer,
        shown: session.status().connection,
        queued: undefined,
        tried: false,
        launches: 0,
        lastLaunch: undefined,
      };
      list.push(d);
      if (!timer) return;
      let chain: unknown;
      timer.onEnter = () => {
        chain = s.opChain;
      };
      timer.onReturn = () => {
        d.queued =
          kind === 'reconnect' ? s.connectQueued === true : s.opChain !== chain;
      };
    };
    for (const [owner, name, kind] of [
      [s, 'watchRestartTimer', 'restart'],
      [s.reconnect, 'timer', 'reconnect'],
    ] as const) {
      let value: unknown = owner[name];
      Object.defineProperty(owner, name, {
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
        () =>
          reconnecting().every((d) => d.tried) &&
          counted().every((d) => d.launches > 0),
        'a try after the last wait, and its watch',
        LAST_TRY_MS,
      ).catch((err: Error) => {
        throw new Error(`${err.message}, after ${describeAll(counted())}`);
      });
    }
    return {
      session,
      host,
      list: counted(),
      problems: all(),
    };
  });
}

/**
 * Each decision whose timer wasn't set for its wait, didn't keep to it, or
 * started nothing when it ran.
 */
function mistimed(list: Decision[]): string[] {
  return list
    .map((d) => {
      if (!d.timer) return `${d.name}'s timer wasn't set with setTimeout`;
      if (d.timer.delay !== d.wait) {
        return `${d.name} set a ${d.timer.delay} ms timer for its ${d.wait} ms wait`;
      }
      if (d.timer.tooSoon) {
        return `${d.name} began before its ${d.wait} ms wait`;
      }
      if (d.timer.cleared) return `${d.name}'s timer was cleared`;
      if (d.timer.tooLate) {
        return `${d.name}'s timer hadn't run once the test's timer 5 ms longer, set after it, had run`;
      }
      if (d.queued === false) {
        return d.kind === 'reconnect'
          ? `${d.name}'s timer ran without queueing a try to connect`
          : `${d.name}'s timer ran without queueing a start of the watch`;
      }
      return '';
    })
    .filter(Boolean);
}

/** The decisions so far, for a message. */
function describeAll(list: Decision[]): string {
  if (list.length === 0) return 'no decisions';
  return list
    .map((d) => {
      const notes = [
        d.timer?.entered ? '' : 'timer not run',
        d.kind === 'reconnect' && d.timer?.entered && !d.tried
          ? 'not tried'
          : '',
        d.timer?.entered && d.launches === 0 ? 'no watch' : '',
      ].filter(Boolean);
      return `${d.kind} ${d.wait} ms${notes.length ? ` (${notes.join(', ')})` : ''}`;
    })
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

/** Long enough for many `delta` starts one after another on a slow machine. */
const MANY_STARTS_MS = 120_000;

/**
 * Limits of the session's own that would end the watch tests' subject
 * early, set longer than the longest they wait (`MANY_STARTS_MS` and then
 * `LAST_TRY_MS`): the time a watch has to become ready, past which it is
 * rightly stopped and started again, and the time a watch has to stay up
 * before the counts of failures start again (`stableMs`).
 */
const SLOW_LIMIT_MS = MANY_STARTS_MS + LAST_TRY_MS + 30_000;
const slowLimits = {
  watchReadyTimeoutMs: SLOW_LIMIT_MS,
  stableMs: SLOW_LIMIT_MS,
};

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
      const timing = {...FAST_TIMING, ...slowLimits};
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
      // Its retries within the connection used up, it tries to connect anew
      // and fails. Only a try to connect runs `delta auth status`, up to
      // `oneShotAttempts` times while it fails, so one call more than that
      // since Delta went away means a second try has begun and the first has
      // failed. Many `delta` starts, one after another.
      const tries = FAST_TIMING.oneShotAttempts + 1;
      await waitFor(
        () => auths() >= connects + tries,
        'a try to reconnect that failed',
        30_000,
      );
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
        ...slowLimits,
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
    withFake((fake, sessions) =>
      recordTimers(async (calls) => {
        const {session, host} = privateSession(fake, sessions, {
          timing: {...FAST_TIMING, reconnectMaxMs: 60_000, retryMaxMs: 60_000},
        });
        const s = inside(session);
        assert.ok(
          Object.hasOwn(s.reconnect, 'timer'),
          'the schedule has no timer',
        );
        for (const name of ['connectQueued']) {
          assert.ok(Object.hasOwn(s, name), `the session has no ${name}`);
        }
        await connected(session);
        fake.script({offline: true});
        simpleRun(session, host, 'a question', 'offline answer');
        // Offline with the run unsent, and the next try waiting for its timer.
        await waitFor(
          () =>
            session.status().connection === 'offline' &&
            !s.store.drained &&
            s.reconnect.timer !== undefined &&
            !s.connectQueued,
          'a try to reconnect waiting for its timer',
          MANY_STARTS_MS,
        );
        const waiting = calls.get(s.reconnect.timer);
        // Each `connect()` the resume makes, which queues a try to connect.
        let connects = 0;
        const connect = session.connect.bind(session);
        s.connect = () => {
          connects++;
          return connect();
        };
        fake.script({});
        session.resume();
        // Read as `resume()` returns, before anything else can run: the try
        // that was waiting for its timer is called off, and a try to
        // connect is queued, by `connect()` or as `maybeConnect` queues one.
        assert.ok(waiting, 'the waiting try has no recorded timer');
        assert.equal(waiting.cleared, true, 'the waiting try was not cleared');
        assert.ok(
          connects > 0 || s.connectQueued === true,
          'no try to connect queued by the resume',
        );
        // And the session then sends what waited, whether or not that first
        // try succeeds; a try that fails rightly leads to another.
        await waitFor(
          () => session.status().connection === 'connected' && s.store.drained,
          'drained',
          MANY_STARTS_MS,
        );
      }),
    ));
});

describe('a failure that needs the user, after one that could pass', () => {
  // Each test here has a limit of ten minutes, and the armed try waits an
  // hour, as does counting a watch as stable: while a test can still pass,
  // the try hasn't fired by itself and the count of failed tries hasn't
  // started over. A test that reaches its limit fails. One attempt per
  // command, so the first failure arms the try at once.
  const LIMIT_MS = 10 * 60_000;
  const ARMED_MS = 60 * 60_000;
  const timing = {
    ...FAST_TIMING,
    oneShotAttempts: 1,
    retryBaseMs: ARMED_MS,
    retryMaxMs: ARMED_MS,
    reconnectMaxMs: ARMED_MS,
    stableMs: ARMED_MS,
  };

  /**
   * Starts a session whose first connect fails creating the thread, in a
   * way that can pass, and waits until the try to reconnect is armed. The
   * control: that try's timer is recorded, set for the hour, and neither
   * cleared nor run, after one failed try. From then on it counts each
   * `connectNow` and whether `/delta share` was under way when it began.
   */
  async function armedTry(
    fake: FakeDelta,
    sessions: DeltaSession[],
    calls: WeakMap<object, TimerCall>,
  ) {
    const {session, host} = privateSession(fake, sessions, {timing});
    const s = inside(session);
    simpleRun(session, host, 'a question', 'an answer');
    await waitFor(
      () =>
        session.status().connection === 'offline' &&
        s.reconnect.timer !== undefined &&
        !s.connectQueued,
      'a try to reconnect armed',
      MANY_STARTS_MS,
    );
    const handle = s.reconnect.timer;
    const armed = calls.get(handle);
    assert.ok(armed, 'the armed try has no recorded timer');
    assert.equal(armed.delay, ARMED_MS, 'the armed try’s wait');
    assert.equal(armed.cleared, false, 'the armed try was cleared already');
    assert.equal(armed.entered, false, 'the armed try ran already');
    assert.equal(s.reconnect.failures, 1, 'failed tries at the control');
    const armedAt = s.reconnect.at as number;
    assert.ok(Number.isFinite(armedAt), `the armed try's time: ${armedAt}`);
    const failure = session.status().error;
    assert.equal(failure?.retryable, true, 'the first failure can’t pass');
    assert.match(failure?.message ?? '', /^thread create: /);
    const connects: boolean[] = [];
    let sharing = false;
    const connectNow = s.connectNow.bind(s);
    s.connectNow = (...args: unknown[]) => {
      connects.push(sharing);
      return connectNow(...args);
    };
    const share = async () => {
      sharing = true;
      try {
        await session.share({kind: 'private'});
      } finally {
        sharing = false;
      }
    };
    return {session, s, handle, armed, armedAt, connects, share};
  }

  it(
    'calls off a try armed earlier once Delta refuses the thread after /delta share connected (S6.2)',
    {timeout: LIMIT_MS},
    () =>
      withFake((fake, sessions) =>
        recordTimers(async (calls) => {
          fake.script({
            failFirst: {create: 1},
            reject: [
              {
                sequence: 1,
                error: {
                  code: 'reload_required',
                  message: 'x',
                  retryable: false,
                },
              },
            ],
          });
          const {session, s, armed, connects, share} = await armedTry(
            fake,
            sessions,
            calls,
          );
          // `/delta share` without a thread connects by its own route,
          // which the armed try's time doesn't hold back, and creates the
          // thread; its sender is the one Delta refuses.
          await share();
          await waitFor(
            () => session.status().connection === 'error',
            'stopped until /delta resume',
            MANY_STARTS_MS,
          );
          assert.equal(session.status().error?.code, 'reload_required');
          // The refusal came to the connection `/delta share` made, the
          // only one since the control, and no try was armed after it.
          assert.deepEqual(connects, [true], 'connects since the control');
          assert.equal(s.reconnect.failures, 1, 'failed tries since');
          assert.equal(armed.cleared, true, 'the armed try was not called off');
          assert.equal(armed.entered, false, 'the armed try ran');
          assert.equal(s.reconnect.timer, undefined);
          assert.equal(s.reconnect.at, Number.POSITIVE_INFINITY);
          assert.equal(s.connectQueued, false);
          assert.equal(session.status().connection, 'error');
        }),
      ),
  );

  it(
    'calls off a try armed earlier once /delta share finds the user signed out (S6.2)',
    {timeout: LIMIT_MS},
    () =>
      withFake((fake, sessions) =>
        recordTimers(async (calls) => {
          fake.script({failFirst: {create: 1}});
          const {session, s, armed, armedAt, connects, share} = await armedTry(
            fake,
            sessions,
            calls,
          );
          fake.script({signedOut: true});
          const before = Date.now();
          await share();
          await waitFor(
            () => session.status().connection === 'signed_out',
            'signed out',
            MANY_STARTS_MS,
          );
          const now = Date.now();
          assert.deepEqual(connects, [true], 'connects since the control');
          assert.equal(s.reconnect.failures, 1, 'failed tries since');
          assert.equal(armed.cleared, true, 'the armed try was not called off');
          assert.equal(armed.entered, false, 'the armed try ran');
          assert.equal(s.reconnect.timer, undefined);
          // The signed-out wait, set when it was found: that wait from a
          // moment between asking to share and now, so earlier than the
          // armed try's time.
          const at = s.reconnect.at as number;
          assert.ok(
            at >= before + timing.reconnectDelayMs &&
              at <= now + timing.reconnectDelayMs,
            `the time to connect from: ${at}, between ${before} and ${now}`,
          );
          assert.ok(at < armedAt, `${at} not before the armed ${armedAt}`);
          assert.equal(s.connectQueued, false);
        }),
      ),
  );

  it(
    'keeps a try armed earlier when `delta` can’t be run (S6.2)',
    {timeout: LIMIT_MS},
    () =>
      withFake((fake, sessions) =>
        recordTimers(async (calls) => {
          fake.script({failFirst: {create: 1}});
          const {s, handle, armed, armedAt, connects, share} = await armedTry(
            fake,
            sessions,
            calls,
          );
          // `delta` can't be run from here on, as while it is replaced.
          chmodSync(fake.binary, 0o644);
          try {
            const before = Date.now();
            await share();
            await waitFor(
              () => s.conn === 'not_installed',
              '`delta` found missing',
              MANY_STARTS_MS,
            );
            const now = Date.now();
            assert.deepEqual(connects, [true], 'connects since the control');
            assert.equal(s.reconnect.failures, 1, 'failed tries since');
            // Still armed: the same timer, neither cleared nor run.
            assert.equal(armed.cleared, false, 'the armed try was called off');
            assert.equal(armed.entered, false, 'the armed try ran');
            assert.equal(s.reconnect.timer, handle);
            // New triggers wait the launch failure's wait from when it was
            // found, a moment between asking to share and now, which is
            // earlier than the armed try's time.
            const at = s.reconnect.at as number;
            assert.ok(
              at >= before + timing.reconnectDelayMs * 10 &&
                at <= now + timing.reconnectDelayMs * 10,
              `the time to connect from: ${at}, between ${before} and ${now}`,
            );
            assert.ok(at < armedAt, `${at} not before the armed ${armedAt}`);
          } finally {
            chmodSync(fake.binary, 0o755);
          }
        }),
      ),
  );
});
