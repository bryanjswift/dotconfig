// Attributing edits to tool calls (`thread capture`), against the fake
// `delta`.

import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {EditCapture, READ_ONLY_TOOLS} from '../capture.ts';
import {type CliResult, createDeltaCli} from '../cli.ts';
import {loadConfig} from '../config.ts';
import type {DeltaSession} from '../session.ts';
import {formatStatus} from '../slash.ts';
import {
  FAST_TIMING,
  type FakeDelta,
  privateSession,
  repoSettings,
  sleep,
  testConfig,
  waitFor,
  withFake,
} from './helpers.ts';

/**
 * Generous caps, so that a slow machine starting the fake doesn't count as a
 * timeout. Tests of the caps set their own.
 */
const TIMING = {
  ...FAST_TIMING,
  captureStartTimeoutMs: 15_000,
  captureStopTimeoutMs: 15_000,
  captureMaxFailures: 3,
};

/** A connected session with its checkout mounted, in a run. */
async function mounted(
  fake: FakeDelta,
  sessions: DeltaSession[],
  extra: Parameters<typeof privateSession>[2] = {},
) {
  const result = privateSession(fake, sessions, {timing: TIMING, ...extra});
  const {session, host} = result;
  host.idle = false;
  session.onAgentStart();
  await waitFor(
    () =>
      session.status().connection === 'connected' &&
      session.status().mount.state === 'mounted',
    'the mount',
  );
  return result;
}

const call = (toolCallId: string, toolName = 'bash') => ({
  toolCallId,
  toolName,
});

const ended = (toolCallId: string, isError = false) => ({
  toolCallId,
  result: {content: [{type: 'text', text: 'done'}]},
  isError,
});

const captureCalls = (fake: FakeDelta) =>
  fake.calls().filter((c) => c.includes('capture'));

/** `start c1`, `stop c1`, ... in the order the commands were run. */
const commands = (fake: FakeDelta) =>
  captureCalls(fake).map(
    (c) => `${c[3]} ${c[c.indexOf('--tool-call-id') + 1]}`,
  );

const captured = (fake: FakeDelta, toolCallId: string) =>
  fake.state().captures?.find((c) => c.toolCallId === toolCallId);

const running = (fake: FakeDelta) =>
  (fake.state().captures ?? [])
    .filter((c) => c.startedAt !== undefined && c.endedAt === undefined)
    .map((c) => c.toolCallId)
    .sort();

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** `thread capture` processes still running. */
const leftover = (fake: FakeDelta) =>
  fake
    .oneshotPids()
    .filter((p) => p.command.startsWith('thread capture') && alive(p.pid));

const attributionNotes = (host: {notes: {message: string}[]}) =>
  host.notes.filter((n) => /attribut/i.test(n.message));

const boom = {code: 'failed', message: 'boom', retryable: false};

describe('capture around a tool call', () => {
  it('has start completed before the tool_call handler returns', () =>
    withFake(async (fake, sessions) => {
      fake.script({capture: {startDelayMs: 300}});
      const {session} = await mounted(fake, sessions);

      const waiting = session.onToolCall(call('call-1'));
      assert.ok(waiting instanceof Promise);
      assert.equal(await waiting, undefined);

      const capture = captured(fake, 'call-1');
      assert.ok(capture?.startedAt, 'the capture had started');
      assert.equal(capture.endedAt, undefined);
      assert.equal(capture.ownerPid, process.pid);
      assert.deepEqual(captureCalls(fake), [
        [
          '--json',
          'thread',
          'capture',
          'start',
          '--source',
          'pi',
          '--external-id',
          'session-1',
          '--tool-call-id',
          'call-1',
          '--owner-pid',
          String(process.pid),
          session.status().threadId as string,
        ],
      ]);
    }));

  it('stops with --ended-at when the call ends, without anything waiting', () =>
    withFake(async (fake, sessions) => {
      fake.script({capture: {stopDelayMs: 500}});
      const {session} = await mounted(fake, sessions);
      session.onToolStart({...call('call-1'), args: {command: 'make'}});
      await session.onToolCall(call('call-1'));

      const before = Date.now();
      session.onToolEnd(ended('call-1'));
      const after = Date.now();
      assert.equal(captured(fake, 'call-1')?.endedAt, undefined);

      await waitFor(() => !!captured(fake, 'call-1')?.endedAt, 'the stop');
      const endedAt = captured(fake, 'call-1')?.endedAt as number;
      assert.ok(endedAt >= before && endedAt <= after, 'when the call ended');
      const stop = captureCalls(fake)[1] as string[];
      assert.equal(stop[3], 'stop');
      assert.equal(stop[stop.indexOf('--ended-at') + 1], String(endedAt));

      // The same ID the call's records carry, so Delta can join them.
      await waitFor(() => session.status().queued === 0, 'the records');
      const ids = fake
        .producer('session-1')
        ?.records.flatMap((r) =>
          r.update.sessionUpdate === 'tool_call_update'
            ? [r.update.toolCallId]
            : [],
        );
      assert.deepEqual(ids, ['call-1', 'call-1']);
    }));

  it('stops a call that failed or was aborted', () =>
    withFake(async (fake, sessions) => {
      const {session} = await mounted(fake, sessions);
      await session.onToolCall(call('call-1'));
      session.onToolEnd(ended('call-1', true));
      await waitFor(() => !!captured(fake, 'call-1')?.endedAt, 'the stop');
    }));

  it('captures every tool but the read-only built-ins and nested calls', () =>
    withFake(async (fake, sessions) => {
      const {session} = await mounted(fake, sessions);
      assert.deepEqual([...READ_ONLY_TOOLS], ['read', 'grep', 'find', 'ls']);
      for (const name of READ_ONLY_TOOLS) {
        assert.equal(session.onToolCall(call(`c-${name}`, name)), undefined);
        session.onToolEnd(ended(`c-${name}`));
      }
      assert.equal(
        session.onToolCall({...call('outer/1'), parentToolCallId: 'outer'}),
        undefined,
      );
      session.onToolEnd({...ended('outer/1'), parentToolCallId: 'outer'});
      assert.deepEqual(captureCalls(fake), []);

      const writers = ['bash', 'write', 'edit', 'mcp__server__tool'];
      for (const name of writers) {
        await session.onToolCall(call(`c-${name}`, name));
      }
      assert.deepEqual(running(fake), writers.map((n) => `c-${n}`).sort());
    }));

  it('gives each of several calls at once its own capture', () =>
    withFake(async (fake, sessions) => {
      const {session} = await mounted(fake, sessions);
      await Promise.all(
        ['a', 'b', 'c'].map((id) => session.onToolCall(call(id))),
      );
      assert.deepEqual(running(fake), ['a', 'b', 'c']);

      session.onToolEnd(ended('b'));
      await waitFor(() => running(fake).length === 2, 'b to stop');
      assert.deepEqual(running(fake), ['a', 'c']);
      session.onToolEnd(ended('c'));
      await waitFor(() => running(fake).length === 1, 'c to stop');
      assert.deepEqual(running(fake), ['a']);
      session.onToolEnd(ended('a'));
      await waitFor(() => running(fake).length === 0, 'a to stop');
    }));

  it('runs stop once, however often the call is ended', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await mounted(fake, sessions);
      await session.onToolCall(call('a'));
      session.onToolEnd(ended('a'));
      session.onToolEnd(ended('a'));
      host.idle = true;
      session.onAgentSettled({aborted: false});
      await session.shutdown();
      assert.deepEqual(commands(fake), ['start a', 'stop a']);
    }));
});

describe('capture only when it can work', () => {
  /** Nothing to wait for, and no command run. */
  function assertNotCaptured(fake: FakeDelta, session: DeltaSession) {
    assert.equal(session.onToolCall(call('call-1')), undefined);
    session.onToolEnd(ended('call-1'));
    assert.deepEqual(captureCalls(fake), []);
  }

  it('does nothing when turned off by the setting', () =>
    withFake(async (fake, sessions) => {
      const {session} = await mounted(fake, sessions, {
        config: testConfig(fake, {attributeEdits: false}),
      });
      assertNotCaptured(fake, session);
      assert.deepEqual(session.status().attribution, {state: 'off_by_setting'});
      await session.shutdown();
      assert.deepEqual(captureCalls(fake), []);
    }));

  it('does nothing while paused', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await mounted(fake, sessions);
      host.idle = true;
      session.onAgentSettled({aborted: false});
      session.pause();
      await waitFor(() => session.status().connection === 'paused', 'paused');
      host.idle = false;
      session.onAgentStart();
      assertNotCaptured(fake, session);
      assert.deepEqual(session.status().attribution, {state: 'not_mounted'});
    }));

  it('keeps capturing until a pause that waits for the turn takes effect', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await mounted(fake, sessions);
      session.pause();
      assert.equal(session.status().pausePending, true);
      await session.onToolCall(call('a'));
      assert.deepEqual(running(fake), ['a']);
      session.onToolEnd(ended('a'));
      host.idle = true;
      session.onAgentSettled({aborted: false});
      await waitFor(() => session.status().connection === 'paused', 'paused');
      assert.deepEqual(running(fake), []);
    }));

  it('does nothing in manual mode without a thread', () =>
    withFake(async (fake, sessions) => {
      repoSettings(fake, {mode: 'manual'});
      const {session} = privateSession(fake, sessions, {timing: TIMING});
      await waitFor(
        () => session.status().connection === 'manual',
        'manual mode',
      );
      session.onAgentStart();
      assertNotCaptured(fake, session);
      assert.equal(session.status().threadId, undefined);
    }));

  it('does nothing when the checkout could not be mounted', () =>
    withFake(async (fake, sessions) => {
      fake.script({
        mountError: {
          code: 'worktree_conflict',
          message: 'no',
          retryable: false,
        },
      });
      const {session} = privateSession(fake, sessions, {timing: TIMING});
      session.onAgentStart();
      await waitFor(
        () =>
          session.status().connection === 'connected' &&
          session.status().mount.state === 'failed',
        'the mount to fail',
      );
      assertNotCaptured(fake, session);
      assert.deepEqual(session.status().attribution, {state: 'not_mounted'});
    }));

  it('does nothing while the mount is still starting', () =>
    withFake(async (fake, sessions) => {
      fake.script({mountDelayMs: 30_000});
      const {session} = privateSession(fake, sessions, {timing: TIMING});
      session.onAgentStart();
      await waitFor(
        () =>
          session.status().connection === 'connected' &&
          session.status().mount.state === 'starting',
        'the mount to start',
      );
      assertNotCaptured(fake, session);
    }));
});

describe('capture that is slow or failing', () => {
  it('lets the tool run at the cap, and kills the start', () =>
    withFake(async (fake, sessions) => {
      fake.script({capture: {startDelayMs: 60_000, ignoreTerm: true}});
      const {session} = await mounted(fake, sessions, {
        timing: {...TIMING, captureStartTimeoutMs: 600},
      });
      const before = Date.now();
      await session.onToolCall(call('a'));
      const waited = Date.now() - before;
      assert.ok(waited >= 550 && waited < 3000, `waited ${waited} ms`);
      await waitFor(() => leftover(fake).length === 0, 'the start to die');

      // Delta might have the capture, so it is stopped all the same; a stop
      // with no start creates nothing.
      fake.script({});
      session.onToolEnd(ended('a'));
      await waitFor(() => !!captured(fake, 'a')?.endedAt, 'the stop');
      assert.equal(captured(fake, 'a')?.startedAt, undefined);
      assert.deepEqual(commands(fake), ['start a', 'stop a']);
    }));

  it('closes a capture that started but never answered', () =>
    withFake(async (fake, sessions) => {
      fake.script({capture: {startReplyDelayMs: 60_000}});
      const {session} = await mounted(fake, sessions, {
        timing: {...TIMING, captureStartTimeoutMs: 1500},
      });
      await session.onToolCall(call('a'));
      assert.deepEqual(running(fake), ['a']);
      session.onToolEnd(ended('a'));
      await waitFor(() => running(fake).length === 0, 'the stop');
      await waitFor(() => leftover(fake).length === 0, 'the children to exit');
    }));

  it('runs stop only after its start has exited', () =>
    withFake(async (fake, sessions) => {
      fake.script({capture: {startDelayMs: 500}});
      const {session} = await mounted(fake, sessions);
      const waiting = session.onToolCall(call('a'));
      session.onToolEnd(ended('a'));
      // The start takes half a second from when Delta logs it; the call
      // has ended already, and its stop must not have run meanwhile.
      await waitFor(() => commands(fake).length > 0, 'the start');
      await sleep(100);
      assert.deepEqual(commands(fake), ['start a']);
      await waiting;
      await waitFor(() => !!captured(fake, 'a')?.endedAt, 'the stop');
      assert.ok(captured(fake, 'a')?.startedAt);
    }));

  it('does not stop a capture Delta refused to start', () =>
    withFake(async (fake, sessions) => {
      fake.script({capture: {startError: boom}});
      const {session} = await mounted(fake, sessions);
      assert.equal(await session.onToolCall(call('a')), undefined);
      session.onToolEnd(ended('a'));
      await session.shutdown();
      assert.deepEqual(commands(fake), ['start a']);
    }));

  it('turns itself off after three refusals, with one notice', () =>
    withFake(async (fake, sessions) => {
      fake.script({capture: {startError: boom}});
      const {session, host} = await mounted(fake, sessions);
      for (const id of ['a', 'b', 'c']) {
        const waiting = session.onToolCall(call(id));
        assert.ok(waiting, `${id} was tried`);
        await waiting;
        session.onToolEnd(ended(id));
      }
      assert.equal(session.onToolCall(call('d')), undefined);
      assert.equal(session.onToolCall(call('e')), undefined);
      assert.equal(captureCalls(fake).length, 3);
      assert.equal(attributionNotes(host).length, 1);
      assert.match(
        attributionNotes(host)[0]?.message ?? '',
        /no longer attributed.*3 times in a row \(boom\)/,
      );
      assert.deepEqual(session.status().attribution, {
        state: 'turned_off',
        reason: 'boom',
      });
      assert.match(
        formatStatus(session.status()),
        /^Edit attribution: turned off after errors \(boom\)$/m,
      );
    }));

  it('gives one notice when calls at once all fail', () =>
    withFake(async (fake, sessions) => {
      fake.script({capture: {startError: boom}});
      const {session, host} = await mounted(fake, sessions);
      await Promise.all(
        ['a', 'b', 'c', 'd', 'e'].map((id) => session.onToolCall(call(id))),
      );
      assert.equal(attributionNotes(host).length, 1);
    }));

  it('counts timeouts', () =>
    withFake(async (fake, sessions) => {
      fake.script({capture: {startDelayMs: 60_000}});
      const {session, host} = await mounted(fake, sessions, {
        timing: {...TIMING, captureStartTimeoutMs: 200},
      });
      for (const id of ['a', 'b', 'c']) {
        await session.onToolCall(call(id));
        session.onToolEnd(ended(id));
      }
      await waitFor(
        () => session.status().attribution.state === 'turned_off',
        'turned off',
      );
      assert.equal(session.onToolCall(call('d')), undefined);
      assert.equal(attributionNotes(host).length, 1);
      assert.match(attributionNotes(host)[0]?.message ?? '', /start timed out/);
    }));

  it('counts a stop that fails, though its start succeeded', () =>
    withFake(async (fake, sessions) => {
      fake.script({capture: {stopError: boom}});
      const {session, host} = await mounted(fake, sessions);
      for (const [i, id] of ['a', 'b', 'c'].entries()) {
        await session.onToolCall(call(id));
        session.onToolEnd(ended(id));
        await waitFor(
          () => commands(fake).includes(`stop ${id}`),
          `stop ${id}`,
        );
        await waitFor(() => leftover(fake).length === 0, 'it to exit');
        // Owed once pi has its result, a moment after the process exits.
        await waitFor(() => {
          const a = session.status().attribution;
          return a.state === 'stop_pending' && a.calls === i + 1;
        }, `stop ${id} owed`);
      }
      assert.equal(attributionNotes(host).length, 1);
      // Said first while Delta still has the captures open (C1), and that
      // attribution is off all the same.
      assert.equal(session.status().attribution.state, 'stop_pending');
      assert.match(
        formatStatus(session.status()),
        /^Edit attribution: turned off after errors \(.+\); also, Delta hasn't been told that 3 tool calls ended, so edits made now may be credited to them; pi tells Delta again when it reconnects$/m,
      );
      fake.script({});
      host.idle = true;
      session.onAgentSettled({aborted: false});
      await waitFor(
        () => session.status().attribution.state === 'turned_off',
        'the stops run again',
      );
    }));

  it('starts counting again after a capture that worked', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await mounted(fake, sessions);
      const run = async (id: string, fails: boolean) => {
        fake.script(fails ? {capture: {startError: boom}} : {});
        await session.onToolCall(call(id));
        session.onToolEnd(ended(id));
        if (!fails) {
          await waitFor(() => !!captured(fake, id)?.endedAt, 'the stop');
          await waitFor(() => leftover(fake).length === 0, 'it to exit');
          await sleep(50);
        }
      };
      await run('a', true);
      await run('b', true);
      await run('c', false);
      await run('d', true);
      await run('e', true);
      assert.equal(session.status().attribution.state, 'on');
      assert.deepEqual(attributionNotes(host), []);
    }));

  it('turns off quietly for a delta without `thread capture`', () =>
    withFake(async (fake, sessions) => {
      fake.script({capture: {unknownCommand: true}});
      const {session, host} = await mounted(fake, sessions);
      await session.onToolCall(call('a'));
      session.onToolEnd(ended('a'));
      assert.equal(session.onToolCall(call('b')), undefined);
      assert.equal(captureCalls(fake).length, 1);
      assert.deepEqual(attributionNotes(host), []);
      assert.deepEqual(session.status().attribution, {state: 'unsupported'});
      assert.match(
        formatStatus(session.status()),
        /^Edit attribution: off \(this delta can't run `thread capture`\)$/m,
      );
    }));
});

describe('EditCapture with a stub delta', () => {
  function stub(start: () => Promise<CliResult<void>>) {
    const calls: string[] = [];
    const notes: string[] = [];
    const capture = new EditCapture({
      cli: {
        captureStart: () => {
          calls.push('start');
          return start();
        },
        captureStop: async () => {
          calls.push('stop');
          return {ok: true, value: undefined};
        },
      },
      enabled: true,
      ownerPid: process.pid,
      timing: TIMING,
      target: () => ({threadId: 't', externalId: 'e'}),
      onTurnedOff: (message) => notes.push(message),
      onStopOwed: (message) => notes.push(message),
      now: Date.now,
    });
    return {capture, calls, notes};
  }

  it('turns off quietly when delta is not installed', async () => {
    const {capture, calls, notes} = stub(async () => ({
      ok: false,
      error: {code: 'not_installed', message: 'gone', retryable: false},
    }));
    await capture.start('a', 'bash');
    assert.equal(capture.start('b', 'bash'), undefined);
    await capture.endAll();
    assert.deepEqual(calls, ['start']);
    assert.deepEqual(notes, []);
  });

  it('never rejects, even if running the command throws', async () => {
    const {capture} = stub(() => {
      throw new Error('no processes left');
    });
    assert.equal(await capture.start('a', 'bash'), undefined);
    await capture.endAll();
  });
});

describe('nothing is left running', () => {
  it('ends a capture whose tool is still running at shutdown', () =>
    withFake(async (fake, sessions) => {
      const {session} = await mounted(fake, sessions);
      await session.onToolCall(call('a'));
      await session.onToolCall(call('b'));
      await session.shutdown();
      assert.deepEqual(running(fake), []);
      assert.deepEqual(leftover(fake), []);
      assert.equal(session.onToolCall(call('c')), undefined);
    }));

  it('ends a capture still starting at shutdown', () =>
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

  it('shuts down, leaving no child, when both commands hang', () =>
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

  it('ends a capture whose call never reported its end, when the run does', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await mounted(fake, sessions);
      await session.onToolCall(call('a'));
      host.idle = true;
      session.onAgentSettled({aborted: true});
      await waitFor(() => running(fake).length === 0, 'the stop');
    }));

  it('ends captures when the turn is taken over', () =>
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

  it('ends captures when the connection is torn down mid-call', () =>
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

describe('a stop that fails (C1)', () => {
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
  async function owed(fake: FakeDelta, sessions: DeltaSession[]) {
    const result = await mounted(fake, sessions);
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

  it('is run again, with the time the call ended (R3-7)', () =>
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

  it('is run again when the session connects again', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await owed(fake, sessions);
      host.idle = true;
      session.onAgentSettled({aborted: false});
      await waitFor(() => stopTimes(fake, 'a').length === 2, 'a retry');
      await waitFor(() => retryDone(session), 'the retry to fail');
      assert.equal(session.pause().ok, true);
      await waitFor(() => stopTimes(fake, 'a').length === 3, 'one more');
      await waitFor(() => retryDone(session), 'that to fail');
      assert.deepEqual(running(fake), ['a']);
      const before = stopTimes(fake, 'a').length;
      fake.script({});
      assert.equal(session.resume().ok, true);
      await waitFor(() => running(fake).length === 0, 'the capture ended');
      const times = stopTimes(fake, 'a');
      assert.equal(times.length, before + 1);
      assert.ok(times.every((t) => t === times[0]));
    }));

  it('is run again when asked while a run of it that fails is under way', () =>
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

  it('is run again at shutdown, within the stop timeout', () =>
    withFake(async (fake, sessions) => {
      const {session} = await owed(fake, sessions);
      fake.script({});
      await session.shutdown();
      sessions.length = 0;
      assert.deepEqual(running(fake), []);
      assert.equal(stopTimes(fake, 'a').length, 2);
    }));
});

describe('a deltaBinary that is a wrapper script (C3)', () => {
  /**
   * A wrapper that runs a child instead of replacing itself with it. The
   * child writes its pid to `started`, and `finished` 1.2 s later unless it
   * is killed first.
   */
  function wrapper(fake: FakeDelta, command: string) {
    const script = path.join(fake.root, 'wrapper.sh');
    const child = path.join(fake.root, 'child.cjs');
    const started = path.join(fake.root, 'started');
    const finished = path.join(fake.root, 'finished');
    writeFileSync(
      child,
      `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(started)}, String(process.pid));
setTimeout(() => fs.writeFileSync(${JSON.stringify(finished)}, 'done'), 1200);
`,
    );
    writeFileSync(
      script,
      `#!/bin/sh
case " $* " in
  *" ${command} "*) '${process.execPath}' '${child}' ;;
esac
exit 0
`,
      {mode: 0o700},
    );
    const cli = createDeltaCli({
      binary: script,
      source: 'pi',
      acknowledge: 'server',
      participateName: 'pi',
      cwd: fake.root,
    });
    const childPid = () =>
      existsSync(started) ? Number(readFileSync(started, 'utf8')) : undefined;
    const cleanup = () => {
      cli.close();
      const pid = childPid();
      if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    };
    return {cli, started, finished, childPid, cleanup};
  }

  it('leaves no child of it running after a capture start times out (R3-9)', () =>
    withFake(async (fake) => {
      const w = wrapper(fake, 'start');
      try {
        const capture = new EditCapture({
          cli: w.cli,
          enabled: true,
          ownerPid: process.pid,
          timing: {
            captureStartTimeoutMs: 300,
            captureStopTimeoutMs: 300,
            captureMaxFailures: 3,
          },
          target: () => ({threadId: 'thread', externalId: 'session'}),
          onTurnedOff: () => {},
          onStopOwed: () => {},
          now: Date.now,
        });
        await capture.start('untouched', 'write');
        await capture.close();
        assert.ok(existsSync(w.started), 'the child ran');
        await waitFor(() => !alive(w.childPid() as number), 'the child killed');
        await sleep(1400);
        assert.ok(!existsSync(w.finished), 'the child went on running');
      } finally {
        w.cleanup();
      }
    }));

  it('leaves no child of it running when pi shuts down', () =>
    withFake(async (fake) => {
      const w = wrapper(fake, 'status');
      try {
        const pending = w.cli.threadStatus('thread', 'session');
        await waitFor(() => existsSync(w.started), 'the child started');
        w.cli.close();
        const result = await pending;
        assert.equal(result.ok, false);
        await waitFor(() => !alive(w.childPid() as number), 'the child killed');
        await sleep(1400);
        assert.ok(!existsSync(w.finished), 'the child went on running');
      } finally {
        w.cleanup();
      }
    }));
});

describe('the setting and status', () => {
  it('reads attributeEdits, on by default', () =>
    withFake(async (fake) => {
      const load = (value: unknown) => {
        const file = path.join(fake.root, 'delta.json');
        writeFileSync(file, JSON.stringify(value));
        return loadConfig({agentDir: fake.root, file});
      };
      assert.equal(load({}).config.attributeEdits, true);
      assert.equal(load({attributeEdits: false}).config.attributeEdits, false);
      const bad = load({attributeEdits: 'no'});
      assert.equal(bad.config.attributeEdits, true);
      assert.match(bad.warnings[0] ?? '', /attributeEdits/);
    }));

  it('says in one line whether edits are attributed', () =>
    withFake(async (fake, sessions) => {
      const {session} = await mounted(fake, sessions);
      const line = (attribution = session.status().attribution) =>
        formatStatus({...session.status(), attribution})
          .split('\n')
          .filter((l) => l.startsWith('Edit attribution:'));
      assert.deepEqual(line(), ['Edit attribution: on']);
      assert.deepEqual(line({state: 'off_by_setting'}), [
        'Edit attribution: off (attributeEdits is false in delta.json)',
      ]);
      assert.deepEqual(line({state: 'not_mounted'}), [
        "Edit attribution: off (the checkout isn't mounted)",
      ]);
    }));
});

describe('the tool_call handler in index.ts', () => {
  it('waits for the capture, returns no result, and ends it', () =>
    withFake(async (fake) => {
      const repo = path.join(fake.root, 'repo');
      mkdirSync(repo);
      execFileSync('git', ['init', '--quiet', repo]);
      execFileSync('git', [
        '-C',
        repo,
        'remote',
        'add',
        'origin',
        'https://example.invalid/repo.git',
      ]);
      writeFileSync(
        path.join(fake.root, 'delta.json'),
        JSON.stringify({
          defaultMode: 'private',
          deltaBinary: fake.binary,
          stateDir: fake.stateDir,
        }),
      );
      process.env.PI_CODING_AGENT_DIR = fake.root;
      process.env.PI_DELTA = '1';
      const {default: extension} = await import('../index.ts');
      type Handler = (event: unknown, ctx: unknown) => unknown;
      const handlers = new Map<string, Handler>();
      extension({
        on(name: string, handler: Handler) {
          handlers.set(name, handler);
          return () => {};
        },
        registerCommand() {},
        registerMessageRenderer() {},
        getSessionName: () => undefined,
        sendMessage() {},
      } as unknown as ExtensionAPI);
      const ctx = {
        cwd: repo,
        hasUI: true,
        isIdle: () => false,
        abort() {},
        ui: {notify() {}, setStatus() {}},
        sessionManager: {
          getSessionId: () => 'sess-capture',
          getSessionFile: () => '/tmp/sess-capture.jsonl',
        },
      };
      const emit = (type: string, event: object = {}) =>
        handlers.get(type)?.({type, ...event}, ctx);
      try {
        await emit('session_start');
        await emit('agent_start');
        await waitFor(() => {
          try {
            // Saved once the mount has reported ready.
            const state = JSON.parse(
              readFileSync(
                path.join(fake.stateDir, 'sess-capture.json'),
                'utf8',
              ),
            );
            return state.worktree !== undefined;
          } catch {
            return false;
          }
        }, 'the mount');
        const event = {toolCallId: 'a', toolName: 'bash', input: {}};
        assert.equal(await emit('tool_call', event), undefined);
        assert.deepEqual(running(fake), ['a']);
        await emit('tool_execution_end', ended('a'));
        await waitFor(() => running(fake).length === 0, 'the stop');
      } finally {
        await emit('session_shutdown');
      }
      assert.deepEqual(leftover(fake), []);
    }));
});
