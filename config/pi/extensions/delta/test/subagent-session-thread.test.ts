// A session that has said nothing of its own makes its thread when a recorded
// subagent needs one (SPEC.md S11.1, S11.13), and only then, against the fake
// `delta`, with the fake subagent of `subagent-harness.ts`.
//
// A "nothing happened" assertion is made only once everything that could
// have asked for a thread has run: the subagent's events are handled as they
// are given, and each controller's queue of connection work is waited out
// (`queueRun`), its subagents' first, so that whatever they asked of the
// session is queued before the session's queue is waited out.

import assert from 'node:assert/strict';
import {chmodSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import type {ExtensionFactory} from '@earendil-works/pi-coding-agent';
import {type ProcessOps, realProcessOps} from '../housekeeping.ts';
import {deriveTitle} from '../records.ts';
import type {DeltaSession} from '../session.ts';
import {startSubagentRecorder} from '../subagents.ts';
import {
  CAPTURE_TIMING,
  contiguous,
  FAST_TIMING,
  type FakeDelta,
  inside,
  newSession,
  REPO_CHECKOUT,
  simpleRun,
  testConfig,
  waitFor,
  withFake,
} from './helpers.ts';
import {queueRun} from './others-turns-helpers.ts';
import {
  childDone,
  childRecords,
  childThreads,
  entryOf,
  kinds,
  PARENT_FILE,
  type Parent,
  recordedTexts,
  root,
  Subagent,
  shutdown,
  startParent,
  stateFiles,
} from './subagent-harness.ts';

/** The name Delta gives a thread made without one (`fake-delta.mjs`). */
const DELTA_NAME = 'Recorded conversation';

/** The commands the fake was asked to run, `group command`, in order. */
function commandsRun(fake: FakeDelta): string[] {
  return fake.calls().map((c) =>
    c
      .filter((a) => a !== '--json')
      .slice(0, 2)
      .join(' '),
  );
}

/** Every `thread create` the fake was asked for. */
function creates(fake: FakeDelta): string[] {
  return commandsRun(fake).filter((c) => c === 'thread create');
}

/** Tries to reach Delta: each begins by asking for the recording contract. */
function tries(fake: FakeDelta): number {
  return commandsRun(fake).filter((c) => c === 'thread contract').length;
}

/** No thread was asked for or made, for the session or a subagent. */
function assertNoThread(fake: FakeDelta): void {
  assert.deepEqual(creates(fake), [], 'no thread asked for');
  assert.deepEqual(fake.state().threads, {}, 'no thread made');
}

/** The controller recording subagent `sessionId`. */
function controllerOf(parent: Parent, sessionId: string): DeltaSession {
  const session = entryOf(parent, sessionId)?.session as
    | DeltaSession
    | undefined;
  assert.ok(session, `${sessionId} has a controller`);
  return session;
}

/**
 * Waits out the queued connection work of the subagent's controller, then
 * the session's: whatever the subagent asked of the session has run.
 */
async function settled(parent: Parent, sessionId: string): Promise<void> {
  await queueRun(controllerOf(parent, sessionId));
  await queueRun(parent.session);
}

/** The subagent's turn is finished in Delta: all it said was sent. */
async function childSent(fake: FakeDelta, sessionId = 'child-1') {
  await waitFor(
    () => fake.producer(sessionId)?.turn?.status === 'finished',
    'the subagent’s records sent',
  );
}

/**
 * A recorded subagent's records left unsent, with no thread, by a pi that
 * couldn't reach Delta while its session had said nothing of its own.
 * `pause` pauses that session before pi exits.
 */
async function leftUnsent(
  fake: FakeDelta,
  sessions: DeltaSession[],
  options: {pause?: boolean} = {},
): Promise<void> {
  fake.script({offline: true});
  const a = startParent(fake, sessions, {pid: 3_999_970});
  await a.session.whenModeReady();
  const child = new Subagent('child-1', a.root).load(a.registry);
  child.run('Task left unsent', 'Answer left unsent');
  assert.ok(stateFiles(fake, 'child-1').length > 0, 'the subagent journalled');
  if (options.pause) assert.equal(a.session.pause().ok, true);
  await shutdown(a);
  fake.killLiveChildren();
  fake.script({});
  assertNoThread(fake);
}

/**
 * Makes subagent `sessionId`'s controller fail as it is made: its state
 * names an earlier pi as its owner but lists no processes of it, which the
 * state's loading accepts and the controller then can't read.
 */
function unreadableOwner(fake: FakeDelta, sessionId: string): void {
  const file = path.join(fake.stateDir, `${sessionId}.json`);
  const state = JSON.parse(readFileSync(file, 'utf8'));
  state.owner = {pid: 3_999_970};
  writeFileSync(file, JSON.stringify(state));
}

/** A promise the test lets go of when it chooses. */
function gate(): {wait: Promise<void>; release: () => void} {
  let release = () => {};
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {wait, release};
}

/** A process an earlier pi left running, as the subagent's state lists it. */
const ORPHAN_PID = 3_999_990;

/** Lists `ORPHAN_PID` in subagent `sessionId`'s state as left behind. */
function listOrphan(fake: FakeDelta, sessionId: string): void {
  const file = path.join(fake.stateDir, `${sessionId}.json`);
  const state = JSON.parse(readFileSync(file, 'utf8'));
  state.orphans = [{pid: ORPHAN_PID, kind: 'append', target: 'thread-left'}];
  writeFileSync(file, JSON.stringify(state));
}

/**
 * Process operations in which `ORPHAN_PID` is running, and reading its
 * command line waits for `wait`, then finds nothing it could verify: the
 * controller then stops nothing, and connects.
 */
function holdingOrphan(wait: Promise<void>): ProcessOps {
  return {
    ...realProcessOps,
    isAlive: (pid) => pid === ORPHAN_PID || realProcessOps.isAlive(pid),
    commandLine: (pid) =>
      pid === ORPHAN_PID
        ? wait.then(() => undefined)
        : realProcessOps.commandLine(pid),
  };
}

/**
 * A parent as `startParent` makes one, whose subagents' controllers use
 * `processOps`.
 */
function startParentWith(
  fake: FakeDelta,
  sessions: DeltaSession[],
  options: {
    pid: number;
    processOps: ProcessOps;
    timing: Partial<typeof FAST_TIMING>;
  },
): Parent {
  const checkoutRoot = root(fake);
  const timing = {
    ...FAST_TIMING,
    captureStartTimeoutMs: CAPTURE_TIMING.captureStartTimeoutMs,
    ...options.timing,
  };
  const {session, host} = newSession(fake, {
    sessionId: 'session-1',
    checkout: REPO_CHECKOUT(checkoutRoot),
    sessionFile: PARENT_FILE,
    pid: options.pid,
    timing,
  });
  sessions.push(session);
  const registry = new Map<string, ExtensionFactory>();
  const notes: string[] = [];
  const stderr: string[] = [];
  const recorder = startSubagentRecorder({
    parent: session,
    config: testConfig(fake),
    sessionId: 'session-1',
    sessionFile: PARENT_FILE,
    cwd: checkoutRoot,
    notify: (m) => notes.push(m),
    stderr: (l) => stderr.push(l),
    childOptions: {timing, pid: options.pid, processOps: options.processOps},
    registry,
    pid: options.pid,
  });
  assert.ok(recorder, 'the recorder started');
  return {session, host, recorder, registry, notes, stderr, root: checkoutRoot};
}

describe('a session that has said nothing of its own', () => {
  it('makes its thread for a recorded subagent, whose records reach Delta in a child thread of it (S11.1, S11.13)', async () => {
    await withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parent.session.whenModeReady();
      assert.equal(parent.session.status().queued, 0, 'nothing of its own');
      // The mode is known and the session's queue has run: a session that
      // made its thread on its own would have asked for it by now.
      await queueRun(parent.session);
      assertNoThread(fake);
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.run('Subagent task', 'Subagent answer');
      await childSent(fake);

      const thread = parent.session.status().threadId;
      assert.ok(thread, 'the session has a thread');
      assert.equal(fake.threadOf('session-1'), thread);
      assert.deepEqual(
        childThreads(fake, thread).map((t) => t.id),
        [fake.threadOf('child-1')],
        'the subagent’s thread is a child of it',
      );
      assert.deepEqual(recordedTexts(fake, 'child-1'), [
        'Subagent task',
        'Subagent answer',
      ]);
      // The session sent nothing of its own, and its thread keeps the name
      // Delta gave it.
      assert.deepEqual(childRecords(fake, 'session-1'), []);
      assert.equal(fake.state().threads[thread]?.title, DELTA_NAME);
      await childDone(parent);
      await shutdown(parent);
    });
  });

  it('sends its own first record to that thread afterwards, with its title, and nothing twice (S11.1, S11.13)', async () => {
    await withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parent.session.whenModeReady();
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.run('Subagent task', 'Subagent answer');
      await childSent(fake);
      const thread = parent.session.status().threadId as string;
      assert.ok(thread);

      const prompt = 'Fix the flaky parser test';
      simpleRun(parent.session, parent.host, prompt, 'Fixed it');
      await waitFor(
        () =>
          parent.session.status().connection === 'connected' &&
          parent.session.status().queued === 0,
        'the session’s own records sent',
      );
      await childDone(parent);
      await shutdown(parent);

      // Checked on what Delta has once pi has exited: anything sent twice
      // has landed by then.
      assert.equal(fake.threadOf('session-1'), thread, 'same thread');
      const topLevel = Object.values(fake.state().threads).filter(
        (t) => t.parent === undefined,
      );
      assert.deepEqual(
        topLevel.map((t) => t.id),
        [thread],
        'one thread for the session',
      );
      assert.equal(fake.state().threads[thread]?.title, deriveTitle(prompt));
      const own = childRecords(fake, 'session-1');
      assert.ok(contiguous(own.map((r) => r.sequence)), 'in order, once each');
      assert.deepEqual(
        own.filter((r) => r.disposition !== 'recorded'),
        [],
        'nothing sent twice',
      );
      const updates = own.map(
        (r) => (r.update as {sessionUpdate: string}).sessionUpdate,
      );
      const title = updates.indexOf('session_info_update');
      assert.equal(
        updates.filter((u) => u === 'session_info_update').length,
        1,
        'the title sent once',
      );
      assert.ok(
        title >= 0 && title < updates.indexOf('user_message'),
        `the title before the prompt: ${JSON.stringify(updates)}`,
      );
      assert.deepEqual(recordedTexts(fake, 'session-1'), [prompt, 'Fixed it']);
      assert.deepEqual(recordedTexts(fake, 'child-1'), [
        'Subagent task',
        'Subagent answer',
      ]);
      assert.deepEqual(
        childRecords(fake, 'child-1').filter(
          (r) => r.disposition !== 'recorded',
        ),
        [],
      );
      assert.deepEqual(fake.state().conflicts ?? [], []);
      assert.equal(childThreads(fake, thread).length, 1);
      // Exactly the records and turns there should be: one turn each, and
      // nothing more, such as a second turn with nothing in it.
      const titled = [
        'running',
        'session_info_update',
        'user_message',
        'agent_message',
        'idle',
      ];
      assert.deepEqual(kinds(own), titled);
      assert.deepEqual(
        own.map((r) => r.turnSequence),
        [1, undefined, 1, 1, 1],
        'the title outside the turn, the rest in turn 1',
      );
      assert.deepEqual(fake.producer('session-1')?.turns, [1], 'one turn');
      assert.deepEqual(kinds(childRecords(fake, 'child-1')), titled);
      assert.deepEqual(fake.producer('child-1')?.turns, [1]);
    });
  });

  it('makes no thread in a repository that hasn’t opted in, for a new subagent or one left unsent (S11.2, S11.13)', async () => {
    await withFake(async (fake, sessions) => {
      await leftUnsent(fake, sessions);
      const parent = startParent(fake, sessions, {
        pid: 3_999_971,
        manual: true,
      });
      await parent.session.whenModeReady();
      const child = new Subagent('child-2', parent.root).load(parent.registry);
      child.run('Unrecorded task', 'Unrecorded answer');
      await settled(parent, 'child-1');

      assertNoThread(fake);
      assert.equal(parent.session.status().threadId, undefined);
      assert.deepEqual(stateFiles(fake, 'child-2'), [], 'nothing recorded');
      assert.ok(
        stateFiles(fake, 'child-1').length > 0,
        'the subagent left unsent keeps its records',
      );
      await shutdown(parent);
      assertNoThread(fake);
    });
  });

  it('makes no thread while paused, for a subagent left unsent or one started meanwhile, until /delta resume (S9.1, S11.2, S11.13)', async () => {
    await withFake(async (fake, sessions) => {
      await leftUnsent(fake, sessions, {pause: true});
      const parent = startParent(fake, sessions, {pid: 3_999_972});
      await parent.session.whenModeReady();
      assert.equal(parent.session.paused, true, 'still paused');
      const child = new Subagent('child-2', parent.root).load(parent.registry);
      child.run('Task while paused', 'Answer while paused');
      await settled(parent, 'child-1');

      assertNoThread(fake);
      assert.deepEqual(stateFiles(fake, 'child-2'), [], 'not recorded');

      assert.equal(parent.session.resume().ok, true);
      await childSent(fake);
      const thread = parent.session.status().threadId as string;
      assert.deepEqual(
        childThreads(fake, thread).map((t) => t.id),
        [fake.threadOf('child-1')],
      );
      assert.deepEqual(recordedTexts(fake, 'child-1'), [
        'Task left unsent',
        'Answer left unsent',
      ]);
      assert.equal(fake.producer('child-2'), undefined);
      await childDone(parent);
      await shutdown(parent);
    });
  });

  it('makes no thread for a subagent that isn’t recorded (S11.13)', async () => {
    await withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions, {
        config: {recordSubagents: false},
      });
      await parent.session.whenModeReady();
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.run('Unrecorded task', 'Unrecorded answer');
      await queueRun(parent.session);

      assertNoThread(fake);
      assert.deepEqual(stateFiles(fake, 'child-1'), [], 'nothing recorded');
      await shutdown(parent);
      assertNoThread(fake);
    });
  });

  it('makes no thread before it knows whether it syncs, and makes it once it knows it does, for a subagent left unsent (L15.18, S11.8, S11.13)', async () => {
    await withFake(async (fake, sessions) => {
      await leftUnsent(fake, sessions);
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const parent = startParent(fake, sessions, {
        pid: 3_999_973,
        detectCheckout: async () => {
          await held;
          return REPO_CHECKOUT(root(fake));
        },
      });
      try {
        await settled(parent, 'child-1');
        assertNoThread(fake);
      } finally {
        release();
      }
      await childSent(fake);
      const thread = parent.session.status().threadId as string;
      assert.ok(thread);
      assert.deepEqual(
        childThreads(fake, thread).map((t) => t.id),
        [fake.threadOf('child-1')],
      );
      assert.deepEqual(recordedTexts(fake, 'child-1'), [
        'Task left unsent',
        'Answer left unsent',
      ]);
      await childDone(parent);
      await shutdown(parent);
    });
  });
});

describe('connecting for a subagent', () => {
  it('tries no sooner and no more often while Delta can’t be reached than for a record of its own (S6.2, S11.13)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({offline: true});
      // One command per try, and a wait after the first failure that this
      // test never reaches.
      const parent = startParent(fake, sessions, {
        timing: {
          oneShotAttempts: 1,
          retryBaseMs: 60_000,
          retryMaxMs: 60_000,
          reconnectMaxMs: 60_000,
        },
      });
      await parent.session.whenModeReady();
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('Subagent task');
      await waitFor(
        () => parent.session.status().connection === 'offline',
        'the first try failed',
      );
      await settled(parent, 'child-1');
      assert.equal(tries(fake), 1, 'one try');

      child.answer('Subagent answer');
      child.settle();
      await settled(parent, 'child-1');
      assert.equal(tries(fake), 1, 'no try before the wait has passed');

      // The same for a record of the session's own.
      simpleRun(parent.session, parent.host, 'Own prompt', 'Own answer');
      await queueRun(parent.session);
      assert.equal(tries(fake), 1);
      assert.equal(parent.session.status().connection, 'offline');
      await shutdown(parent);
    });
  });

  it('keeps trying while Delta can’t be reached, and sends the subagent’s records once it can, without the user (S6.2, S11.13)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({offline: true});
      // One command per try: each `thread contract` is a try of its own.
      const parent = startParent(fake, sessions, {
        timing: {oneShotAttempts: 1},
      });
      await parent.session.whenModeReady();
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.run('Subagent task', 'Subagent answer');
      // The subagent asked once; a second try is one the session scheduled
      // itself, and it has failed once no connection is queued or running.
      await waitFor(
        () => tries(fake) >= 2 && !inside(parent.session).connectQueued,
        'a scheduled try failed',
      );
      assert.equal(parent.session.status().threadId, undefined);
      const before = tries(fake);

      fake.script({});
      await childSent(fake);
      assert.ok(tries(fake) > before, 'a further try sent them');
      const thread = parent.session.status().threadId as string;
      assert.deepEqual(
        childThreads(fake, thread).map((t) => t.id),
        [fake.threadOf('child-1')],
      );
      await childDone(parent);
      await shutdown(parent);
    });
  });

  it('waits at exit for the thread and the subagent’s records, as for its own (S6.4, S11.13)', async () => {
    await withFake(async (fake, sessions) => {
      // A flush time this test doesn't reach on a loaded machine: the wait
      // ends as soon as everything is sent.
      const parent = startParent(fake, sessions, {
        timing: {shutdownFlushMs: 30_000},
      });
      await parent.session.whenModeReady();
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.run('Subagent task', 'Subagent answer');
      await shutdown(parent);

      assert.equal(fake.producer('child-1')?.turn?.status, 'finished');
      assert.deepEqual(recordedTexts(fake, 'child-1'), [
        'Subagent task',
        'Subagent answer',
      ]);
      assert.deepEqual(parent.stderr, [], 'nothing reported unsent');
      assert.deepEqual(parent.host.stderr, []);
    });
  });

  it('waits at exit for a subagent whose records are journalled but which hasn’t yet asked for the thread (S6.4, S11.13)', async () => {
    await withFake(async (fake, sessions) => {
      await leftUnsent(fake, sessions);
      // The subagent's controller stops a process an earlier pi left before
      // it connects, and that waits here until the test lets it go.
      listOrphan(fake, 'child-1');
      const orphan = gate();
      // The session's own connection waits too, so that it has no thread
      // when pi begins to exit.
      fake.script({held: {'thread contract': true}});
      const parent = startParentWith(fake, sessions, {
        pid: 3_999_974,
        processOps: holdingOrphan(orphan.wait),
        timing: {shutdownFlushMs: 30_000},
      });
      try {
        await parent.session.whenModeReady();
        const stopping = shutdown(parent);
        // The session's wait at exit has begun, or it has already ended.
        await waitFor(
          () =>
            inside(parent.session).ackWaiters.length > 0 ||
            inside(parent.session).stopped,
          'the session’s exit has looked at what is owed',
        );
        fake.script({});
        await waitFor(
          () => parent.session.status().threadId !== undefined,
          'the session made its thread',
        );
        orphan.release();
        await stopping;
      } finally {
        orphan.release();
        fake.script({});
      }
      assert.equal(fake.producer('child-1')?.turn?.status, 'finished');
      assert.deepEqual(recordedTexts(fake, 'child-1'), [
        'Task left unsent',
        'Answer left unsent',
      ]);
      assert.deepEqual(parent.stderr, [], 'nothing reported unsent');
    });
  });

  it('waits at exit, for a subagent’s records, while the session is still learning whether it syncs (S6.4, L15.18, S11.13)', async () => {
    await withFake(async (fake, sessions) => {
      await leftUnsent(fake, sessions);
      const detect = gate();
      const parent = startParent(fake, sessions, {
        pid: 3_999_975,
        timing: {shutdownFlushMs: 30_000},
        detectCheckout: async () => {
          await detect.wait;
          return REPO_CHECKOUT(root(fake));
        },
      });
      try {
        const controller = controllerOf(parent, 'child-1');
        const stopping = shutdown(parent);
        // The subagent either waits in its exit, or has already given up.
        await waitFor(
          () =>
            inside(controller).stopped ||
            inside(controller).ackWaiters.length > 0,
          'the subagent’s exit has looked at its session',
        );
        detect.release();
        await stopping;
      } finally {
        detect.release();
      }
      assert.equal(fake.producer('child-1')?.turn?.status, 'finished');
      assert.deepEqual(recordedTexts(fake, 'child-1'), [
        'Task left unsent',
        'Answer left unsent',
      ]);
      assert.deepEqual(parent.stderr, [], 'nothing reported unsent');
    });
  });
});

describe('a paused session at exit', () => {
  it('lets its subagent give up at once, while it is still learning whether it syncs (S6.4, S9.1, S11.13)', async () => {
    await withFake(async (fake, sessions) => {
      await leftUnsent(fake, sessions, {pause: true});
      /** The lines of the subagent's journal; none when the file is gone. */
      const journalled = () => {
        const file = path.join(fake.stateDir, 'child-1.journal.jsonl');
        let text = '';
        try {
          text = readFileSync(file, 'utf8');
        } catch {
          // gone: no lines
        }
        return text.split('\n').filter((line) => line !== '');
      };
      const left = journalled();
      assert.ok(left.length > 0, 'the subagent left records unsent');
      const detect = gate();
      const parent = startParent(fake, sessions, {
        pid: 3_999_978,
        timing: {shutdownFlushMs: 30_000},
        detectCheckout: async () => {
          await detect.wait;
          return REPO_CHECKOUT(root(fake));
        },
      });
      try {
        assert.equal(parent.session.paused, true, 'known to be paused');
        const controller = controllerOf(parent, 'child-1');
        const stopping = shutdown(parent);
        await waitFor(
          () => inside(controller).stopped,
          'the subagent’s exit ended while the mode is unknown',
        );
        detect.release();
        await stopping;
      } finally {
        detect.release();
      }
      assertNoThread(fake);
      assert.deepEqual(
        journalled().filter((line) => left.includes(line)),
        left,
        'every record kept for later',
      );
    });
  });
});

describe('a subagent that can no longer send', () => {
  it('gets no thread made for it when its controller failed to start (S11.13)', async () => {
    await withFake(async (fake, sessions) => {
      await leftUnsent(fake, sessions);
      unreadableOwner(fake, 'child-1');
      const parent = startParent(fake, sessions, {pid: 3_999_976});
      assert.equal(entryOf(parent, 'child-1')?.session, undefined);
      await parent.session.whenModeReady();
      await queueRun(parent.session);
      assertNoThread(fake);
      await shutdown(parent);
      assertNoThread(fake);
    });
  });

  it('isn’t waited for at exit when its controller failed to start (S6.4, S11.13)', async () => {
    await withFake(async (fake, sessions) => {
      await leftUnsent(fake, sessions);
      unreadableOwner(fake, 'child-1');
      // Any connection the session began would wait here; its exit may
      // wait up to 30 seconds for one.
      fake.script({held: {'thread contract': true}});
      const earlier = tries(fake);
      const parent = startParent(fake, sessions, {
        pid: 3_999_977,
        timing: {shutdownFlushMs: 30_000},
      });
      assert.equal(entryOf(parent, 'child-1')?.session, undefined);
      await parent.session.whenModeReady();
      const stopping = shutdown(parent);
      let ended = false;
      void stopping.then(() => {
        ended = true;
      });
      try {
        await waitFor(() => ended, 'the exit ended while Delta is held');
      } finally {
        fake.script({});
        await stopping;
      }
      assert.equal(tries(fake), earlier, 'no connection begun');
      assertNoThread(fake);
    });
  });

  it('gets no thread made for it, and the session stops trying for it (S6.9, S11.13)', {
    skip: process.getuid?.() === 0 ? 'root ignores file modes' : false,
  }, async () => {
    await withFake(async (fake, sessions) => {
      fake.script({offline: true});
      const parent = startParent(fake, sessions, {
        timing: {oneShotAttempts: 1},
      });
      await parent.session.whenModeReady();
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('Subagent task');
      await waitFor(
        () => tries(fake) >= 1 && !inside(parent.session).connectQueued,
        'the first try failed',
      );
      const controller = controllerOf(parent, 'child-1');
      const journal = path.join(fake.stateDir, 'child-1.journal.jsonl');
      chmodSync(journal, 0o444);
      try {
        child.answer('Subagent answer');
        await waitFor(
          () => controller.status().connection === 'error',
          'the subagent’s journal can’t be written',
        );
        fake.script({});
        // The try the session had scheduled has come, and no connection is
        // queued or running: a try for the subagent would have run by now.
        await waitFor(
          () =>
            inside(parent.session).reconnect.timer === undefined &&
            !inside(parent.session).connectQueued,
          'the scheduled try came',
        );
        await queueRun(parent.session);
        assertNoThread(fake);
      } finally {
        chmodSync(journal, 0o644);
      }
      await shutdown(parent);
      assertNoThread(fake);
    });
  });
});
