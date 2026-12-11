// Attributing edits to tool calls (`thread capture`), against the fake
// `delta` (SPEC.md section 10). Ending captures is in
// `attribution-end.test.ts`.

import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {EditCapture, READ_ONLY_TOOLS} from '../capture.ts';
import type {CliResult} from '../cli.ts';
import {loadConfig} from '../config.ts';
import type {DeltaSession} from '../session.ts';
import {formatStatus} from '../slash.ts';
import {
  call,
  captureCalls,
  captured,
  commands,
  ended,
  type FakeDelta,
  leftover,
  mounted,
  privateSession,
  repoSettings,
  running,
  sleep,
  CAPTURE_TIMING as TIMING,
  testConfig,
  waitFor,
  withFake,
} from './helpers.ts';

const attributionNotes = (host: {notes: {message: string}[]}) =>
  host.notes.filter((n) => /attribut/i.test(n.message));

const boom = {code: 'failed', message: 'boom', retryable: false};

describe('capture around a tool call', () => {
  it('has start completed before the tool_call handler returns (S10.3)', () =>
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

  it('stops with --ended-at when the call ends, without anything waiting (S10.6, S13.1)', () =>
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

  it('stops a call that failed or was aborted (S10.6)', () =>
    withFake(async (fake, sessions) => {
      const {session} = await mounted(fake, sessions);
      await session.onToolCall(call('call-1'));
      session.onToolEnd(ended('call-1', true));
      await waitFor(() => !!captured(fake, 'call-1')?.endedAt, 'the stop');
    }));

  it('captures every tool but the read-only built-ins and nested calls (S10.2)', () =>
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

  it('gives each of several calls at once its own capture (S10.1)', () =>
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

  it('runs stop once, however often the call is ended (S10.6)', () =>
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

  it('does nothing when turned off by the setting (S10.4)', () =>
    withFake(async (fake, sessions) => {
      const {session} = await mounted(fake, sessions, {
        config: testConfig(fake, {attributeEdits: false}),
      });
      assertNotCaptured(fake, session);
      assert.deepEqual(session.status().attribution, {state: 'off_by_setting'});
      await session.shutdown();
      assert.deepEqual(captureCalls(fake), []);
    }));

  it('does nothing while paused (S10.4)', () =>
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

  it('keeps capturing until a pause that waits for the turn takes effect (S9.3)', () =>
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

  it('does nothing in manual mode without a thread (S10.4)', () =>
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

  it('does nothing when the checkout could not be mounted (S10.4)', () =>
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

  it('does nothing while the mount is still starting (S10.4)', () =>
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
  it('lets the tool run at the cap, and kills the start (S10.3)', () =>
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

  it('closes a capture that started but never answered (S10.6)', () =>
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

  it('runs stop only after its start has exited (S10.6)', () =>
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

  it('does not stop a capture Delta refused to start (S10.3)', () =>
    withFake(async (fake, sessions) => {
      fake.script({capture: {startError: boom}});
      const {session} = await mounted(fake, sessions);
      assert.equal(await session.onToolCall(call('a')), undefined);
      session.onToolEnd(ended('a'));
      await session.shutdown();
      assert.deepEqual(commands(fake), ['start a']);
    }));

  it('turns itself off after three refusals, with one notice (S10.5)', () =>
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

  it('gives one notice when calls at once all fail (S10.5, S12.3)', () =>
    withFake(async (fake, sessions) => {
      fake.script({capture: {startError: boom}});
      const {session, host} = await mounted(fake, sessions);
      await Promise.all(
        ['a', 'b', 'c', 'd', 'e'].map((id) => session.onToolCall(call(id))),
      );
      assert.equal(attributionNotes(host).length, 1);
    }));

  it('counts timeouts (S10.5)', () =>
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

  it('counts a stop that fails, though its start succeeded (S10.5, S10.6)', () =>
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
      // Said first while Delta still has the captures open, and that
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

  it('starts counting again after a capture that worked (S10.5)', () =>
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

  it('turns off quietly for a delta without `thread capture` (S10.5)', () =>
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

  it('turns off quietly when delta is not installed (S3.5)', async () => {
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

  it('never rejects, even if running the command throws (S13.5)', async () => {
    const {capture} = stub(() => {
      throw new Error('no processes left');
    });
    assert.equal(await capture.start('a', 'bash'), undefined);
    await capture.endAll();
  });
});

describe('the setting and status', () => {
  it('reads attributeEdits, on by default (S3.6)', () =>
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

  it('says in one line whether edits are attributed (S10.5)', () =>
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
  it('waits for the capture, returns no result, and ends it (S10.3)', () =>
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
        getCommands: () => [],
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
