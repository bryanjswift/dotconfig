// What happens when pi exits (SPEC.md sections 6.4 and 13.2): the wait for
// Delta to acknowledge what is queued, and the process ending right after.
// pi's print and JSON modes return without `process.exit()`, so any timer left
// running after `shutdown()` keeps pi alive; those cases run a session in a
// real Node process and time its exit.

import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {appendFileSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import type {DeltaSession} from '../session.ts';
import {
  assertComplete,
  connected,
  cutShort,
  FAST_TIMING,
  FakeDelta,
  inside,
  isIdle,
  journalLines,
  newSession,
  privateSession,
  REPO_CHECKOUT,
  simpleRun,
  sleep,
  teammate,
  text,
  waitFor,
  withFake,
  written,
} from './helpers.ts';
import {
  entryOf,
  parentReady,
  Subagent,
  shutdown,
  startParent,
} from './subagent-harness.ts';

const child = path.join(import.meta.dirname, 'exit-child.ts');

/** Milliseconds from `shutdown()` resolving to the process exiting. */
function exitLag(
  kind: string,
  fake: FakeDelta,
  binary = fake.binary,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      process.execPath,
      [child, kind, binary, fake.stateDir, fake.root],
      {stdio: ['ignore', 'pipe', 'pipe']},
    );
    let out = '';
    let err = '';
    let doneAt: number | undefined;
    const kill = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(
        new Error(
          doneAt === undefined
            ? `no shutdown within 20 s: ${err}`
            : `still running ${Date.now() - doneAt} ms after shutdown`,
        ),
      );
    }, 20_000);
    proc.stdout.on('data', (d) => {
      out += String(d);
      if (doneAt === undefined && out.includes('shutdown-done')) {
        doneAt = Date.now();
        // Fail fast rather than wait out a leaked 10 s flush timer.
        setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) {
            clearTimeout(kill);
            proc.kill('SIGKILL');
            reject(new Error('still running 3 s after shutdown'));
          }
        }, 3000).unref();
      }
    });
    proc.stderr.on('data', (d) => {
      err += String(d);
    });
    proc.on('exit', (code) => {
      clearTimeout(kill);
      if (doneAt === undefined) {
        reject(new Error(`exited (${code}) before shutdown finished: ${err}`));
      } else resolve(Date.now() - doneAt);
    });
  });
}

describe('pi can exit right after shutdown', () => {
  for (const kind of ['synced', 'manual', 'paused', 'offline']) {
    it(`${kind === 'offline' ? 'an' : 'a'} ${kind} session leaves no timer behind (S13.2)`, async () => {
      const fake = new FakeDelta();
      try {
        const lag = await exitLag(kind, fake);
        assert.ok(lag < 1000, `exited ${lag} ms after shutdown`);
      } finally {
        fake.cleanup();
      }
    });
  }
});

/** The fake's long-lived processes still running. */
function fakeAlive(fake: FakeDelta): number[] {
  const {pids} = fake.state();
  return [...pids.watch, ...pids.append, ...pids.mount].filter((pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  });
}

describe('pi exits with a deltaBinary that is a wrapper script', () => {
  for (const kind of ['synced', 'exit-now']) {
    it(`stops what the wrapper started: ${kind} (S13.3)`, async () => {
      const fake = new FakeDelta();
      try {
        const lag = await exitLag(kind, fake, fake.wrapper());
        assert.ok(lag < 1000, `exited ${lag} ms after shutdown`);
        const until = Date.now() + 2000;
        while (fakeAlive(fake).length > 0 && Date.now() < until) {
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.deepEqual(
          fakeAlive(fake),
          [],
          JSON.stringify(fake.state().pids),
        );
      } finally {
        fake.cleanup();
      }
    });
  }
});

describe('the shutdown flush', () => {
  it('keeps sending until the slow first receipt arrives (S6.4)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({firstReceiptDelayMs: 2500});
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, shutdownFlushMs: 10_000},
      });
      simpleRun(session, host, 'one prompt', 'one answer');
      const started = Date.now();
      await session.shutdown();
      assert.ok(Date.now() - started < 9000, 'bounded');
      assert.deepEqual(journalLines(fake), []);
      const records = fake.producer('session-1')?.records ?? [];
      assert.equal(records.length, 5);
      assert.ok(isIdle(records.at(-1)));
      assert.equal(fake.producer('session-1')?.turn?.status, 'finished');
      assert.deepEqual(host.stderr, []);
    });
  });

  it('gives up at once when signed out, and says what was not sent (S6.4)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({signedOut: true});
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, shutdownFlushMs: 10_000},
      });
      simpleRun(session, host, 'one prompt', 'one answer');
      const started = Date.now();
      await session.shutdown();
      assert.ok(Date.now() - started < 3000, 'did not wait out the bound');
      assert.equal(host.stderr.length, 1);
      assert.match(
        host.stderr[0] ?? '',
        /5 records .* were not sent\. Resuming the session sends them; what belongs to a turn Delta has closed since is recorded as a new turn\./,
      );
      assert.equal(journalLines(fake).length, 5);
    });
  });

  it('waits for the fresh idle that replaces a rejected one (S6.4)', async () => {
    await withFake(async (fake, sessions) => {
      const bad = {
        code: 'invalid_record',
        message: 'bad idle',
        retryable: false,
      };
      // Receipts slower than the kill grace: stopping early loses them.
      fake.script({receiptDelayMs: 450, reject: [{sequence: 5, error: bad}]});
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, shutdownFlushMs: 10_000, killGraceMs: 150},
      });
      simpleRun(session, host, 'hello', 'world');
      await session.shutdown();
      const p = fake.producer('session-1');
      assert.ok(isIdle(p?.records.at(-1)), text(p?.records.at(-1)));
      assert.equal(p?.turn?.status, 'finished');
      assert.deepEqual(host.stderr, []);
    });
  });

  it('waits for a new generation that has more records than the old one (S6.4)', async () => {
    await withFake(async (fake, sessions) => {
      fake.seedProducer('session-1', 10);
      fake.script({receiptDelayMs: 450});
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, shutdownFlushMs: 10_000, killGraceMs: 150},
      });
      simpleRun(session, host, 'hello', 'world');
      await session.shutdown();
      const p = fake.producer('session-1.g1');
      assert.ok(isIdle(p?.records.at(-1)), text(p?.records.at(-1)));
      assert.equal(p?.turn?.status, 'finished');
      assert.deepEqual(host.stderr, []);
    });
  });

  it('gives up waiting at exit when the session can’t send (S6.4)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions, {
        timing: {shutdownFlushMs: 3000},
      });
      await parentReady(parent);
      fake.script({delays: {'thread create': 6000}});
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.run('A task', 'An answer');
      await sleep(100);
      // The session went offline after it got its thread.
      // biome-ignore lint/suspicious/noExplicitAny: putting the session offline
      (parent.session as any).setConn('offline', {message: 'offline'});
      const started = Date.now();
      await shutdown(parent);
      const took = Date.now() - started;
      assert.ok(took < 1500, `shutdown took ${took} ms`);
    }));

  it('gives up waiting at exit for a subagent whose session has no thread and has given up (S6.4)', () =>
    withFake(async (fake, sessions) => {
      // Giving up takes well under a second. Waiting instead lasts the whole
      // `shutdownFlushMs`, 20 s here, so the limit of half of that leaves a
      // busy machine 10 s and still tells the two apart. The session's
      // `thread create` outlasts both; shutdown stops it.
      const flushMs = 20_000;
      const parent = startParent(fake, sessions, {
        timing: {shutdownFlushMs: flushMs},
      });
      fake.script({delays: {'thread create': 60_000}});
      simpleRun(parent.session, parent.host, 'a prompt', 'an answer');
      await waitFor(
        () => parent.session.status().connection === 'connecting',
        'the session creating its thread',
      );
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.run('A task', 'An answer');
      const recording = () =>
        entryOf(parent, 'child-1')?.session as DeltaSession | undefined;
      await waitFor(() => {
        const s = recording();
        return s !== undefined && !s.running && s.queued > 0;
      }, 'the subagent’s records waiting for the session’s thread');
      // Paused before it has a thread, the session gives up at exit at once,
      // though its connection is in none of the states that make a subagent
      // give up on their own.
      assert.equal(parent.session.pause().ok, true);
      const status = parent.session.status();
      assert.equal(status.threadId, undefined);
      assert.equal(status.connection, 'connecting');
      const started = Date.now();
      await shutdown(parent);
      const took = Date.now() - started;
      assert.ok(took < flushMs / 2, `shutdown took ${took} ms`);
      assert.match(
        parent.stderr.join('\n'),
        /of this session's subagents (was|were) not sent/,
      );
    }));
});

/**
 * A session that resumes the turn an earlier pi left cut short (`cutShort`),
 * connected with its rest waiting for nobody else to be running a turn and
 * the watch's report of the thread's state held back by the stand-in, once
 * `ready` too has returned. When it doesn't get there, the stand-in's holds
 * are let go, so that cleanup doesn't wait out the exit's limits.
 */
async function heldWithoutReport(
  fake: FakeDelta,
  sessions: DeltaSession[],
  timing: {shutdownFlushMs: number; shutdownStateWaitMs: number},
  ready: (session: DeltaSession) => Promise<void> = async () => {},
) {
  const {session, host} = privateSession(fake, sessions, {
    timing: {...FAST_TIMING, ...timing},
  });
  try {
    await waitFor(
      () => session.status().waitingForTurn,
      'the rest waiting for nobody else to be running a turn',
    );
    assert.equal(inside(session).threadSeen, false, 'state reported already');
    await ready(session);
  } catch (err) {
    fake.script({});
    throw err;
  }
  return {session, host};
}

/**
 * Runs `during` while `session.shutdown()` runs. Afterwards, also when
 * `during` throws, it lets go of the stand-in's holds and waits for the
 * shutdown to end, so that nothing outlives the test.
 */
async function whileExiting(
  fake: FakeDelta,
  session: DeltaSession,
  during: (exit: Promise<void>) => Promise<void>,
): Promise<void> {
  const exit = session.shutdown();
  try {
    await during(exit);
  } finally {
    fake.script({});
    await exit;
  }
}

/**
 * Exit is waiting for records to be acknowledged: `flushForShutdown` has a
 * waiter while it waits, and `shutdown()` marks the session stopped as soon
 * as that wait returns.
 */
function waitingAtExit(session: DeltaSession): boolean {
  const s = inside(session);
  return !s.stopped && s.ackWaiters.length > 0;
}

const WAITING_LINE =
  /not sent\. Resuming the session sends them, once nobody else is running a turn in the thread/;

describe('exit without the thread’s state reported yet', () => {
  // The short wait for the report is set at 15 s and the whole limit at
  // 30 s, so a report that ends the wait ends it far from either.
  const lateReport = {shutdownFlushMs: 30_000, shutdownStateWaitMs: 15_000};

  it('stops waiting for held records once a late report says a turn is running (S6.4, S6.6)', () =>
    withFake(async (fake, sessions) => {
      await cutShort(fake, false);
      const thread = fake.threadOf('session-1') as string;
      fake.teammateTurn(thread, 'running');
      fake.script({watchTurnHeld: true});
      const {session, host} = await heldWithoutReport(
        fake,
        sessions,
        lateReport,
      );
      await whileExiting(fake, session, async (exit) => {
        await waitFor(
          () =>
            inside(session).stateWaitEnds !== undefined &&
            waitingAtExit(session),
          'exit waiting for the held records',
        );
        fake.script({});
        const released = Date.now();
        await exit;
        const took = Date.now() - released;
        assert.ok(took < 7500, `exit took ${took} ms after the report`);
      });
      assert.equal(teammate(fake, thread)?.status, 'running', 'taken over');
      assert.ok(!written(fake).includes('pi-m91'));
      assert.ok(journalLines(fake).length > 0, 'records kept');
      assert.equal(host.stderr.length, 1);
      assert.match(host.stderr[0] ?? '', WAITING_LINE);
    }));

  it('sends held records before exiting when a late report says nobody is running a turn (S6.4, S6.6)', () =>
    withFake(async (fake, sessions) => {
      await cutShort(fake, false);
      fake.script({watchTurnHeld: true});
      const {session, host} = await heldWithoutReport(
        fake,
        sessions,
        lateReport,
      );
      await whileExiting(fake, session, async (exit) => {
        await waitFor(
          () =>
            inside(session).stateWaitEnds !== undefined &&
            waitingAtExit(session),
          'exit waiting for the held records',
        );
        fake.script({});
        await exit;
      });
      assertComplete(fake);
      assert.deepEqual(journalLines(fake), []);
      assert.deepEqual(host.stderr, []);
    }));

  it('stops waiting for held records when no report comes within the short wait (S6.4, S6.6)', () =>
    withFake(async (fake, sessions) => {
      // The short wait is 1 s; waiting for the held records instead lasts
      // the whole 20 s limit, so a bound of half of that tells them apart
      // with 9 s to spare.
      await cutShort(fake, false);
      const thread = fake.threadOf('session-1') as string;
      fake.teammateTurn(thread, 'running');
      fake.script({watchTurnHeld: true});
      const {session, host} = await heldWithoutReport(fake, sessions, {
        shutdownFlushMs: 20_000,
        shutdownStateWaitMs: 1000,
      });
      const started = Date.now();
      await session.shutdown();
      sessions.length = 0;
      const took = Date.now() - started;
      assert.ok(took >= 1000, `exit took ${took} ms: no wait for the report`);
      assert.ok(took < 10_000, `exit took ${took} ms`);
      assert.equal(teammate(fake, thread)?.status, 'running', 'taken over');
      assert.ok(!written(fake).includes('pi-m91'));
      assert.ok(journalLines(fake).length > 0, 'records kept');
      assert.equal(host.stderr.length, 1);
      assert.match(host.stderr[0] ?? '', WAITING_LINE);
    }));

  it('still waits for records that aren’t held after the short wait has passed (S6.4)', () =>
    withFake(async (fake, sessions) => {
      const a = newSession(fake, {
        checkout: REPO_CHECKOUT(fake.root),
        pid: 3_999_970,
      });
      try {
        await connected(a.session);
      } finally {
        await a.session.shutdown();
      }
      // The earlier pi left unsent a title and, after it, a whole turn it
      // journalled while offline. Only the turn waits for nobody else to be
      // running one.
      const statePath = path.join(fake.stateDir, 'session-1.json');
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      const n = state.nextSequence as number;
      const lines = [
        {
          sequence: n,
          update: {sessionUpdate: 'session_info_update', title: 'Left title'},
        },
        {
          sequence: n + 1,
          turnSequence: n + 1,
          update: {sessionUpdate: 'state_update', state: 'running'},
        },
        {
          sequence: n + 2,
          turnSequence: n + 1,
          update: {
            sessionUpdate: 'user_message',
            messageId: 'pi-m70',
            content: [{type: 'text', text: 'said offline'}],
          },
        },
        {
          sequence: n + 3,
          turnSequence: n + 1,
          update: {
            sessionUpdate: 'state_update',
            state: 'idle',
            stopReason: 'end_turn',
          },
        },
      ];
      appendFileSync(
        path.join(fake.stateDir, 'session-1.journal.jsonl'),
        lines
          .map((l) => `${JSON.stringify({schemaVersion: 1, ...l})}\n`)
          .join(''),
      );
      state.nextSequence = n + 4;
      writeFileSync(statePath, JSON.stringify(state));
      // Delta answers for the title only when the test lets it.
      fake.script({watchTurnHeld: true, receiptsHeld: true});
      const {session, host} = await heldWithoutReport(
        fake,
        sessions,
        {shutdownFlushMs: 20_000, shutdownStateWaitMs: 1000},
        async (opened) => {
          const s = inside(opened);
          assert.equal(s.store.state.guardFrom, n + 1);
          await waitFor(
            () => s.store.state.sentThrough >= n,
            'the title handed to Delta',
          );
          assert.ok(s.store.ackedThrough < n, 'the title acknowledged already');
        },
      );
      const s = inside(session);
      const started = Date.now();
      await whileExiting(fake, session, async (exit) => {
        // Half a second past the short wait, as this process's clock has it.
        await waitFor(
          () =>
            s.stateWaitEnds !== undefined &&
            Date.now() >= s.stateWaitEnds + 500,
          'the short wait over',
        );
        assert.ok(waitingAtExit(session), 'stopped waiting for the title');
        fake.script({watchTurnHeld: true});
        await exit;
      });
      const took = Date.now() - started;
      assert.ok(took < 10_000, `exit took ${took} ms`);
      const titles = (fake.producer('session-1')?.records ?? []).filter(
        (r) =>
          r.disposition === 'recorded' &&
          r.update.sessionUpdate === 'session_info_update',
      );
      assert.equal(titles.length, 1, JSON.stringify(titles));
      assert.equal(journalLines(fake).length, 3, 'the turn kept');
      assert.equal(host.stderr.length, 1);
      assert.match(host.stderr[0] ?? '', WAITING_LINE);
    }));

  it('waits for the report of a watch not yet started again after a pause (S6.4, S6.6)', () =>
    withFake(async (fake, sessions) => {
      // The watch reports the teammate's turn running; a pause then stops
      // it. Resuming connects again, held at its first command, so the new
      // watch isn't started when pi exits. The short wait is 4 s and the
      // whole limit 30 s: a wait that never starts, as when the stopped
      // watch's report still counts, can't be taken for one.
      await cutShort(fake, false);
      const thread = fake.threadOf('session-1') as string;
      fake.teammateTurn(thread, 'running');
      const {session, host} = privateSession(fake, sessions, {
        timing: {
          ...FAST_TIMING,
          shutdownFlushMs: 30_000,
          shutdownStateWaitMs: 4000,
        },
      });
      await waitFor(
        () => session.status().waitingForTurn && inside(session).threadSeen,
        'the teammate’s turn reported',
      );
      assert.equal(session.pause().ok, true);
      await waitFor(
        () => session.status().connection === 'paused',
        'paused, the watch stopped',
      );
      fake.script({delays: {'thread contract': 120_000}});
      session.resume();
      await waitFor(
        () => session.status().connection === 'connecting',
        'connecting again',
      );
      const started = Date.now();
      await whileExiting(fake, session, async (exit) => {
        await waitFor(
          () => waitingAtExit(session),
          'exit waiting for the new watch’s report',
        );
        await exit;
      });
      const took = Date.now() - started;
      assert.ok(took < 15_000, `exit took ${took} ms`);
      assert.equal(teammate(fake, thread)?.status, 'running', 'taken over');
      assert.ok(journalLines(fake).length > 0, 'records kept');
      assert.equal(host.stderr.length, 1);
      assert.match(host.stderr[0] ?? '', WAITING_LINE);
    }));
});
