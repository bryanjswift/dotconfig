// Losing Delta and getting it back: what was handed to a `thread append` that
// then failed is sent again without taking over a teammate's turn (S6.6).
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import type {DeltaSession} from '../session.ts';
import {formatStatus} from '../slash.ts';
import {
  FAST_TIMING,
  type FakeDelta,
  privateSession,
  simpleRun,
  sleep,
  waitFor,
  withFake,
} from './helpers.ts';

// biome-ignore lint/suspicious/noExplicitAny: reaching into the controller
type Internals = any;

const inside = (session: DeltaSession): Internals => session;

function records(fake: FakeDelta) {
  return fake.producer('session-1')?.records ?? [];
}

function dispositions(fake: FakeDelta, text: string): string[] {
  return records(fake)
    .filter(
      (r) =>
        (r.update as {content?: {text?: string}[]}).content?.[0]?.text === text,
    )
    .map((r) => r.disposition);
}

function runnings(fake: FakeDelta): number {
  return records(fake).filter(
    (r) =>
      r.update.sessionUpdate === 'state_update' && r.update.state === 'running',
  ).length;
}

function teammate(fake: FakeDelta, thread: string) {
  return fake.state().producers[`teammate|${thread}`]?.turn;
}

async function connected(session: DeltaSession): Promise<void> {
  assert.equal(await session.connect(), true);
  await waitFor(() => inside(session).threadIdle, 'the thread seen idle');
}

async function drained(session: DeltaSession, what = 'drained') {
  await waitFor(
    () =>
      session.status().connection === 'connected' &&
      inside(session).store.drained,
    what,
  );
}

/** Every record journalled so far was handed to an append, none acknowledged. */
async function handedUnacknowledged(session: DeltaSession, from: number) {
  const store = inside(session).store;
  await waitFor(
    () => store.state.sentThrough >= store.peekSequence() - 1,
    'everything handed to an append',
  );
  assert.ok(store.ackedThrough < from, 'acknowledged');
}

describe('what a failed append was handed waits for a teammate (R5-1)', () => {
  it('waits in a later pi that opens the session', () =>
    withFake(async (fake, sessions) => {
      const {session: a, host: hostA} = privateSession(fake, sessions);
      await connected(a);
      const thread = a.status().threadId as string;
      const from = inside(a).store.peekSequence();
      fake.script({appendFailLines: 1000});
      simpleRun(a, hostA, 'a question', 'handed answer');
      await handedUnacknowledged(a, from);
      await a.shutdown();
      sessions.length = 0;
      assert.deepEqual(dispositions(fake, 'handed answer'), []);

      fake.script({});
      fake.teammateTurn(thread, 'running');
      const {session: b} = privateSession(fake, sessions);
      await waitFor(
        () => b.status().connection === 'connected',
        'the later pi connected',
      );
      await sleep(1000);
      assert.equal(teammate(fake, thread)?.status, 'running', 'taken over');
      assert.deepEqual(dispositions(fake, 'handed answer'), []);
      assert.match(
        formatStatus(b.status()),
        /nobody else is running a turn in the thread/,
      );

      fake.teammateTurn(thread, 'idle');
      await drained(b);
      assert.deepEqual(dispositions(fake, 'handed answer'), ['recorded']);
    }));

  it('waits when the same pi reconnects', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      await connected(session);
      const thread = session.status().threadId as string;
      const from = inside(session).store.peekSequence();
      fake.script({appendFailLines: 1000});
      simpleRun(session, host, 'a question', 'handed answer');
      await handedUnacknowledged(session, from);
      await waitFor(
        () => session.status().connection !== 'connected',
        'sending given up',
      );

      fake.script({});
      fake.teammateTurn(thread, 'running');
      session.resume();
      await waitFor(
        () => session.status().connection === 'connected',
        'reconnected',
      );
      await sleep(1000);
      assert.equal(teammate(fake, thread)?.status, 'running', 'taken over');
      assert.deepEqual(dispositions(fake, 'handed answer'), []);

      fake.teammateTurn(thread, 'idle');
      await drained(session);
      assert.deepEqual(dispositions(fake, 'handed answer'), ['recorded']);
    }));

  it('waits when the append is started again within one connection', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, retryBaseMs: 300},
      });
      await connected(session);
      const thread = session.status().threadId as string;
      fake.teammateTurn(thread, 'running');
      await waitFor(
        () => inside(session).threadSeen && !inside(session).threadIdle,
        'the teammate seen running',
      );
      // The run's start is lost with its append; the rest of the run was
      // written to that append too, and the run ends before it is started
      // again.
      fake.script({appendFailLines: 1});
      simpleRun(session, host, 'a question', 'handed answer');
      await sleep(1200);
      assert.equal(teammate(fake, thread)?.status, 'running', 'taken over');
      assert.deepEqual(dispositions(fake, 'handed answer'), []);

      fake.teammateTurn(thread, 'idle');
      await drained(session);
      assert.deepEqual(dispositions(fake, 'handed answer'), ['recorded']);
      assert.equal(runnings(fake), 1);
    }));

  it("doesn't wait for the session's own turn still running in Delta", () =>
    withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      await connected(session);
      host.idle = false;
      session.onAgentStart();
      await waitFor(
        () =>
          inside(session).store.drained &&
          fake.producer('session-1')?.turn?.status === 'running',
        "pi's turn running in Delta",
      );
      const from = inside(session).store.peekSequence();
      fake.script({appendFailLines: 1000});
      session.onMessageEnd({role: 'user', content: 'first question'});
      session.onMessageEnd({
        role: 'assistant',
        stopReason: 'stop',
        content: [{type: 'text', text: 'first answer'}],
      });
      host.idle = true;
      session.onAgentSettled({aborted: false});
      simpleRun(session, host, 'second question', 'second answer');
      await handedUnacknowledged(session, from);

      fake.script({});
      session.resume();
      await drained(session);
      assert.deepEqual(dispositions(fake, 'first answer'), ['recorded']);
      assert.deepEqual(dispositions(fake, 'second answer'), ['recorded']);
      assert.equal(runnings(fake), 2);
      assert.equal(fake.producer('session-1')?.turn?.status, 'finished');
    }));
});
