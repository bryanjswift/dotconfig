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
import {describe, it} from 'node:test';
import {deriveTitle} from '../records.ts';
import type {DeltaSession} from '../session.ts';
import {
  type FakeDelta,
  REPO_CHECKOUT,
  simpleRun,
  waitFor,
  withFake,
} from './helpers.ts';
import {queueRun} from './others-turns-helpers.ts';
import {
  childDone,
  childRecords,
  childThreads,
  entryOf,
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

describe('a session that has said nothing of its own', () => {
  it('makes its thread for a recorded subagent, whose records reach Delta in a child thread of it (S11.1, S11.13)', async () => {
    await withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parent.session.whenModeReady();
      assert.equal(parent.session.status().queued, 0, 'nothing of its own');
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
        () => recordedTexts(fake, 'session-1').length === 2,
        'the session’s own records sent',
      );
      assert.equal(parent.session.status().threadId, thread, 'same thread');
      assert.equal(fake.threadOf('session-1'), thread);
      const topLevel = Object.values(fake.state().threads).filter(
        (t) => t.parent === undefined,
      );
      assert.deepEqual(
        topLevel.map((t) => t.id),
        [thread],
        'one thread for the session',
      );
      assert.equal(fake.state().threads[thread]?.title, deriveTitle(prompt));
      const titles = childRecords(fake, 'session-1').filter(
        (r) =>
          (r.update as {sessionUpdate: string}).sessionUpdate ===
          'session_info_update',
      );
      assert.equal(titles.length, 1, 'the title sent once');
      assert.deepEqual(recordedTexts(fake, 'session-1'), [prompt, 'Fixed it']);
      assert.deepEqual(recordedTexts(fake, 'child-1'), [
        'Subagent task',
        'Subagent answer',
      ]);
      assert.deepEqual(fake.state().conflicts ?? [], []);
      assert.deepEqual(childThreads(fake, thread).length, 1);
      await childDone(parent);
      await shutdown(parent);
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
      const parent = startParent(fake, sessions);
      await parent.session.whenModeReady();
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.run('Subagent task', 'Subagent answer');
      await waitFor(() => tries(fake) >= 2, 'a second try');
      assert.equal(parent.session.status().threadId, undefined);

      fake.script({});
      await childSent(fake);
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
});
