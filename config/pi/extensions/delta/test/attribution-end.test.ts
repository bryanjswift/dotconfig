// Telling Delta that a tool call ended, so that no later edit is credited to
// it (SPEC.md section 10.6), against the fake `delta`.

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import type {DeltaSession} from '../session.ts';
import {formatStatus} from '../slash.ts';
import {
  alive,
  call,
  captureCalls,
  captured,
  commands,
  ended,
  type FakeDelta,
  inside,
  leftover,
  mounted,
  type RecordingHost,
  running,
  CAPTURE_TIMING as TIMING,
  waitFor,
  withFake,
} from './helpers.ts';
import {events, signalledCli} from './mount-signals.ts';

describe('nothing is left running', () => {
  it('ends a capture whose tool is still running at shutdown (S10.6, S13.3)', () =>
    withFake(async (fake, sessions) => {
      const {session} = await mounted(fake, sessions);
      await session.onToolCall(call('a'));
      await session.onToolCall(call('b'));
      await session.shutdown();
      assert.deepEqual(running(fake), []);
      assert.deepEqual(leftover(fake), []);
      assert.equal(session.onToolCall(call('c')), undefined);
    }));

  it('ends a capture still starting at shutdown (S10.6, S13.3)', () =>
    withFake(async (fake, sessions) => {
      fake.script({capture: {startDelayMs: 500}});
      const {session} = await mounted(fake, sessions);
      const waiting = session.onToolCall(call('a'));
      await session.shutdown();
      await waiting;
      assert.deepEqual(commands(fake), ['start a', 'stop a']);
      assert.ok(captured(fake, 'a')?.endedAt);
      assert.deepEqual(leftover(fake), []);
    }));

  it('shuts down, leaving no child, when both commands hang (S13.3)', () =>
    withFake(async (fake, sessions) => {
      fake.script({
        capture: {
          startReplyDelayMs: 60_000,
          stopDelayMs: 60_000,
          ignoreTerm: true,
        },
      });
      const {session} = await mounted(fake, sessions, {
        timing: {
          ...TIMING,
          captureStartTimeoutMs: 800,
          captureStopTimeoutMs: 800,
        },
      });
      const waiting = session.onToolCall(call('a'));
      await waitFor(() => fake.oneshotPids().length === 1, 'the start');
      const before = Date.now();
      await session.shutdown();
      assert.ok(Date.now() - before < 6000);
      await waiting;
      await waitFor(() => leftover(fake).length === 0, 'the children to die');
    }));

  it('ends a capture whose call never reported its end, when the run does (S10.6)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await mounted(fake, sessions);
      await session.onToolCall(call('a'));
      host.idle = true;
      session.onAgentSettled({aborted: true});
      await waitFor(() => running(fake).length === 0, 'the stop');
    }));

  it('ends captures when the turn is taken over (S10.6)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await mounted(fake, sessions);
      await session.onToolCall(call('a'));
      await waitFor(() => session.status().queued === 0, 'the turn');
      const turn = session.status().openTurn?.sequence as number;
      fake.supersede('session-1', turn);
      await waitFor(() => host.aborts === 1, 'the abort');
      await waitFor(() => running(fake).length === 0, 'the stop');
      assert.equal(session.onToolCall(call('b')), undefined);
    }));

  it('ends captures when the connection is torn down mid-call (S10.6)', () =>
    withFake(async (fake, sessions) => {
      const {session} = await mounted(fake, sessions);
      await session.onToolCall(call('a'));
      await waitFor(() => session.status().queued === 0, 'the turn');
      const next = fake.producer('session-1')?.nextSequence as number;
      fake.script({
        reject: [
          {
            sequence: next,
            error: {code: 'reload_required', message: 'x', retryable: false},
          },
        ],
      });
      session.onMessageEnd({role: 'user', content: 'refused'});
      await waitFor(() => session.status().connection === 'error', 'error');
      await waitFor(() => running(fake).length === 0, 'the stop');
      assert.equal(session.onToolCall(call('b')), undefined);
    }));
});

describe('a stop that fails', () => {
  const disconnect = {
    code: 'disconnected',
    message: 'temporary disconnect',
    retryable: true,
  };

  /** The `--ended-at` of every `stop` run for the call, in order. */
  const stopTimes = (fake: FakeDelta, id: string) =>
    captureCalls(fake)
      .filter((c) => c[3] === 'stop' && c.includes(id))
      .map((c) => c[c.indexOf('--ended-at') + 1]);

  /** No run of the owed stops is under way. */
  const retryDone = (session: DeltaSession) =>
    // biome-ignore lint/suspicious/noExplicitAny: reading the capture's state
    !(session as any).capture.retrying;

  /** A capture of `a` whose stop failed: open in Delta, owed by pi. */
  async function owed(
    fake: FakeDelta,
    sessions: DeltaSession[],
    options?: Parameters<typeof mounted>[2],
  ) {
    const result = await mounted(fake, sessions, options);
    const {session} = result;
    await session.onToolCall(call('a'));
    fake.script({capture: {stopError: disconnect}});
    session.onToolEnd(ended('a'));
    await waitFor(() => stopTimes(fake, 'a').length === 1, 'the stop');
    await waitFor(() => leftover(fake).length === 0, 'it to exit');
    // Owed once pi has its result, a moment after the process exits.
    await waitFor(
      () => session.status().attribution.state === 'stop_pending',
      'the stop owed',
    );
    assert.deepEqual(running(fake), ['a']);
    return result;
  }

  it('is run again, with the time the call ended (S10.6)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await owed(fake, sessions);
      assert.equal(session.status().attribution.state, 'stop_pending');
      assert.match(
        formatStatus(session.status()),
        /^Edit attribution: unreliable: Delta hasn't been told that a tool call ended/m,
      );
      const notes = host.notes.filter((n) => /tool call ended/.test(n.message));
      assert.equal(notes.length, 1, JSON.stringify(host.notes));
      fake.script({});
      host.idle = true;
      session.onAgentSettled({aborted: false});
      await waitFor(
        () => session.status().attribution.state === 'on',
        'the capture ended',
      );
      const times = stopTimes(fake, 'a');
      assert.equal(times.length, 2);
      assert.equal(times[1], times[0]);
      assert.equal(String(captured(fake, 'a')?.endedAt), times[0]);
      assert.deepEqual(running(fake), []);
    }));

  it('is run again when the session connects again (S10.6)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await owed(fake, sessions);
      host.idle = true;
      session.onAgentSettled({aborted: false});
      await waitFor(() => stopTimes(fake, 'a').length === 2, 'a retry');
      await waitFor(() => retryDone(session), 'the retry to fail');
      assert.equal(session.pause().ok, true);
      // Stopped, so that the resume connects afresh. The pause ran the stop
      // again as it stopped, and that failed too.
      await waitFor(() => session.status().connection === 'paused', 'paused');
      assert.ok(retryDone(session), 'a retry still running');
      assert.deepEqual(running(fake), ['a']);
      const before = stopTimes(fake, 'a').length;
      assert.ok(before > 2, 'not run again by the pause');
      fake.script({});
      assert.equal(session.resume().ok, true);
      await waitFor(() => running(fake).length === 0, 'the capture ended');
      const times = stopTimes(fake, 'a');
      assert.equal(times.length, before + 1);
      assert.ok(times.every((t) => t === times[0]));
    }));

  it('is run again on a resume that keeps the connection (S9.4, S10.6)', () =>
    withFake(async (fake, sessions) => {
      // A pause that still sends what came before it keeps the connection.
      const {session, host} = await owed(fake, sessions, {
        timing: {...TIMING, pauseDrainMs: 120_000},
      });
      try {
        fake.script({receiptsHeld: true, capture: {stopError: disconnect}});
        host.idle = true;
        session.onAgentSettled({aborted: false});
        await waitFor(() => stopTimes(fake, 'a').length === 2, 'a retry');
        await waitFor(() => retryDone(session), 'the retry to fail');
        assert.equal(session.pause().ok, true);
        const s = inside(session);
        await waitFor(() => s.pauseDraining, 'the pause sending');
        const {sender, watch} = s;
        assert.deepEqual(running(fake), ['a']);
        fake.script({receiptsHeld: true});
        assert.equal(session.resume().ok, true);
        await waitFor(() => running(fake).length === 0, 'the capture ended');
        assert.equal(s.sender, sender, 'connected again');
        assert.equal(s.watch, watch, 'connected again');
      } finally {
        fake.script({});
      }
    }));

  it('is run again when asked while a run of it that fails is under way (S10.6)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await owed(fake, sessions);
      // The next stop fails after a while; any after it succeeds.
      fake.script({
        capture: {stopError: disconnect, stopErrorTimes: 1, stopDelayMs: 400},
      });
      host.idle = true;
      session.onAgentSettled({aborted: false});
      await waitFor(() => stopTimes(fake, 'a').length === 2, 'a retry');
      // Asked again while that one is still running.
      assert.equal(session.pause().ok, true);
      await waitFor(() => running(fake).length === 0, 'the capture ended');
      const times = stopTimes(fake, 'a');
      assert.equal(times.length, 3);
      assert.ok(times.every((t) => t === times[0]));
      await waitFor(() => retryDone(session), 'the retries to settle');
      assert.notEqual(session.status().attribution.state, 'stop_pending');
    }));

  it('is run again at shutdown, within the stop timeout (S10.6)', () =>
    withFake(async (fake, sessions) => {
      const {session} = await owed(fake, sessions);
      fake.script({});
      await session.shutdown();
      sessions.length = 0;
      assert.deepEqual(running(fake), []);
      assert.equal(stopTimes(fake, 'a').length, 2);
    }));
});

describe('the mount outlasts the captures', () => {
  /**
   * Holds the next `thread capture` until the script changes, does `stop`
   * with a capture of `a` open, waits until the session has let go of its
   * mount and that capture's stop is running, then lets the stop finish and
   * waits for it and for the mount to exit. Returns where in `events` the stop finished
   * and where the mount was first signalled. The session lets go of the
   * mount and, were it not to wait for the captures, would signal it
   * without waiting on any process; so a stop released only after that
   * finishes after that signal.
   */
  async function stopOrder(
    fake: FakeDelta,
    sessions: DeltaSession[],
    stop: (session: DeltaSession, host: RecordingHost) => void,
  ): Promise<{stopDone: number; signalled: number}> {
    const {session, host} = await mounted(fake, sessions, {
      cli: signalledCli(fake, fake.root),
    });
    const mountPid = inside(session).mount.pid as number;
    await session.onToolCall(call('a'));
    assert.ok(captured(fake, 'a')?.startedAt, 'the capture started');
    await waitFor(() => session.status().queued === 0, 'the turn');
    try {
      stop(session, host);
      await waitFor(
        () =>
          inside(session).mount === undefined &&
          fake.oneshotPids().some((p) => p.command === 'thread capture'),
        'the capture ending',
      );
    } finally {
      fake.script({});
    }
    await waitFor(() => !alive(mountPid), 'the mount stopped');
    await waitFor(
      () => events(fake).some((e) => e.event === 'capture stop done'),
      'the capture stopped',
    );
    const all = events(fake);
    return {
      stopDone: all.findIndex(
        (e) => e.event === 'capture stop done' && e.toolCallId === 'a',
      ),
      signalled: all.findIndex(
        (e) => e.event === 'mount signalled' && e.pid === mountPid,
      ),
    };
  }

  it('ends a capture before a pause stops the mount (S9.1, S10.6)', () =>
    withFake(async (fake, sessions) => {
      const {stopDone, signalled} = await stopOrder(
        fake,
        sessions,
        (session, host) => {
          fake.script({held: {'thread capture': true}});
          assert.equal(session.pause().ok, true);
          host.idle = true;
          session.onAgentSettled({aborted: false});
        },
      );
      assert.ok(stopDone >= 0 && signalled >= 0, `${stopDone} ${signalled}`);
      assert.ok(stopDone < signalled, 'the mount was signalled first');
    }));

  it('ends a capture before a disconnection stops the mount (S10.6)', () =>
    withFake(async (fake, sessions) => {
      const {stopDone, signalled} = await stopOrder(
        fake,
        sessions,
        (session) => {
          // Every append fails as Delta going away does, until the session
          // gives up and goes offline. Its last append has exited then, so
          // stopping the sender waits on no process.
          fake.script({
            held: {'thread capture': true},
            appendFailLines: 1000,
          });
          session.onMessageEnd({role: 'user', content: 'not sent'});
        },
      );
      assert.ok(stopDone >= 0 && signalled >= 0, `${stopDone} ${signalled}`);
      assert.ok(stopDone < signalled, 'the mount was signalled first');
    }));
});
