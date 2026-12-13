// The diagnostic log's entries of what the session decided (SPEC.md S12.8):
// each wait before a retry, the wait for somebody else's turn, a turn taken
// over, records recorded again, a new thread, a pause, and the children of a
// killed pi, each made to happen by the stand-in in a whole session; and what
// those entries never hold. The log itself is tested in
// `diagnostics.test.ts`, the entries of S12.5 in `diagnostics-session.test.ts`.

import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import type {Entry} from '../diagnostics.ts';
import {type ProcessOps, realProcessOps} from '../housekeeping.ts';
import type {DeltaSession} from '../session.ts';
import {
  entries,
  label,
  listing,
  logFiles,
  logText,
  recordingBus,
} from './diagnostics-helpers.ts';
import {
  allSent,
  connected,
  cutShort,
  FAST_TIMING,
  type FakeDelta,
  inside,
  newSession,
  privateSession,
  REPO_CHECKOUT,
  simpleRun,
  waitFor,
  withFake,
} from './helpers.ts';
import {endRun, LONG_DRAIN, startRun} from './others-turns-helpers.ts';

/** Lets the log give the bus what it noted: it does so from a `setImmediate`. */
const given = () => new Promise((r) => setImmediate(r));

/** Each entry of `type` among `list`, without the fields every entry has. */
function of(list: Entry[], type: string): Record<string, unknown>[] {
  return list
    .filter((e) => e.type === type)
    .map(
      ({v: _v, n: _n, time: _t, pid: _p, session: _s, type: _y, ...rest}) =>
        rest,
    );
}

/** The waits before a retry of `what`, as given to the bus. */
const retries = (list: Entry[], what: string) =>
  of(list, 'retry').filter((e) => e.what === what);

/** The waits `backoff` (`sender.ts`) gives after 1, 2, ... failures. */
const backoff = (attempt: number, max = FAST_TIMING.retryMaxMs) =>
  Math.min(max, FAST_TIMING.retryBaseMs * 2 ** (attempt - 1));

/**
 * How a child of a dead pi ends when the session looks for it: already
 * gone, another program, its command line unreadable, or a `delta` child
 * that exits on `SIGTERM`, only on `SIGKILL`, or never.
 */
type Ending = 'gone' | 'other' | 'unknown' | 'term' | 'kill' | 'never';

/** The killed pis of `killedWith`, of `cutShort` and of the precaution test. */
const KILLED_PIS = new Set([3_999_990, 3_999_950, 3_999_953]);

/** How long, on the timers' clock, a test waits for pi's exit to end. */
const EXIT_BOUND_MS = 10_000;

/**
 * Settles as `p` does, or with `undefined` once `ms` have passed. Timers
 * don't read `Date.now`, so this holds while a test stops that clock.
 */
function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    p.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * The system's process operations, except for the made-up PIDs of
 * `children`, which end as given, and of `KILLED_PIS`, never alive: no real
 * process is involved, so how each ends doesn't depend on how fast the
 * machine is. A `delta` child's command line names `target`.
 */
function forcedOps(children: Map<number, Ending>, target = 'T'): ProcessOps {
  const alive = new Set(
    [...children].filter(([, e]) => e !== 'gone').map(([pid]) => pid),
  );
  return {
    ...realProcessOps,
    isAlive: (pid) => {
      if (KILLED_PIS.has(pid)) return false;
      return children.has(pid) ? alive.has(pid) : realProcessOps.isAlive(pid);
    },
    commandLine: async (pid) => {
      const ending = children.get(pid);
      if (ending === undefined) return realProcessOps.commandLine(pid);
      if (ending === 'unknown') return undefined;
      if (ending === 'other') return 'node server.js';
      return `delta --json thread watch ${target}`;
    },
    descendants: async (pid) =>
      children.has(pid) ? [] : realProcessOps.descendants?.(pid),
    kill: (pid, signal) => {
      const ending = children.get(pid);
      if (ending === undefined) return realProcessOps.kill(pid, signal);
      if (ending === (signal === 'SIGTERM' ? 'term' : 'kill')) {
        alive.delete(pid);
      }
    },
  };
}

/**
 * Leaves the state of `sessionId` as a pi with PID 3_999_990, killed while
 * it had `children` running, each a watch of `target`.
 */
async function killedWith(
  fake: FakeDelta,
  sessionId: string,
  children: number[],
  target = 'T',
): Promise<void> {
  const old = newSession(fake, {sessionId, pid: 3_999_990});
  await waitFor(() => old.session.status().mode !== undefined, 'init');
  await old.session.shutdown();
  const statePath = path.join(fake.stateDir, `${sessionId}.json`);
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  state.owner = {
    pid: 3_999_990,
    children: children.map((pid) => ({pid, kind: 'watch', target})),
  };
  writeFileSync(statePath, JSON.stringify(state));
}

/**
 * After `cutShort`: the sequence the records recorded again start from, the
 * first after those handed, and how many are marked to be recorded again:
 * every record of the reply but its user message, which Delta records
 * whatever turn it names (S6.6).
 */
function cutShortRerecord(fake: FakeDelta) {
  const statePath = path.join(fake.stateDir, 'session-1.json');
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  return {from: (state.sentThrough as number) + 1, marked: 4};
}

/**
 * Waits until the watch has reported pi's last turn ended and then a turn
 * of the teammate's running, in that order.
 */
async function teammateAfterOwnTurn(
  fake: FakeDelta,
  session: DeltaSession,
): Promise<void> {
  const s = inside(session);
  await waitFor(
    () => s.producerTurn?.status === 'finished' && s.threadIdle,
    'pi’s turn reported ended',
  );
  fake.teammateTurn(session.status().threadId as string, 'running');
  await waitFor(() => s.threadSeen && !s.threadIdle, 'the teammate running');
}

describe('waits before a retry', () => {
  it('notes each wait before connecting again, with its length and which retry it is (S12.8)', () =>
    withFake(async (fake, sessions) => {
      fake.script({offline: true});
      const bus = recordingBus();
      const {session, host} = privateSession(fake, sessions, {events: bus});
      simpleRun(session, host, 'one', 'two');
      await waitFor(
        () => retries(bus.got, 'connect').length >= 2,
        'two waits before connecting again',
      );
      fake.script({});
      await allSent(session);
      const max = FAST_TIMING.reconnectMaxMs;
      assert.deepEqual(retries(bus.got, 'connect').slice(0, 2), [
        {what: 'connect', ms: backoff(1, max), attempt: 1},
        {what: 'connect', ms: backoff(2, max), attempt: 2},
      ]);
    }));

  it('notes each wait before starting the watch again (S12.8)', () =>
    withFake(async (fake, sessions) => {
      fake.script({watchExitAfterReady: true});
      const bus = recordingBus();
      const {session, host} = privateSession(fake, sessions, {events: bus});
      simpleRun(session, host, 'one', 'two');
      await waitFor(
        () => retries(bus.got, 'watch').length >= 2,
        'two waits before starting the watch again',
      );
      fake.script({});
      // Each exit after `ready` is counted from the first, until the watch
      // has stayed up for `stableMs`: much longer than this test.
      assert.deepEqual(retries(bus.got, 'watch').slice(0, 2), [
        {what: 'watch', ms: backoff(1), attempt: 1},
        {what: 'watch', ms: backoff(2), attempt: 2},
      ]);
    }));

  it('notes the wait before starting `thread append` again after it failed (S12.8)', () =>
    withFake(async (fake, sessions) => {
      const bus = recordingBus();
      const {session, host} = privateSession(fake, sessions, {events: bus});
      await connected(session);
      fake.script({appendFailLines: 1});
      simpleRun(session, host, 'one', 'two');
      await allSent(session);
      assert.deepEqual(retries(bus.got, 'send'), [
        {what: 'send', ms: backoff(1), attempt: 1},
      ]);
    }));

  it('notes the mount’s own waits, then the session’s wait before starting file sync again (S12.8)', () =>
    withFake(async (fake, sessions) => {
      // Every mount fails, in a way that can pass.
      fake.script({mountFailTimes: 1000});
      const bus = recordingBus();
      const {session, host} = privateSession(fake, sessions, {events: bus});
      simpleRun(session, host, 'a question', 'an answer');
      await waitFor(
        () => retries(bus.got, 'mount_restart').length >= 1,
        'the session starting file sync again',
        30_000,
      );
      const own = retries(bus.got, 'mount');
      const tries = FAST_TIMING.maxConsecutiveFailures;
      assert.deepEqual(
        own.slice(0, tries),
        Array.from({length: tries}, (_, i) => ({
          what: 'mount',
          ms: backoff(i + 1),
          attempt: i + 1,
        })),
        listing(bus.got),
      );
      assert.deepEqual(retries(bus.got, 'mount_restart')[0], {
        what: 'mount_restart',
        ms: backoff(1, FAST_TIMING.reconnectMaxMs),
        attempt: 1,
      });
      const at = bus.got.findIndex((e) => e.what === 'mount_restart');
      assert.equal(
        bus.got.slice(0, at).filter((e) => e.what === 'mount').length,
        tries,
        'the mount’s own retries, all before',
      );
    }));
});

describe('waiting for somebody else’s turn', () => {
  it('notes the wait set, the records recorded again, the wait carried to the next pi, and its end when Delta reports no turn running (S12.8)', () =>
    withFake(async (fake, sessions) => {
      // pi's reply was handed to Delta but not stored before pi exited, and
      // Delta ended pi's turn; somebody else's turn runs now.
      await cutShort(fake);
      const {from, marked} = cutShortRerecord(fake);
      const thread = fake.threadOf('session-1') as string;
      fake.teammateTurn(thread, 'running');
      const first = recordingBus();
      const a = newSession(fake, {
        checkout: REPO_CHECKOUT(fake.root),
        pid: 3_999_940,
        events: first,
      });
      await waitFor(
        () => of(first.got, 'rerecord').length > 0,
        'the records recorded again',
      );
      await a.session.shutdown();
      // A new `running` goes ahead of them.
      assert.deepEqual(of(first.got, 'rerecord'), [
        {from, records: marked + 1, marked},
      ]);
      assert.deepEqual(of(first.got, 'turn_wait'), [{event: 'set', from}]);

      const second = recordingBus();
      const {session} = privateSession(fake, sessions, {events: second});
      await waitFor(() => second.got.length > 0, 'the start entry');
      assert.equal(of(second.got, 'start')[0]?.waitingFrom, from);
      await waitFor(
        () => inside(session).threadSeen && !inside(session).threadIdle,
        'the teammate seen running',
      );
      fake.teammateTurn(thread, 'idle');
      await allSent(session);
      await session.shutdown();
      assert.deepEqual(of(second.got, 'turn_wait'), [
        {event: 'end', from, reason: 'idle'},
      ]);
      assert.deepEqual(of(second.got, 'rerecord'), []);
    }));

  it('notes the wait’s end when pi starts a run of its own (S12.8)', () =>
    withFake(async (fake, sessions) => {
      await cutShort(fake);
      const {from} = cutShortRerecord(fake);
      const thread = fake.threadOf('session-1') as string;
      fake.teammateTurn(thread, 'running');
      const bus = recordingBus();
      const {session, host} = privateSession(fake, sessions, {events: bus});
      await waitFor(() => of(bus.got, 'turn_wait').length > 0, 'the wait');
      await waitFor(
        () => inside(session).threadSeen && !inside(session).threadIdle,
        'the teammate seen running',
      );
      startRun(session, host);
      endRun(session, host);
      await allSent(session);
      await session.shutdown();
      assert.deepEqual(of(bus.got, 'turn_wait'), [
        {event: 'set', from},
        {event: 'end', from, reason: 'own_run'},
      ]);
    }));
});

describe('records recorded again', () => {
  it('notes nothing when rewriting the journal failed (S12.8)', () =>
    withFake(async (fake, sessions) => {
      await cutShort(fake);
      const {from} = cutShortRerecord(fake);
      fake.teammateTurn(fake.threadOf('session-1') as string, 'running');
      const bus = recordingBus();
      const {session} = privateSession(fake, sessions, {events: bus});
      let tried = 0;
      inside(session).store.rewriteTail = () => {
        tried++;
        throw new Error('the journal can’t be written');
      };
      // The wait is set just before the rewrite.
      await waitFor(() => of(bus.got, 'turn_wait').length > 0, 'the wait');
      await session.shutdown();
      assert.ok(tried > 0, 'the rewrite tried');
      assert.deepEqual(of(bus.got, 'turn_wait'), [{event: 'set', from}]);
      assert.deepEqual(of(bus.got, 'rerecord'), []);
    }));

  it('counts a record marked as a precaution, which Delta had stored, among those marked (S12.8)', () =>
    withFake(async (fake, sessions) => {
      // As in `rerecord.test.ts`: Delta stored pi's whole turn, but its
      // receipts were lost and pi was killed.
      const a = newSession(fake, {
        checkout: REPO_CHECKOUT(fake.root),
        pid: 3_999_953,
      });
      simpleRun(a.session, a.host, 'hello', 'hi');
      await allSent(a.session);
      fake.script({silentReceipts: true});
      simpleRun(a.session, a.host, 'a question', 'the reply');
      const s = inside(a.session);
      await waitFor(
        () =>
          fake.producer('session-1')?.turn?.status === 'finished' &&
          (fake.producer('session-1')?.records.length ?? 0) >=
            s.store.state.sentThrough,
        'the turn stored without receipts',
      );
      const from = s.store.state.sentThrough + 1;
      s.store.freeze();
      s.journalBroken = true;
      s.markStopped();
      fake.crash();
      fake.script({});
      const bus = recordingBus();
      const {session} = privateSession(fake, sessions, {
        events: bus,
        processOps: forcedOps(new Map()),
      });
      await allSent(session);
      await session.shutdown();
      // Delta answered `duplicate` to each: it refused none. The reply was
      // marked as a precaution, and is recorded again between a new
      // `running` and `idle`.
      assert.deepEqual(of(bus.got, 'refused'), []);
      assert.deepEqual(of(bus.got, 'rerecord'), [
        {from, records: 3, marked: 1},
      ]);
    }));
});

describe('a turn taken over', () => {
  it('notes a run of pi’s own taking over the turn Delta last reported running, and none when it reported none (S12.8)', () =>
    withFake(async (fake, sessions) => {
      const bus = recordingBus();
      const {session, host} = privateSession(fake, sessions, {events: bus});
      await connected(session);
      simpleRun(session, host, 'one', 'two');
      await allSent(session);
      // pi's own turn reported ended, then the teammate's reported running.
      await teammateAfterOwnTurn(fake, session);
      await given();
      assert.deepEqual(of(bus.got, 'takeover'), [], 'none for the first run');
      startRun(session, host);
      const turn = inside(session).store.state.openTurn?.sequence;
      await given();
      assert.deepEqual(of(bus.got, 'takeover'), [{by: 'self', turn}]);
      endRun(session, host);
      await allSent(session);
      await session.shutdown();
      assert.deepEqual(of(bus.got, 'takeover'), [{by: 'self', turn}]);
    }));

  it('notes pi’s turn taken over by somebody else (S12.8)', () =>
    withFake(async (fake, sessions) => {
      const bus = recordingBus();
      const {session, host} = privateSession(fake, sessions, {events: bus});
      await connected(session);
      startRun(session, host);
      const turn = inside(session).store.state.openTurn?.sequence;
      await waitFor(
        () => fake.producer('session-1')?.turn?.status === 'running',
        'pi’s turn running in Delta',
      );
      fake.teammateTurn(session.status().threadId as string, 'running');
      await waitFor(
        () => of(bus.got, 'takeover').length > 0,
        'the takeover noted',
      );
      endRun(session, host);
      await session.shutdown();
      assert.deepEqual(of(bus.got, 'takeover'), [{by: 'other', turn}]);
    }));
});

describe('a new thread', () => {
  it('notes a move to a new thread after a sequence gap, by its generation and reason (S12.8)', () =>
    withFake(async (fake, sessions) => {
      fake.script({gapAt: 3});
      const bus = recordingBus();
      const {session, host} = privateSession(fake, sessions, {events: bus});
      simpleRun(session, host, 'hello', 'world');
      await waitFor(() => session.status().generation === 1, 'new thread');
      await allSent(session);
      assert.deepEqual(of(bus.got, 'generation'), [
        {generation: 1, reason: 'sequence_gap'},
      ]);
    }));

  it('notes a move to a new thread when the saved state was lost (S12.8)', () =>
    withFake(async (fake, sessions) => {
      fake.seedProducer('session-1', 12);
      const bus = recordingBus();
      const {session, host} = privateSession(fake, sessions, {events: bus});
      simpleRun(session, host, 'hi', 'there');
      await waitFor(() => session.status().generation === 1, 'new thread');
      await allSent(session);
      assert.deepEqual(of(bus.got, 'generation'), [
        {generation: 1, reason: 'state_lost'},
      ]);
    }));

  it('notes a move to a new thread decided while the session opens, after its start entry (S12.8)', () =>
    withFake(async (fake, sessions) => {
      // Five records journalled without sending (no checkout: manual).
      const a = newSession(fake, {pid: 3_999_970});
      await waitFor(() => a.session.status().mode !== undefined, 'init');
      simpleRun(a.session, a.host, 'kept', 'records');
      await a.session.shutdown();
      const file = path.join(fake.stateDir, 'session-1.journal.jsonl');
      const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
      assert.equal(lines.length, 5);
      writeFileSync(
        file,
        `${[...lines.slice(0, 2), ...lines.slice(3)].join('\n')}\n`,
      );
      const bus = recordingBus();
      const {session} = privateSession(fake, sessions, {events: bus});
      await allSent(session);
      assert.deepEqual(
        bus.got.map(label).slice(0, 2),
        ['start', 'generation'],
        listing(bus.got),
      );
      assert.deepEqual(of(bus.got, 'generation'), [
        {generation: 1, reason: 'journal_lost'},
      ]);
    }));
});

describe('/delta pause and /delta resume', () => {
  it('notes a pause asked for during a run, taking effect once the run ends, sending stopped, and resume (S12.8)', () =>
    withFake(async (fake, sessions) => {
      const bus = recordingBus();
      const {session, host} = privateSession(fake, sessions, {events: bus});
      await connected(session);
      startRun(session, host);
      assert.equal(session.pause().ok, true);
      await given();
      assert.deepEqual(of(bus.got, 'pause'), [{event: 'asked'}]);
      endRun(session, host);
      await waitFor(() => session.status().connection === 'paused', 'paused');
      assert.equal(session.resume().ok, true);
      assert.equal(session.resume().ok, true);
      await given();
      // How many were left depends on how fast Delta answered within the
      // pause's limit; the tests below force it.
      const noted = of(bus.got, 'pause');
      assert.equal(typeof noted[2]?.left, 'number');
      assert.deepEqual(
        noted.map(({left: _l, ...e}) => e),
        [
          {event: 'asked'},
          {event: 'takes_effect'},
          {event: 'sending_stopped'},
          {event: 'resumed', wasPaused: true},
          {event: 'resumed', wasPaused: false},
        ],
      );
      await allSent(session);
    }));

  it('notes sending stopped only once the pause has sent what came before it (S12.8)', () =>
    withFake(async (fake, sessions) => {
      const bus = recordingBus();
      const {session, host} = privateSession(fake, sessions, {
        events: bus,
        ...LONG_DRAIN,
      });
      await connected(session);
      await allSent(session);
      // Delta stores nothing and answers nothing until the test says so.
      fake.script({receiptsHeld: true});
      simpleRun(session, host, 'one', 'two');
      assert.equal(session.pause().ok, true);
      await waitFor(() => inside(session).pauseDraining, 'the pause sending');
      await given();
      assert.deepEqual(of(bus.got, 'pause'), [
        {event: 'asked'},
        {event: 'takes_effect'},
      ]);
      fake.script({});
      await waitFor(() => session.status().connection === 'paused', 'paused');
      assert.deepEqual(of(bus.got, 'pause').slice(2), [
        {event: 'sending_stopped', left: 0},
      ]);
    }));

  it('notes how much was left when a pause stopped sending at its time limit (S12.8)', () =>
    withFake(async (fake, sessions) => {
      const bus = recordingBus();
      const {session, host} = privateSession(fake, sessions, {
        events: bus,
        timing: {...FAST_TIMING, pauseDrainMs: 300},
      });
      await connected(session);
      await allSent(session);
      // Delta stores nothing and answers nothing until the test says so.
      fake.script({receiptsHeld: true});
      simpleRun(session, host, 'one', 'two');
      const unanswered = session.status().queued;
      assert.equal(session.pause().ok, true);
      await waitFor(() => session.status().connection === 'paused', 'paused');
      fake.script({});
      await session.shutdown();
      assert.deepEqual(
        of(bus.got, 'pause').filter((e) => e.event === 'sending_stopped'),
        [{event: 'sending_stopped', left: unanswered}],
      );
    }));
});

describe('the children of a killed pi', () => {
  it('notes how each child of this session’s killed pi ended (S12.8)', () =>
    withFake(async (fake, sessions) => {
      const children = new Map<number, Ending>([
        [3_999_801, 'gone'],
        [process.pid, 'term'], // this pi's own PID now
        [3_999_802, 'other'],
        [3_999_803, 'unknown'],
        [3_999_804, 'term'],
        [3_999_810, 'term'],
        [3_999_805, 'kill'],
        [3_999_806, 'never'],
      ]);
      await killedWith(fake, 'session-1', [...children.keys()]);
      const bus = recordingBus();
      const {session} = privateSession(fake, sessions, {
        events: bus,
        processOps: forcedOps(children),
      });
      // `running` only once the session has waited for SIGKILL to work.
      await waitFor(() => of(bus.got, 'orphans').length > 0, 'noted');
      await session.shutdown();
      assert.deepEqual(of(bus.got, 'orphans'), [
        {
          of: 'own',
          found: 8,
          exited: 2,
          notDelta: 1,
          unknown: 1,
          stopped: 2,
          killed: 1,
          running: 1,
        },
      ]);
    }));

  it('counts a child still running when pi’s exit ends the wait, and signals it no more (S12.8)', () =>
    withFake(async (fake) => {
      const child = 3_999_809;
      const children = new Map<number, Ending>([[child, 'never']]);
      await killedWith(fake, 'session-1', [child]);
      const forced = forcedOps(children);
      const signals: string[] = [];
      const realNow = Date.now;
      let exiting: Promise<{error?: unknown}> | undefined;
      const bus = recordingBus();
      const {session} = newSession(fake, {
        events: bus,
        processOps: {
          ...forced,
          kill: (pid, signal) => {
            if (pid === child) signals.push(signal);
            forced.kill(pid, signal);
            if (pid !== child || signal !== 'SIGTERM') return;
            // pi exits once the child is signalled, and the clock stands
            // still until then, so the wait for SIGTERM to work can't run
            // out first. A shutdown that ended the wait before it began
            // would pass too.
            const now = realNow();
            Date.now = () => now;
            exiting = session.shutdown().then(
              () => ({}),
              (error: unknown) => ({error}),
            );
          },
        },
      });
      let ended: {error?: unknown} | undefined;
      try {
        await waitFor(() => exiting !== undefined, 'the child signalled');
        ended = await within(
          exiting as Promise<{error?: unknown}>,
          EXIT_BOUND_MS,
        );
      } finally {
        Date.now = realNow;
      }
      if (ended === undefined) {
        // With the clock going again, the wait runs out by itself.
        await within(exiting as Promise<{error?: unknown}>, EXIT_BOUND_MS);
        assert.fail(
          `pi’s exit didn’t end within ${EXIT_BOUND_MS} ms of the child’s SIGTERM`,
        );
      }
      if (ended.error !== undefined) throw ended.error;
      assert.deepEqual(signals, ['SIGTERM']);
      assert.deepEqual(of(bus.got, 'orphans'), [
        {
          of: 'own',
          found: 1,
          exited: 0,
          notDelta: 0,
          unknown: 0,
          stopped: 0,
          killed: 0,
          running: 1,
        },
      ]);
    }));

  it('notes how each child of another session’s killed pi ended, and nothing when none was found (S12.8)', () =>
    withFake(async (fake, sessions) => {
      const children = new Map<number, Ending>([[3_999_807, 'term']]);
      await killedWith(fake, 'old', [...children.keys()]);
      const bus = recordingBus();
      const {session} = privateSession(fake, sessions, {
        sessionId: 'new',
        events: bus,
        processOps: forcedOps(children),
      });
      await waitFor(() => of(bus.got, 'orphans').length > 0, 'noted');
      await session.shutdown();
      assert.deepEqual(of(bus.got, 'orphans'), [
        {
          of: 'others',
          found: 1,
          exited: 0,
          notDelta: 0,
          unknown: 0,
          stopped: 1,
          killed: 0,
          running: 0,
        },
      ]);
    }));
});

/** Put wherever the session's content, or an error's text, can be. */
const MARK = 'zqxmark';

/** The words each string field of an entry of S12.8 may hold. */
const WORDS: Record<string, string[]> = {
  what: ['connect', 'watch', 'send', 'mount', 'mount_restart'],
  event: ['set', 'end', 'asked', 'takes_effect', 'sending_stopped', 'resumed'],
  reason: ['idle', 'own_run', 'new_thread'].concat([
    'journal_lost',
    'state_lost',
    'sequence_gap',
  ]),
  by: ['self', 'other'],
  of: ['own', 'others'],
};

const NEW = ['retry', 'turn_wait', 'takeover', 'rerecord', 'generation'].concat(
  ['pause', 'orphans'],
);

describe('what the entries of S12.8 hold', () => {
  it('hold only numbers, flags and fixed words, and nothing of what the session read (S12.6, S12.8)', () =>
    withFake(async (fake, sessions) => {
      // A reply cut short in a turn Delta ended, while a teammate's runs;
      // and a child of the dead pi whose command line and target hold the
      // mark.
      await cutShort(fake);
      const statePath = path.join(fake.stateDir, 'session-1.json');
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      state.owner = {
        pid: 3_999_950, // `cutShort`'s
        children: [{pid: 3_999_808, kind: 'watch', target: MARK}],
      };
      writeFileSync(statePath, JSON.stringify(state));
      const thread = fake.threadOf('session-1') as string;
      fake.teammateTurn(thread, 'running');
      const ops = forcedOps(new Map([[3_999_808, 'term']]), MARK);
      const bus = recordingBus();
      const {session, host} = privateSession(fake, sessions, {
        events: bus,
        processOps: ops,
      });
      const s = inside(session);
      await waitFor(() => of(bus.got, 'rerecord').length > 0, 'rerecord');
      fake.teammateTurn(thread, 'idle');
      await allSent(session, 'the rest sent');
      // A refusal Delta says can pass, its text marked.
      fake.script({
        reject: [
          {
            sequence: s.store.peekSequence(),
            error: {code: 'disconnected', message: MARK, retryable: true},
          },
        ],
      });
      simpleRun(session, host, `${MARK} again`, `${MARK} answer`);
      await allSent(session, 'the refused record sent');
      // A sequence gap: a new thread.
      fake.script({gapAt: s.store.peekSequence()});
      simpleRun(session, host, `${MARK} more`, `${MARK} reply`);
      await waitFor(() => session.status().generation === 1, 'new thread');
      await allSent(session, 'the new thread sent');
      // A run of pi's taking over the teammate's turn, then taken over.
      await teammateAfterOwnTurn(fake, session);
      host.idle = false;
      session.onAgentStart();
      session.onMessageEnd({role: 'user', content: `${MARK} prompt`});
      const run = s.store.state.openTurn?.sequence;
      const externalId = session.status().externalId as string;
      await waitFor(
        () => fake.producer(externalId)?.turn?.status === 'running',
        'pi’s turn running in Delta',
      );
      await given();
      const before = bus.got.length;
      const newThread = session.status().threadId as string;
      fake.teammateTurn(newThread, 'running');
      await waitFor(
        () =>
          of(bus.got.slice(before), 'takeover').some(
            (e) => e.by === 'other' && e.turn === run,
          ),
        'this run taken over',
      );
      endRun(session, host);
      fake.teammateTurn(newThread, 'idle');
      await allSent(session, 'the run sent');
      assert.equal(session.pause().ok, true);
      await waitFor(() => session.status().connection === 'paused', 'paused');
      assert.equal(session.resume().ok, true);
      await allSent(session, 'resumed and sent');
      await session.shutdown();
      const log = entries(fake);
      for (const type of NEW) {
        assert.ok(of(log, type).length > 0, `${type}\n${listing(log)}`);
      }
      for (const e of log.filter((e) => NEW.includes(e.type as string))) {
        const {v: _v, time: _t, session: _s, type: _y, ...rest} = e;
        for (const [key, value] of Object.entries(rest)) {
          if (typeof value === 'string') {
            assert.ok(WORDS[key]?.includes(value), `${key}: ${value}`);
          } else {
            assert.ok(
              typeof value === 'boolean' || Number.isFinite(value),
              `${e.type} ${key}: ${JSON.stringify(value)}`,
            );
          }
        }
      }
      const {file, previous} = logFiles(fake);
      const text = logText(previous) + logText(file);
      assert.ok(!text.includes(MARK), 'the mark in the log');
      assert.ok(!JSON.stringify(bus.got).includes(MARK), 'on the bus');
    }));
});
