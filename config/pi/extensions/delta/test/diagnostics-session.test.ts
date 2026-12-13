// Whole sessions read through their diagnostic log (SPEC.md S12.5, S12.7):
// one that syncs, from start to exit; one that doesn't; and one for each kind
// of trouble, against the fake `delta`. The log itself is tested in
// `diagnostics.test.ts`.

import assert from 'node:assert/strict';
import {chmodSync, readdirSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import type {Entry, EventSink} from '../diagnostics.ts';
import type {DeltaSession} from '../session.ts';
import {startSubagentRecorder} from '../subagents.ts';
import {
  entries,
  label,
  listing,
  logFiles,
  logText,
  missingInOrder,
  recordingBus,
} from './diagnostics-helpers.ts';
import {
  alive,
  allSent,
  CAPTURE_TIMING,
  call,
  ended,
  FAST_TIMING,
  type FakeDelta,
  inside,
  mounted,
  newSession,
  privateSession,
  REPO_CHECKOUT,
  records,
  simpleRun,
  testConfig,
  waitFor,
  withFake,
} from './helpers.ts';
import {childDone, root, Subagent} from './subagent-harness.ts';

/** Each entry's label, in order. */
const labels = (list: Entry[]) => list.map(label);

/** Asserts `wanted` appear in `list` in that order, among others. */
function inOrder(list: Entry[], wanted: string[]): void {
  const missing = missingInOrder(labels(list), wanted);
  assert.equal(
    missing,
    undefined,
    `${missing} not in order in:\n${listing(list)}`,
  );
}

describe('a session’s diagnostic log', () => {
  it('reads, in order, what a session that syncs did from start to exit, on the file and the bus (S12.5, S12.7)', () =>
    withFake(async (fake, sessions) => {
      const bus = recordingBus();
      const {session, host} = await mounted(fake, sessions, {events: bus});
      session.onMessageEnd({role: 'user', content: 'a prompt'});
      await session.onToolCall(call('c1'));
      session.onToolStart({toolCallId: 'c1', toolName: 'bash', args: {}});
      session.onToolEnd({...ended('c1'), toolName: 'bash'});
      session.onMessageEnd({
        role: 'assistant',
        stopReason: 'stop',
        content: [{type: 'text', text: 'an answer'}],
      });
      host.idle = true;
      session.onAgentSettled({aborted: false});
      await allSent(session);
      await session.shutdown();
      const log = entries(fake);
      inOrder(log, [
        'start',
        'mode:private:default',
        'state:connecting',
        'command:thread contract:ok',
        'command:auth status:ok',
        'command:org current:ok',
        'command:thread create:ok',
        'command:thread status:ok',
        'process:watch:start',
        'process:append:start',
        'state:connected',
        'command:worktree list:ok',
        'command:worktree create:ok',
        'command:worktree attach:ok',
        'process:mount:start',
        'command:thread capture start:ok',
        'exit:begin',
        'command:thread capture stop:ok',
        'exit:captures',
        'exit:flush',
        'exit:commands',
        'exit:teardown',
        'exit:stopping',
        'exit:reads',
        'exit:end',
      ]);
      // Each process is asked to stop and exits between the commands and
      // the end of teardown.
      const at = (l: string) => labels(log).indexOf(l);
      for (const kind of ['append', 'watch', 'mount']) {
        const stop = at(`process:${kind}:stop`);
        const exit = at(`process:${kind}:exit`);
        assert.ok(stop >= 0 && exit > stop, `${kind}\n${listing(log)}`);
        assert.ok(exit < at('exit:teardown'), kind);
        assert.equal(log[exit]?.asked, true, kind);
      }
      const sent = records(fake).length;
      const appendExit = log.find((e) => label(e) === 'process:append:exit');
      assert.deepEqual(appendExit?.receipts, {
        recorded: sent,
        duplicate: 0,
        fenced: 0,
        other: 0,
      });
      assert.equal(appendExit?.answeredThrough, sent);
      const end = log.at(-1);
      // The flush step says what was left once the wait ended, and nothing
      // about why it ended: the counts after it can't tell.
      const {
        time: _t,
        ms,
        ...flush
      } = log.find((e) => e.step === 'flush') ?? {};
      assert.equal(typeof ms, 'number');
      assert.deepEqual(
        {
          flush,
          queued: end?.queued,
          waitMs: log.find((e) => e.step === 'begin')?.waitMs,
        },
        {
          flush: {
            v: 1,
            n: log.findIndex((e) => e.step === 'flush') + 1,
            pid: process.pid,
            session: 'session-1',
            type: 'exit',
            step: 'flush',
            left: 0,
            owed: false,
          },
          queued: 0,
          waitMs: FAST_TIMING.shutdownFlushMs,
        },
      );
      assert.equal(typeof end?.totalMs, 'number');
      // Every entry is this process's, this session's, and numbered.
      for (const [i, e] of log.entries()) {
        assert.deepEqual(
          [e.v, e.n, e.pid, e.session, e.subagent],
          [1, i + 1, process.pid, 'session-1', undefined],
        );
      }
      assert.deepEqual(bus.got, log);
      assert.ok(bus.got.every((e) => Object.isFrozen(e)));
    }));

  it('says why a session doesn’t sync, and runs no command (S12.5)', () =>
    withFake(async (fake, sessions) => {
      const bus = recordingBus();
      const {session, host} = newSession(fake, {events: bus});
      sessions.push(session);
      simpleRun(session, host, 'one', 'two');
      await waitFor(() => session.status().mode !== undefined, 'the mode');
      await session.shutdown();
      const log = entries(fake);
      inOrder(log, [
        'start',
        'mode:manual:no_remote',
        'exit:begin',
        'exit:end',
      ]);
      assert.equal(log.find((e) => e.type === 'mode')?.mountable, false);
      assert.deepEqual(
        log.filter((e) => e.type === 'command' || e.type === 'process'),
        [],
      );
      assert.deepEqual(fake.calls(), []);
      assert.deepEqual(bus.got, log);
    }));
});

describe('trouble, as the diagnostic log tells it', () => {
  it('Delta out of reach: each failed command with its code, then connected again (S12.5)', () =>
    withFake(async (fake, sessions) => {
      fake.script({offline: true});
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'one', 'two');
      await waitFor(() => session.status().connection === 'offline', 'offline');
      fake.script({});
      await allSent(session);
      await session.shutdown();
      const log = entries(fake);
      const offline = labels(log).indexOf('state:offline');
      const failed = log
        .slice(0, offline)
        .filter((e) => e.type === 'command' && !e.ok);
      assert.ok(failed.length > 0, listing(log));
      for (const e of failed) {
        assert.deepEqual(
          [e.code, e.retryable],
          ['failed', true],
          e.command as string,
        );
      }
      inOrder(log, ['state:connecting', 'state:offline', 'state:connected']);
    }));

  it('a refusal for good: the error’s code on append’s output and on the state that follows (S12.5)', () =>
    withFake(async (fake, sessions) => {
      fake.script({
        reject: [
          {
            sequence: 1,
            error: {code: 'not_visible', message: 'no', retryable: false},
          },
        ],
      });
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'one', 'two');
      await waitFor(() => session.status().error !== undefined, 'the error');
      await session.shutdown();
      const log = entries(fake);
      const refused = log.findIndex((e) => label(e) === 'process:append:error');
      assert.deepEqual(
        [log[refused]?.code, log[refused]?.retryable],
        ['not_visible', false],
        listing(log),
      );
      const state = log.findIndex((e) => e.type === 'state' && e.error);
      assert.ok(state > refused, listing(log));
      assert.equal(log[state]?.errorCode, 'not_visible');
    }));

  it('a command that fails for good is logged with Delta’s code (S12.5)', () =>
    withFake(async (fake, sessions) => {
      fake.script({
        capture: {
          startError: {code: 'not_permitted', message: 'no', retryable: false},
        },
      });
      const {session} = await mounted(fake, sessions);
      await session.onToolCall(call('c1'));
      await session.shutdown();
      const log = entries(fake);
      const start = log.find((e) => e.command === 'thread capture start');
      assert.deepEqual(
        [start?.ok, start?.code, start?.retryable],
        [false, 'not_permitted', false],
        listing(log),
      );
    }));

  it('the watch exiting by itself: its exit, not asked for, and its restart (S12.5)', () =>
    withFake(async (fake, sessions) => {
      fake.script({watchExitAfterReady: true});
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'one', 'two');
      await waitFor(
        () => fake.state().pids.watch.length >= 3,
        'the watch started three times',
      );
      fake.script({});
      await session.shutdown();
      const log = entries(fake);
      const exits = log.filter(
        (e) => label(e) === 'process:watch:exit' && e.asked === false,
      );
      assert.ok(exits.length >= 2, listing(log));
      for (const e of exits) {
        assert.equal(e.exitCode, 0);
        assert.equal(typeof e.ms, 'number');
      }
      inOrder(log, [
        'process:watch:start',
        'state:connected',
        'process:watch:exit',
        'process:watch:start',
        'process:watch:exit',
      ]);
    }));

  it('records Delta refused, by sequence and turn (S12.5)', () =>
    withFake(async (fake, sessions) => {
      // Delta stores the turn's start and holds the rest until somebody
      // else has taken the turn over.
      fake.script({receiptsHeldAfter: 2});
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'a prompt', 'an answer');
      await waitFor(
        () => fake.producer('session-1')?.turn?.status === 'running',
        'turn running in Delta',
      );
      const thread = fake.threadOf('session-1') as string;
      fake.teammateTurn(thread, 'running');
      fake.script({});
      await waitFor(
        () => records(fake).some((r) => r.disposition === 'fenced'),
        'a fenced record',
      );
      fake.teammateTurn(thread, 'idle');
      await allSent(session);
      await session.shutdown();
      const log = entries(fake);
      const fenced = records(fake).filter((r) => r.disposition === 'fenced');
      const refused = log.filter((e) => e.type === 'refused');
      assert.deepEqual(
        refused.map((e) => [e.sequence, e.turn]),
        fenced.map((r) => [r.sequence, r.turnSequence]),
        listing(log),
      );
      const counted = log
        .filter((e) => label(e) === 'process:append:exit')
        .reduce((n, e) => n + (e.receipts as {fenced: number}).fenced, 0);
      assert.equal(counted, fenced.length);
    }));

  it(
    'notes a journal found unwritable as a turn left open by a crashed pi is closed (S12.5)',
    {
      skip: process.getuid?.() === 0 ? 'root ignores file modes' : false,
    },
    () =>
      withFake(async (fake, sessions) => {
        // A run started, then pi gone without ending it (no checkout: manual).
        const a = newSession(fake, {pid: 3_999_960});
        await waitFor(() => a.session.status().mode !== undefined, 'init');
        a.host.idle = false;
        a.session.onAgentStart();
        await a.session.shutdown();
        const file = path.join(fake.stateDir, 'session-1.journal.jsonl');
        chmodSync(file, 0o444);
        try {
          const bus = recordingBus();
          privateSession(fake, sessions, {events: bus});
          await waitFor(
            () => bus.got.some((e) => e.type === 'caught'),
            'the error noted',
          );
          const caught = bus.got.findIndex((e) => e.type === 'caught');
          assert.deepEqual(
            [
              bus.got[0]?.type,
              bus.got[0]?.recovered,
              caught > 0,
              bus.got[caught]?.where,
              bus.got[caught]?.code,
            ],
            ['start', true, true, 'journal-write', 'EACCES'],
            listing(bus.got),
          );
        } finally {
          chmodSync(file, 0o644);
        }
      }),
  );
});

describe('exit, as the diagnostic log tells it', () => {
  it('a process slow to stop: each step is in the file while exit still waits for it (S12.5)', () =>
    withFake(async (fake, sessions) => {
      // The watch ignores SIGTERM, and the wait before SIGKILL is longer
      // than the test: exit waits until the test stops the watch itself.
      fake.script({watchIgnoreTerm: true});
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, killGraceMs: 120_000},
      });
      simpleRun(session, host, 'one', 'two');
      await allSent(session);
      const watchPid = inside(session).watch.pid as number;
      const closing = session.shutdown();
      try {
        await waitFor(
          () => labels(entries(fake)).includes('process:watch:stop'),
          'the watch asked to stop, in the file',
        );
        assert.ok(alive(watchPid), 'the watch is still running');
        const early = entries(fake);
        inOrder(early, [
          'exit:begin',
          'exit:captures',
          'exit:flush',
          'exit:commands',
          'process:watch:stop',
        ]);
        assert.equal(labels(early).includes('exit:teardown'), false);
        assert.equal(labels(early).includes('process:watch:exit'), false);
      } finally {
        if (alive(watchPid)) process.kill(watchPid, 'SIGKILL');
        await closing;
      }
      fake.script({});
      const log = entries(fake);
      const stops = log
        .filter((e) => label(e) === 'process:watch:stop')
        .map((e) => e.how);
      assert.deepEqual(stops, ['SIGTERM'], listing(log));
      const exit = log.find((e) => label(e) === 'process:watch:exit');
      assert.deepEqual([exit?.signal, exit?.asked], ['SIGKILL', true]);
      inOrder(log, ['process:watch:exit', 'exit:teardown', 'exit:end']);
    }));

  it('a process that ignores SIGTERM: the SIGKILL the extension sends after the grace is noted (S12.5)', () =>
    withFake(async (fake, sessions) => {
      // The watch never exits on SIGTERM, so the extension sends SIGKILL
      // once the grace has passed, however quick the machine; the grace
      // only bounds how long the test takes. Both requests to stop are
      // noted before teardown ends. The watch's exit is noted only if pi
      // hears of it before the log closes, which a busy machine can
      // prevent: so it is checked when it is there, and not required.
      const killGraceMs = 200;
      fake.script({watchIgnoreTerm: true});
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, killGraceMs},
      });
      simpleRun(session, host, 'one', 'two');
      await allSent(session);
      await session.shutdown();
      fake.script({});
      const log = entries(fake);
      const stops = log
        .filter((e) => label(e) === 'process:watch:stop')
        .map((e) => e.how);
      assert.deepEqual(stops, ['SIGTERM', 'SIGKILL'], listing(log));
      inOrder(log, [
        'process:watch:stop',
        'process:watch:stop',
        'exit:teardown',
        'exit:end',
      ]);
      const exit = log.find((e) => label(e) === 'process:watch:exit');
      if (exit) {
        assert.deepEqual([exit.signal, exit.asked], ['SIGKILL', true]);
      }
    }));
});

/** A session that records subagents, its entries given to `bus`. */
function parentWithBus(
  fake: FakeDelta,
  sessions: DeltaSession[],
  bus: EventSink,
) {
  const checkoutRoot = root(fake);
  const timing = {
    ...FAST_TIMING,
    captureStartTimeoutMs: CAPTURE_TIMING.captureStartTimeoutMs,
  };
  const {session, host} = newSession(fake, {
    checkout: REPO_CHECKOUT(checkoutRoot),
    timing,
    events: bus,
  });
  sessions.push(session);
  const registry = new Map();
  const recorder = startSubagentRecorder({
    parent: session,
    config: testConfig(fake),
    sessionId: 'session-1',
    sessionFile: '/tmp/session.jsonl',
    cwd: checkoutRoot,
    notify: () => {},
    stderr: () => {},
    childOptions: {timing},
    registry,
  });
  assert.ok(recorder);
  return {session, host, recorder, registry, checkoutRoot};
}

describe('who writes a diagnostic log', () => {
  it('writes nothing, and gives nothing to the bus, once the session is released, a subagent’s controller included (S12.5, S3.4)', () =>
    withFake(async (fake, sessions) => {
      const bus = recordingBus();
      const {session, host, recorder, registry, checkoutRoot} = parentWithBus(
        fake,
        sessions,
        bus,
      );
      simpleRun(session, host, 'parent prompt', 'parent answer');
      await allSent(session);
      // A subagent still running when the session shuts down.
      const child = new Subagent('child-1', checkoutRoot).load(registry);
      child.start('look into it');
      await waitFor(
        () =>
          entries(fake).some(
            (e) => e.subagent === 'child-1' && e.command === 'thread create',
          ),
        'the subagent’s thread',
      );
      const {file} = logFiles(fake);
      const now = () => ({size: logText(file).length, given: bus.all});
      const store = inside(session).store;
      const release = store.releaseLock.bind(store);
      let atRelease: ReturnType<typeof now> | undefined;
      store.releaseLock = () => {
        atRelease = now();
        release();
      };
      // The session first, then its subagent's controller.
      await session.shutdown();
      await recorder.shutdown();
      await new Promise((r) => setImmediate(r));
      assert.ok(atRelease, 'the lock was released');
      assert.deepEqual(now(), atRelease);
      assert.equal(entries(fake).at(-1)?.step, 'end');
      assert.equal(entries(fake).at(-1)?.subagent, undefined);
    }));

  it('a recorded subagent’s entries are in its parent’s log and on its bus, marked as its (S12.5, S12.7)', () =>
    withFake(async (fake, sessions) => {
      const bus = recordingBus();
      const {session, host, recorder, registry, checkoutRoot} = parentWithBus(
        fake,
        sessions,
        bus,
      );
      simpleRun(session, host, 'parent prompt', 'parent answer');
      await allSent(session);
      const child = new Subagent('child-1', checkoutRoot).load(registry);
      child.run('look into it', 'it is fine');
      await childDone({session, recorder} as Parameters<typeof childDone>[0]);
      await Promise.all([session.shutdown(), recorder.shutdown()]);

      const log = entries(fake);
      const theirs = log.filter((e) => e.subagent === 'child-1');
      inOrder(theirs, [
        'start',
        'command:thread create:ok',
        'process:append:start',
        'exit:begin',
        'exit:end',
      ]);
      assert.equal(theirs[0]?.role, 'subagent');
      assert.equal(
        theirs.find((e) => e.command === 'thread create')?.child,
        true,
      );
      assert.ok(theirs.every((e) => e.session === 'session-1'));
      assert.ok(
        log.some((e) => e.subagent === undefined && e.type === 'start'),
      );
      assert.deepEqual(bus.got, log);
      assert.deepEqual(
        readdirSync(fake.stateDir).filter((n) => n.includes('diagnostics')),
        ['session-1.diagnostics.jsonl'],
      );
    }));

  it('a second pi process on the same session writes nothing and gives nothing to the bus (S3.4, S12.5)', () =>
    withFake(async (fake, sessions) => {
      const bus = recordingBus();
      const first = privateSession(fake, sessions, {pid: process.pid});
      const second = privateSession(fake, sessions, {
        pid: 4_000_000,
        events: bus,
      });
      assert.equal(second.session.status().ownedElsewhere, true);
      simpleRun(second.session, second.host, 'one', 'two');
      second.session.pause();
      await second.session.shutdown();
      simpleRun(first.session, first.host, 'three', 'four');
      await allSent(first.session);
      await first.session.shutdown();
      assert.equal(bus.all, 0);
      const log = entries(fake);
      assert.ok(log.length > 0);
      assert.ok(
        log.every((e) => e.pid === process.pid),
        listing(log),
      );
    }));
});
