// Losing Delta and getting it back: what was handed to a `thread append` that
// then failed is sent again without taking over a teammate's turn (S6.6), and
// a session that can't reach Delta keeps trying, shows that it isn't
// connected, and sends what is queued once it is (S6.2, S12.1, S12.2).
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import type {DeltaSession} from '../session.ts';
import {formatStatus} from '../slash.ts';
import {
  FAST_TIMING,
  type FakeDelta,
  privateSession,
  type RecordingHost,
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

/** The footer as last set. */
function footer(host: RecordingHost): string | undefined {
  return host.statuses.at(-1);
}

describe('a failure that can pass by itself never needs the user (R5-2)', () => {
  it('keeps reconnecting after its retries are used up, and sends what is queued', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      await connected(session);
      fake.script({offline: true});
      simpleRun(session, host, 'a question', 'offline answer');
      // Longer than every retry within the connection takes.
      await sleep(1500);
      assert.equal(session.status().connection, 'offline');
      assert.match(footer(host) ?? '', /^Δ○\d+$/);
      const status = formatStatus(session.status());
      assert.match(status, /Syncing: no \(not connected to Delta/);
      assert.match(status, /sent when it reconnects/);
      // The records wait for the connection, not for somebody's turn.
      assert.doesNotMatch(status, /waiting until nobody/);
      assert.ok(
        !host.statuses.some((s) => s?.startsWith('Δ!')),
        JSON.stringify(host.statuses),
      );
      assert.deepEqual(host.notes, []);

      fake.script({});
      await drained(session, 'sent without /delta resume');
      assert.deepEqual(dispositions(fake, 'offline answer'), ['recorded']);
      assert.equal(footer(host), 'Δ●');
      assert.deepEqual(host.notes, []);
    }));

  it('says what failed when a share can’t reach Delta (S12.4)', () =>
    withFake(async (fake, sessions) => {
      const {session} = privateSession(fake, sessions);
      await connected(session);
      fake.script({offline: true});
      const targets: Parameters<typeof session.share>[0][] = [
        {kind: 'organization'},
        {kind: 'emails', emails: ['a@example.invalid']},
      ];
      for (const target of targets) {
        const result = await session.share(target);
        assert.equal(result.ok, false);
        assert.match(
          result.message,
          target.kind === 'organization'
            ? /^Delta could not share the thread with your organization \(.+\)\. Run \/delta share again/
            : /^Delta could not send the invitation \(.+\)\. Run \/delta share again/,
        );
        assert.match(result.message, /\/delta status says who can see/);
      }
    }));

  it('reconnects an idle session with nothing queued', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      await connected(session);
      fake.script({offline: true});
      await sleep(1500);
      assert.equal(session.status().connection, 'offline');
      const watches = fake.state().pids.watch.length;
      fake.script({});
      await waitFor(
        () =>
          session.status().connection === 'connected' &&
          fake.state().pids.watch.length > watches &&
          inside(session).watch?.alive === true,
        'watching the thread again',
      );
      assert.equal(footer(host), 'Δ●');
      assert.deepEqual(host.notes, []);
    }));

  it('shows that it is not connected from the first failure', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, retryBaseMs: 2000, retryMaxMs: 2000},
      });
      await connected(session);
      assert.equal(footer(host), 'Δ●');
      fake.script({offline: true});
      // Before any retry: the first watch and append have just failed.
      await waitFor(() => footer(host) === 'Δ○', 'the footer not connected');
      assert.equal(session.status().connection, 'offline');
      assert.doesNotMatch(formatStatus(session.status()), /Syncing: yes/);
    }));

  it('retries a watch that exits at once at the capped delay', () =>
    withFake(async (fake, sessions) => {
      fake.script({watchExitAfterReady: true});
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, reconnectMaxMs: 300},
      });
      simpleRun(session, host, 'a', 'b');
      await sleep(2500);
      const before = fake.state().pids.watch.length;
      await sleep(1500);
      const during = fake.state().pids.watch.length - before;
      // About one watch per 300 ms once the delay has reached its cap.
      assert.ok(during >= 2 && during <= 7, `${during} watches in 1.5 s`);
      assert.notEqual(session.status().connection, 'error');
      assert.ok(!host.statuses.some((s) => s?.startsWith('Δ!')));
    }));

  it('starts file sync again after the mount gave up on errors that pass', () =>
    withFake(async (fake, sessions) => {
      // More failures than the mount's own retries.
      fake.script({mountFailTimes: FAST_TIMING.maxConsecutiveFailures + 4});
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'a question', 'an answer');
      await waitFor(
        () => session.status().mount.state === 'failed',
        'the mount gave up',
      );
      await waitFor(
        () => session.status().mount.state === 'mounted',
        'the mount started again',
      );
      assert.equal(footer(host), 'Δ●');
      const notes = host.notes.filter((n) => /file sync/.test(n.message));
      assert.equal(notes.length, 1, JSON.stringify(host.notes));
      assert.match(notes[0]?.message ?? '', /pi keeps trying/);
    }));

  it('tries again at once on /delta resume', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, reconnectMaxMs: 60_000, retryMaxMs: 60_000},
      });
      await connected(session);
      fake.script({offline: true});
      simpleRun(session, host, 'a question', 'offline answer');
      await sleep(2500);
      fake.script({});
      const asked = Date.now();
      session.resume();
      await drained(session);
      assert.ok(Date.now() - asked < 2000, `${Date.now() - asked} ms`);
    }));
});
