// The diagnostic log's entries of what the session decided (SPEC.md S12.8):
// each wait before a retry, the wait for somebody else's turn, a turn taken
// over, records recorded again, a new thread, a pause, and the children of a
// killed pi, each made to happen by the stand-in in a whole session; and what
// those entries never hold. The log itself is tested in
// `diagnostics.test.ts`, the entries of S12.5 in `diagnostics-session.test.ts`.

import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import type {Entry} from '../diagnostics.ts';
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
import {endRun, startRun} from './others-turns-helpers.ts';

const NO_PS = (() => {
  try {
    execFileSync('ps', ['-o', 'command=', '-p', String(process.pid)], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return false;
  } catch {
    return 'ps cannot run here';
  }
})();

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

/** A process `ps` shows as `delta --json thread watch T`, until killed. */
function deltaLike() {
  const child = spawn(
    process.execPath,
    ['-e', 'setTimeout(()=>{}, 30000)', '--', '--json', 'thread', 'watch', 'T'],
    {stdio: 'ignore', argv0: 'delta'},
  );
  const exited = new Promise<void>((r) => child.on('exit', () => r()));
  return {child, exited};
}

/**
 * Leaves the state of `sessionId` as a pi with PID 3_999_990, killed while
 * it had `children` running.
 */
async function killedWith(
  fake: FakeDelta,
  sessionId: string,
  children: {pid: number}[],
): Promise<void> {
  const old = newSession(fake, {sessionId, pid: 3_999_990});
  await waitFor(() => old.session.status().mode !== undefined, 'init');
  await old.session.shutdown();
  const statePath = path.join(fake.stateDir, `${sessionId}.json`);
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  state.owner = {
    pid: 3_999_990,
    children: children.map((c) => ({pid: c.pid, kind: 'watch', target: 'T'})),
  };
  writeFileSync(statePath, JSON.stringify(state));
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
      const thread = fake.threadOf('session-1') as string;
      fake.teammateTurn(thread, 'running');
      const first = recordingBus();
      const a = newSession(fake, {
        checkout: REPO_CHECKOUT(fake.root),
        pid: 3_999_940,
        events: first,
      });
      await waitFor(
        () => of(first.got, 'turn_wait').length > 0,
        'the wait set',
      );
      await waitFor(
        () => of(first.got, 'rerecord').length > 0,
        'the records recorded again',
      );
      await a.session.shutdown();
      const [set] = of(first.got, 'turn_wait');
      const [rerecord] = of(first.got, 'rerecord');
      assert.deepEqual(set, {event: 'set', from: rerecord?.from});
      assert.equal(rerecord?.newTurn, true);
      assert.ok((rerecord?.records as number) > 0, JSON.stringify(rerecord));
      assert.equal(typeof rerecord?.refused, 'number');

      const second = recordingBus();
      const {session} = privateSession(fake, sessions, {events: second});
      await waitFor(() => second.got.length > 0, 'the start entry');
      assert.equal(of(second.got, 'start')[0]?.waitingFrom, set?.from);
      await waitFor(
        () => inside(session).threadSeen && !inside(session).threadIdle,
        'the teammate seen running',
      );
      await given();
      assert.deepEqual(of(second.got, 'turn_wait'), []);
      fake.teammateTurn(thread, 'idle');
      await allSent(session);
      assert.deepEqual(of(second.got, 'turn_wait'), [
        {event: 'end', from: set?.from, reason: 'idle'},
      ]);
    }));

  it('notes the wait’s end when pi starts a run of its own (S12.8)', () =>
    withFake(async (fake, sessions) => {
      await cutShort(fake);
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
      await given();
      const [set, end] = of(bus.got, 'turn_wait');
      assert.deepEqual(end, {event: 'end', from: set?.from, reason: 'own_run'});
      endRun(session, host);
      await allSent(session);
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
      await given();
      assert.deepEqual(of(bus.got, 'takeover'), []);
      const thread = session.status().threadId as string;
      fake.teammateTurn(thread, 'running');
      await waitFor(
        () => inside(session).threadSeen && !inside(session).threadIdle,
        'the teammate seen running',
      );
      startRun(session, host);
      const turn = inside(session).store.state.openTurn?.sequence;
      await given();
      assert.deepEqual(of(bus.got, 'takeover'), [{by: 'self', turn}]);
      endRun(session, host);
      await allSent(session);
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
      assert.deepEqual(of(bus.got, 'takeover'), [{by: 'other', turn}]);
      endRun(session, host);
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
      assert.deepEqual(of(bus.got, 'pause'), [
        {event: 'asked'},
        {event: 'takes_effect'},
        {event: 'sending_stopped', left: 0},
        {event: 'resumed', wasPaused: true},
        {event: 'resumed', wasPaused: false},
      ]);
      await allSent(session);
    }));

  it('notes how much was left when a pause stopped sending at its time limit (S12.8)', () =>
    withFake(async (fake, sessions) => {
      const bus = recordingBus();
      const {session, host} = privateSession(fake, sessions, {
        events: bus,
        timing: {...FAST_TIMING, pauseDrainMs: 300},
      });
      await connected(session);
      // Delta stores nothing and answers nothing until the test says so.
      fake.script({receiptsHeld: true});
      simpleRun(session, host, 'one', 'two');
      assert.equal(session.pause().ok, true);
      await waitFor(() => session.status().connection === 'paused', 'paused');
      const stopped = of(bus.got, 'pause').find(
        (e) => e.event === 'sending_stopped',
      );
      assert.ok((stopped?.left as number) > 0, listing(bus.got));
      fake.script({});
    }));
});

describe('the children of a killed pi', () => {
  it(
    'notes how each child of this session’s killed pi ended (S12.8)',
    {
      skip: NO_PS,
    },
    () =>
      withFake(async (fake, sessions) => {
        const delta = deltaLike();
        // Another program, and one that has already exited.
        const other = spawn(
          process.execPath,
          ['-e', 'setTimeout(()=>{}, 30000)'],
          {
            stdio: 'ignore',
          },
        );
        const gone = spawn(process.execPath, ['-e', ''], {stdio: 'ignore'});
        await new Promise((r) => gone.on('exit', r));
        try {
          await killedWith(fake, 'session-1', [
            {pid: delta.child.pid as number},
            {pid: other.pid as number},
            {pid: gone.pid as number},
          ]);
          const bus = recordingBus();
          privateSession(fake, sessions, {events: bus});
          await waitFor(() => of(bus.got, 'orphans').length > 0, 'noted');
          await delta.exited;
          assert.equal(delta.child.signalCode, 'SIGTERM');
          assert.deepEqual(of(bus.got, 'orphans'), [
            {
              of: 'own',
              found: 3,
              exited: 1,
              notDelta: 1,
              unknown: 0,
              stopped: 1,
              killed: 0,
              running: 0,
            },
          ]);
        } finally {
          delta.child.kill('SIGKILL');
          other.kill('SIGKILL');
        }
      }),
  );

  it(
    'notes how each child of another session’s killed pi ended, and nothing when none was found (S12.8)',
    {
      skip: NO_PS,
    },
    () =>
      withFake(async (fake, sessions) => {
        const delta = deltaLike();
        try {
          await killedWith(fake, 'old', [{pid: delta.child.pid as number}]);
          const bus = recordingBus();
          privateSession(fake, sessions, {sessionId: 'new', events: bus});
          await waitFor(() => of(bus.got, 'orphans').length > 0, 'noted');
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
        } finally {
          delta.child.kill('SIGKILL');
        }
      }),
  );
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
  it(
    'hold only numbers, flags and fixed words, and nothing of what the session read (S12.6, S12.8)',
    {
      skip: NO_PS,
    },
    () =>
      withFake(async (fake, sessions) => {
        // A child of a killed pi whose command line and target hold the mark.
        const child = spawn(
          process.execPath,
          ['-e', 'setTimeout(()=>{}, 30000)', '--', 'thread', 'watch', MARK],
          {stdio: 'ignore', argv0: 'delta'},
        );
        try {
          const old = newSession(fake, {pid: 3_999_990});
          await waitFor(() => old.session.status().mode !== undefined, 'init');
          await old.session.shutdown();
          const statePath = path.join(fake.stateDir, 'session-1.json');
          const state = JSON.parse(readFileSync(statePath, 'utf8'));
          state.owner = {
            pid: 3_999_990,
            children: [{pid: child.pid, kind: 'watch', target: MARK}],
          };
          writeFileSync(statePath, JSON.stringify(state));
          // A refusal Delta says can pass, its text marked; a sequence gap.
          fake.script({
            reject: [
              {
                sequence: 3,
                error: {code: 'disconnected', message: MARK, retryable: true},
              },
            ],
            gapAt: 5,
          });
          const bus = recordingBus();
          const {session, host} = privateSession(fake, sessions, {events: bus});
          simpleRun(session, host, `${MARK} prompt`, `${MARK} answer`);
          await waitFor(() => session.status().generation === 1, 'new thread');
          await allSent(session);
          assert.equal(session.pause().ok, true);
          await waitFor(
            () => session.status().connection === 'paused',
            'paused',
          );
          assert.equal(session.resume().ok, true);
          await allSent(session);
          await session.shutdown();
          const log = entries(fake);
          for (const type of ['retry', 'generation', 'pause', 'orphans']) {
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
        } finally {
          child.kill('SIGKILL');
        }
      }),
  );
});
