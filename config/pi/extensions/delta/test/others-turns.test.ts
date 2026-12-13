// Content sent late waits for a turn somebody else is running in the thread
// instead of taking it over (SPEC.md section 6.6): what was recorded again,
// what an earlier pi left unsent, and what was handed to a `thread append`
// that then failed.

import assert from 'node:assert/strict';
import {appendFileSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import type {DeltaSession} from '../session.ts';
import {formatStatus} from '../slash.ts';
import {
  allSent,
  answer,
  assertComplete,
  connected,
  cutShort,
  dispositions,
  drained,
  EXPECTED,
  FAST_TIMING,
  type FakeDelta,
  inside,
  newSession,
  privateSession,
  REPO_CHECKOUT,
  records,
  runnings,
  shown,
  simpleRun,
  sleep,
  teammate,
  turn,
  waitFor,
  withFake,
  written,
} from './helpers.ts';
import {
  awaitingReceipts,
  endRun,
  pausing,
  receiptsIn,
  restThenRun,
  startRun,
  teammateReported,
  titleAwaited,
  waitsForTeammate,
} from './others-turns-helpers.ts';

/** Every record journalled so far was handed to an append, none acknowledged. */
async function handedUnacknowledged(session: DeltaSession, from: number) {
  const store = inside(session).store;
  await waitFor(
    () => store.state.sentThrough >= store.peekSequence() - 1,
    'everything handed to an append',
  );
  assert.ok(store.ackedThrough < from, 'acknowledged');
}

describe('a reply in flight when pi exited', () => {
  it('waits for a teammate’s running turn to end before recording again (S6.6)', async () => {
    await withFake(async (fake, sessions) => {
      await cutShort(fake);
      const thread = fake.threadOf('session-1') as string;
      fake.teammateTurn(thread, 'running');
      const {session, host} = privateSession(fake, sessions);
      await waitFor(
        () => session.status().connection === 'connected',
        'connected',
      );
      await sleep(600);
      const teammate = fake.state().producers[`teammate|${thread}`];
      assert.equal(teammate?.turn?.status, 'running', 'not taken over');
      assert.ok(!written(fake).includes('pi-m91'));
      assert.ok(session.status().queued > 0);
      // Once the teammate's turn has ended, the rest is recorded.
      fake.teammateTurn(thread, 'idle');
      await allSent(session);
      assertComplete(fake);
      assert.equal(
        fake.state().producers[`teammate|${thread}`]?.turn?.status,
        'finished',
      );
      assert.ok(host.notes.every((n) => !/took over/.test(n.message)));
    });
  });

  it('a never-handed rest also waits for a teammate’s turn (S6.6)', async () => {
    await withFake(async (fake, sessions) => {
      await cutShort(fake, false);
      const thread = fake.threadOf('session-1') as string;
      fake.teammateTurn(thread, 'running');
      const {session} = privateSession(fake, sessions);
      await waitFor(
        () => session.status().connection === 'connected',
        'connected',
      );
      await sleep(600);
      assert.equal(
        fake.state().producers[`teammate|${thread}`]?.turn?.status,
        'running',
        'not taken over',
      );
      fake.teammateTurn(thread, 'idle');
      await allSent(session);
      assertComplete(fake);
    });
  });

  it('says at exit that records wait for someone else’s turn (S6.4, S6.6)', async () => {
    await withFake(async (fake, sessions) => {
      await cutShort(fake);
      const thread = fake.threadOf('session-1') as string;
      fake.teammateTurn(thread, 'running');
      const {session, host} = privateSession(fake, sessions);
      await waitFor(
        () =>
          session.status().connection === 'connected' &&
          !readFileSync(
            path.join(fake.stateDir, 'session-1.journal.jsonl'),
            'utf8',
          ).includes('"fenced"') &&
          session.status().waitingForTurn &&
          inside(session).threadSeen,
        'the new turn journalled, and the teammate’s turn reported',
      );
      const started = Date.now();
      await session.shutdown();
      sessions.length = 0;
      assert.ok(Date.now() - started < 1500, 'did not wait for the guard');
      assert.match(
        host.stderr[0] ?? '',
        /not sent\. Resuming the session sends them, once nobody else is running a turn in the thread/,
      );
    });
  });

  it('a run of its own records the rest first, without waiting (S6.6)', async () => {
    await withFake(async (fake, sessions) => {
      await cutShort(fake);
      const thread = fake.threadOf('session-1') as string;
      fake.teammateTurn(thread, 'running');
      const {session, host} = privateSession(fake, sessions);
      // The run starts once the rest is seen waiting for the teammate's
      // turn (`waitingForTurn`, what `/delta status` reports).
      await waitFor(
        () => session.status().waitingForTurn,
        'the rest waiting for the teammate’s turn',
      );
      simpleRun(session, host, 'next prompt', 'next answer');
      await allSent(session);
      const keys = written(fake);
      assert.deepEqual(keys.slice(0, EXPECTED.length), EXPECTED);
      assert.equal(keys.length, EXPECTED.length + 2);
    });
  });

  it('a run of its own that ends before Delta answers for what was handed also records the rest first (S6.6)', async () => {
    await withFake(async (fake, sessions) => {
      await cutShort(fake);
      const thread = fake.threadOf('session-1') as string;
      fake.teammateTurn(thread, 'running');
      // Slow receipts keep the session waiting for Delta's answers to what
      // the earlier pi handed over, so the whole run happens before them.
      fake.script({receiptDelayMs: 100});
      const {session, host} = privateSession(fake, sessions);
      const s = inside(session);
      await waitFor(
        () =>
          session.status().connection === 'connected' &&
          s.settleFrom !== undefined,
        'connected, waiting for receipts',
      );
      assert.ok(s.store.ackedThrough < s.settleFrom - 1, 'receipts awaited');
      simpleRun(session, host, 'next prompt', 'next answer');
      await allSent(session);
      const keys = written(fake);
      assert.deepEqual(keys.slice(0, EXPECTED.length), EXPECTED);
      assert.equal(keys.length, EXPECTED.length + 2);
    });
  });

  it('records again what a teammate’s takeover refused after pi’s run had settled (S6.5, S6.6)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({receiptDelayMs: 120});
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'a prompt', 'an answer');
      await waitFor(
        () => fake.producer('session-1')?.turn?.status === 'running',
        'turn running in Delta',
      );
      const thread = fake.threadOf('session-1') as string;
      fake.teammateTurn(thread, 'running');
      await waitFor(
        () => records(fake).some((r) => r.disposition === 'fenced'),
        'a fenced record',
      );
      fake.script({});
      await sleep(400);
      assert.equal(
        fake.state().producers[`teammate|${thread}`]?.turn?.status,
        'running',
        'not taken over',
      );
      fake.teammateTurn(thread, 'idle');
      await allSent(session);
      const answers = records(fake).filter(
        (r) =>
          r.disposition === 'recorded' &&
          r.update.sessionUpdate === 'agent_message',
      );
      assert.equal(answers.length, 1, JSON.stringify(records(fake)));
      assert.equal(host.aborts, 0);
    });
  });
});

describe('a refusal leads to recording again only on a fresh view', () => {
  it('does not take over a teammate the watch has not reported yet (S6.6)', async () => {
    await withFake(async (fake, sessions) => {
      const {session} = privateSession(fake, sessions);
      await connected(session);
      const thread = session.status().threadId as string;
      const watchPid = inside(session).watch.pid as number;
      process.kill(watchPid, 'SIGSTOP');
      try {
        session.onAgentStart();
        await waitFor(
          () => turn(fake)?.status === 'running',
          'pi turn in Delta',
        );
        fake.teammateTurn(thread, 'running');
        session.onMessageEnd(answer('stale idle'));
        session.onAgentSettled({aborted: false});
        await waitFor(
          () => dispositions(fake, 'stale idle').includes('fenced'),
          'the reply fenced',
        );
        await sleep(1200);
        assert.equal(teammate(fake, thread)?.status, 'running', 'taken over');
        assert.deepEqual(dispositions(fake, 'stale idle'), ['fenced']);
      } finally {
        try {
          process.kill(watchPid, 'SIGCONT');
        } catch {
          // gone
        }
      }
      fake.teammateTurn(thread, 'idle');
      await drained(session);
      assert.deepEqual(dispositions(fake, 'stale idle'), [
        'fenced',
        'recorded',
      ]);
    });
  });
});

describe('turns an earlier pi left unsent wait for a teammate', () => {
  it('sends them only once nobody else is running a turn (S6.6)', async () => {
    await withFake(async (fake, sessions) => {
      const a = newSession(fake, {
        checkout: REPO_CHECKOUT(fake.root),
        pid: 3_999_980,
      });
      await connected(a.session);
      const thread = a.session.status().threadId as string;
      await a.session.shutdown();
      // A whole turn the earlier process journalled while it was offline.
      const journalPath = path.join(fake.stateDir, 'session-1.journal.jsonl');
      const statePath = path.join(fake.stateDir, 'session-1.json');
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      const n = state.nextSequence as number;
      const lines = [
        {
          sequence: n,
          turnSequence: n,
          update: {sessionUpdate: 'state_update', state: 'running'},
        },
        {
          sequence: n + 1,
          turnSequence: n,
          update: {
            sessionUpdate: 'user_message',
            messageId: 'pi-m70',
            content: [{type: 'text', text: 'said offline'}],
          },
        },
        {
          sequence: n + 2,
          turnSequence: n,
          update: {
            sessionUpdate: 'agent_message',
            messageId: 'pi-m71',
            content: [{type: 'text', text: 'answered offline'}],
          },
        },
        {
          sequence: n + 3,
          turnSequence: n,
          update: {
            sessionUpdate: 'state_update',
            state: 'idle',
            stopReason: 'end_turn',
          },
        },
      ];
      appendFileSync(
        journalPath,
        lines
          .map((l) => `${JSON.stringify({schemaVersion: 1, ...l})}\n`)
          .join(''),
      );
      state.nextSequence = n + 4;
      writeFileSync(statePath, JSON.stringify(state));
      fake.teammateTurn(thread, 'running');
      const {session} = privateSession(fake, sessions);
      await waitFor(
        () => session.status().connection === 'connected',
        'connected',
      );
      await sleep(600);
      assert.equal(teammate(fake, thread)?.status, 'running', 'taken over');
      fake.teammateTurn(thread, 'idle');
      await drained(session);
      assert.deepEqual(shown(fake), ['said offline', 'answered offline']);
      assert.equal(teammate(fake, thread)?.status, 'finished');
    });
  });
});

describe('what a failed append was handed waits for a teammate', () => {
  it('waits in a later pi that opens the session (S6.6)', () =>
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

  it('waits when the same pi reconnects (S6.6)', () =>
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

  it('waits when the append is started again within one connection (S6.6)', () =>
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

  it("doesn't wait for the session's own turn still running in Delta (S6.6)", () =>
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

/**
 * Makes the next line the running `thread append` reads fail, and waits for
 * the session to start another, which answers as slowly.
 */
async function failAppend(
  fake: FakeDelta,
  session: DeltaSession,
  receiptDelayMs: number,
): Promise<void> {
  const sender = inside(session).sender;
  const first = sender.pid;
  fake.script({appendFailLines: 1, receiptDelayMs});
  await waitFor(
    () => sender.pid !== undefined && sender.pid !== first,
    'the append started again',
  );
}

describe('a run while the rest waits for Delta’s receipts', () => {
  it('a run already going when the session connects records the rest first, also when it ends before the receipts (S6.6)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host} = await awaitingReceipts(
        fake,
        sessions,
        150,
        startRun,
      );
      endRun(session, host);
      await allSent(session);
      restThenRun(fake);
    });
  });

  it('a run that ended before the session connected waits for the teammate (S6.6)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, thread} = await awaitingReceipts(
        fake,
        sessions,
        150,
        (session, host) =>
          simpleRun(session, host, 'next prompt', 'next answer'),
      );
      await receiptsIn(session);
      assert.ok(session.status().waitingForTurn, 'waiting');
      waitsForTeammate(fake, thread);
      fake.teammateTurn(thread, 'idle');
      await allSent(session);
      restThenRun(fake);
    });
  });

  it('a run that ended before a failed append was started again waits for the teammate (S6.6)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host, thread} = await awaitingReceipts(
        fake,
        sessions,
        300,
      );
      simpleRun(session, host, 'next prompt', 'next answer');
      await failAppend(fake, session, 300);
      await receiptsIn(session);
      assert.ok(session.status().waitingForTurn, 'waiting');
      waitsForTeammate(fake, thread);
      fake.teammateTurn(thread, 'idle');
      await allSent(session);
      restThenRun(fake);
    });
  });

  it('a run still going when a failed append is started again records the rest first, also when it ends before the receipts (S6.6)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host} = await awaitingReceipts(fake, sessions, 300);
      startRun(session, host);
      await failAppend(fake, session, 300);
      endRun(session, host);
      assert.notEqual(inside(session).settleFrom, undefined, 'receipts in');
      // The teammate's turn never ends: the run alone lets the rest go.
      await allSent(session);
      restThenRun(fake);
    });
  });

  it('a run Delta had before the connection was lost releases nothing once it has ended (S6.6)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      await connected(session);
      const thread = session.status().threadId as string;
      const s = inside(session);
      host.idle = false;
      session.onAgentStart();
      await waitFor(
        () => s.store.drained && turn(fake)?.status === 'running',
        "pi's turn running in Delta",
      );
      // Its answer is handed to appends that fail until sending gives up.
      fake.script({appendFailLines: 1000});
      session.onMessageEnd(answer('handed answer'));
      await waitFor(
        () => session.status().connection !== 'connected',
        'sending given up',
      );
      fake.script({receiptDelayMs: 600});
      session.resume();
      await waitFor(
        () =>
          session.status().connection === 'connected' &&
          s.settleFrom !== undefined,
        'reconnected, waiting for the receipt',
      );
      assert.ok(s.store.state.openTurn.sequence < s.settleFrom, 'run handed');
      // The run ends in pi, then a teammate takes its turn over in Delta.
      host.idle = true;
      session.onAgentSettled({aborted: false});
      fake.teammateTurn(thread, 'running');
      await waitFor(
        () => s.producerTurn?.status === 'superseded',
        'the takeover seen',
      );
      assert.deepEqual(dispositions(fake, 'handed answer'), [], 'answered');
      await receiptsIn(session);
      assert.ok(session.status().waitingForTurn, 'waiting');
      assert.equal(teammate(fake, thread)?.status, 'running', 'taken over');
      assert.deepEqual(dispositions(fake, 'handed answer'), ['fenced']);
      fake.teammateTurn(thread, 'idle');
      await drained(session);
      assert.deepEqual(dispositions(fake, 'handed answer'), [
        'fenced',
        'recorded',
      ]);
    });
  });

  it('a run made while paused releases nothing, also once it has ended (S6.6, S9.1)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host, thread} = await awaitingReceipts(
        fake,
        sessions,
        150,
      );
      await pausing(session, () =>
        simpleRun(session, host, 'next prompt', 'next answer'),
      );
      waitsForTeammate(fake, thread);
      session.resume();
      await waitFor(() => session.status().waitingForTurn, 'waiting again');
      waitsForTeammate(fake, thread);
      fake.teammateTurn(thread, 'idle');
      await allSent(session);
      restThenRun(fake);
    });
  });

  it('a run going while paused releases nothing (S6.6, S9.1)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host, thread} = await awaitingReceipts(
        fake,
        sessions,
        150,
      );
      await pausing(session, () => startRun(session, host));
      waitsForTeammate(fake, thread);
      fake.teammateTurn(thread, 'idle');
      session.resume();
      endRun(session, host);
      await allSent(session);
      restThenRun(fake);
    });
  });
});

describe('a teammate’s turn reported after an idle report let the rest go', () => {
  it('makes a turn an earlier pi left unsent wait again while a receipt is still awaited (S6.6)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, thread, title} = await titleAwaited(
          fake,
          sessions,
          true,
        );
        const s = inside(session);
        await teammateReported(fake, session, thread);
        assert.ok(session.status().waitingForTurn, 'not waiting');
        fake.script({});
        await waitFor(() => s.store.ackedThrough >= title, 'the receipt');
        assert.equal(s.store.state.sentThrough, title, 'the turn handed');
        assert.equal(teammate(fake, thread)?.status, 'running', 'taken over');
        fake.teammateTurn(thread, 'idle');
        await allSent(session);
        assert.deepEqual(dispositions(fake, 'answered offline'), ['recorded']);
        assert.equal(teammate(fake, thread)?.status, 'finished');
      } finally {
        fake.script({});
      }
    }));

  it('leaves a run going in pi to take that turn over, with that turn first (S6.6)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread} = await titleAwaited(
          fake,
          sessions,
          true,
        );
        const s = inside(session);
        startRun(session, host);
        const run = s.store.state.openTurn.sequence as number;
        await teammateReported(fake, session, thread);
        assert.equal(session.status().waitingForTurn, false, 'waiting');
        fake.script({});
        await waitFor(() => s.store.ackedThrough >= run, 'the run’s start');
        assert.equal(teammate(fake, thread)?.status, 'superseded');
        endRun(session, host);
        await allSent(session);
        const at = (text: string) =>
          records(fake).findIndex(
            (r) =>
              r.disposition === 'recorded' &&
              (r.update as {content?: {text?: string}[]}).content?.[0]?.text ===
                text,
          );
        assert.ok(at('answered offline') >= 0, 'the turn recorded');
        assert.ok(at('answered offline') < at('next answer'));
      } finally {
        fake.script({});
      }
    }));

  it('leaves a run already handed to Delta alone (S6.6)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host} = privateSession(fake, sessions);
        await connected(session);
        const thread = session.status().threadId as string;
        const s = inside(session);
        // Delta stores the run but its receipts are lost on the way.
        fake.script({silentReceipts: true});
        simpleRun(session, host, 'next prompt', 'next answer');
        await waitFor(
          () =>
            s.store.state.sentThrough >= s.store.peekSequence() - 1 &&
            turn(fake)?.status === 'finished',
          'the run handed and stored',
        );
        assert.ok(s.store.ackedThrough < s.store.state.sentThrough, 'acked');
        await teammateReported(fake, session, thread);
        assert.equal(s.store.state.guardFrom, undefined, 'waiting');
      } finally {
        fake.script({});
      }
    }));
});
