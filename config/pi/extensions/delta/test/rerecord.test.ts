// A reply in flight when pi exits must not go missing from the thread: what
// Delta refuses as `fenced` without anyone having taken the turn over while
// this pi process ran it is recorded again in a new turn, once, in order,
// without interrupting anybody else's turn, and across a crash at any step.
import assert from 'node:assert/strict';
import {appendFileSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import type {DeltaRecord} from '../records.ts';
import type {DeltaSession} from '../session.ts';
import {
  contiguous,
  type FakeDelta,
  newSession,
  privateSession,
  REPO_CHECKOUT,
  simpleRun,
  sleep,
  waitFor,
  withFake,
} from './helpers.ts';

type Recorded = DeltaRecord & {disposition: string};

/** What a record shows in the thread: a message ID or a tool call's state. */
function key(r: DeltaRecord): string | undefined {
  const u = r.update as {
    sessionUpdate: string;
    messageId?: string;
    toolCallId?: string;
    status?: string;
  };
  if (u.messageId) return u.messageId;
  if (u.sessionUpdate === 'tool_call_update') {
    return `${u.toolCallId}:${u.status}`;
  }
  return undefined;
}

/** Message and tool-call records Delta wrote, in the order it wrote them. */
function written(fake: FakeDelta): string[] {
  return (fake.producer('session-1')?.records ?? [])
    .filter((r) => r.disposition === 'recorded')
    .map(key)
    .filter((k): k is string => k !== undefined);
}

function records(fake: FakeDelta): Recorded[] {
  return fake.producer('session-1')?.records ?? [];
}

const REPLY: Omit<DeltaRecord, 'sequence'>[] = [
  {
    schemaVersion: 1,
    turnSequence: 1,
    update: {
      sessionUpdate: 'user_message',
      messageId: 'pi-m90',
      content: [{type: 'text', text: 'a question'}],
    },
  },
  {
    schemaVersion: 1,
    turnSequence: 1,
    update: {
      sessionUpdate: 'agent_message',
      messageId: 'pi-m91',
      content: [{type: 'text', text: 'the reply'}],
    },
  },
  {
    schemaVersion: 1,
    turnSequence: 1,
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      name: 'read',
      title: 'Read a.txt',
      kind: 'read',
      status: 'pending',
      rawInput: {path: 'a.txt'},
    },
  },
  {
    schemaVersion: 1,
    turnSequence: 1,
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'completed',
      content: [{type: 'content', content: {type: 'text', text: 'ok'}}],
    },
  },
  {
    schemaVersion: 1,
    turnSequence: 1,
    update: {
      sessionUpdate: 'state_update',
      state: 'idle',
      stopReason: 'end_turn',
    },
  },
];

/** The thread should end up holding this, in this order, once each. */
const EXPECTED = ['pi-m90', 'pi-m91', 'call-1:pending', 'call-1:completed'];

/**
 * A session whose turn's `running` reached Delta, and whose user message,
 * reply, tool call and `idle` were then written to `thread append` (handed)
 * but never acknowledged before pi exited (the e2e3 3b reproduction). With
 * pi and its watch gone, Delta ends the turn. `handed: false` leaves them
 * never handed instead.
 */
async function cutShort(fake: FakeDelta, handed = true): Promise<void> {
  const a = newSession(fake, {
    checkout: REPO_CHECKOUT(fake.root),
    pid: 3_999_950,
  });
  a.host.idle = false;
  a.session.onAgentStart();
  await waitFor(
    () =>
      a.session.status().queued === 0 &&
      fake.producer('session-1')?.turn?.status === 'running',
    'turn started in Delta',
  );
  await a.session.shutdown();
  const journal = path.join(fake.stateDir, 'session-1.journal.jsonl');
  const statePath = path.join(fake.stateDir, 'session-1.json');
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  const next = state.nextSequence as number;
  appendFileSync(
    journal,
    REPLY.map((r, i) => `${JSON.stringify({...r, sequence: next + i})}\n`).join(
      '',
    ),
  );
  if (handed) {
    state.sentThrough = next + REPLY.length - 1;
    writeFileSync(statePath, JSON.stringify(state));
  }
  fake.supersede('session-1', 1);
}

/** Waits until the session is connected with nothing left to send. */
async function drained(session: DeltaSession, what = 'drained') {
  await waitFor(
    () =>
      session.status().connection === 'connected' &&
      session.status().queued === 0,
    what,
  );
}

/** The thread holds `EXPECTED` once, in order, in a turn that finished. */
function assertComplete(fake: FakeDelta): void {
  assert.deepEqual(written(fake), EXPECTED, JSON.stringify(records(fake)));
  const all = records(fake);
  assert.ok(contiguous(all.map((r) => r.sequence)));
  const reply = all.find(
    (r) => r.disposition === 'recorded' && key(r) === 'pi-m91',
  );
  assert.ok(reply?.turnSequence && reply.turnSequence !== 1);
  const start = all.find((r) => r.sequence === reply.turnSequence);
  assert.equal(
    (start?.update as {state?: string} | undefined)?.state,
    'running',
  );
  assert.equal(fake.producer('session-1')?.turn?.status, 'finished');
}

/**
 * Simulates pi being killed: from the moment `when` says so, nothing more
 * is written to disk or sent, and every `delta` child dies at once.
 */
function crashWhen(
  fake: FakeDelta,
  session: DeltaSession,
  method: string,
  nth: number,
  timing: 'before' | 'after',
): {crashed: () => boolean} {
  // biome-ignore lint/suspicious/noExplicitAny: reaching into the controller to simulate a crash
  const s = session as any;
  const store = s.store;
  const original = store[method].bind(store);
  let calls = 0;
  let crashed = false;
  const die = () => {
    crashed = true;
    store.freeze();
    s.journalBroken = true;
    s.markStopped();
    void s.sender?.stop(0);
    void s.watch?.stop(0);
    void s.mount?.stop();
    fake.killLiveChildren();
  };
  store[method] = (...args: unknown[]) => {
    if (crashed) return original(...args);
    calls++;
    if (calls === nth && timing === 'before') {
      die();
      return original(...args);
    }
    const result = original(...args);
    if (calls === nth && timing === 'after') die();
    return result;
  };
  return {crashed: () => crashed};
}

describe('a reply in flight when pi exited (part 1)', () => {
  it('is recorded in a new turn, in order, once', async () => {
    await withFake(async (fake, sessions) => {
      await cutShort(fake);
      const {session, host} = privateSession(fake, sessions);
      await drained(session);
      assertComplete(fake);
      assert.ok(
        host.notes.some((n) => /recorded as a new turn/.test(n.message)),
        JSON.stringify(host.notes),
      );
      // Nothing waits to be recorded again.
      const journal = readFileSync(
        path.join(fake.stateDir, 'session-1.journal.jsonl'),
        'utf8',
      );
      assert.ok(!journal.includes('"fenced"'), journal);
    });
  });

  for (const [method, nth, timing, step] of [
    ['markFenced', 1, 'after', 'after the first record is marked at connect'],
    ['markFenced', 4, 'after', 'after the last record is marked at connect'],
    ['rewriteTail', 1, 'before', 'before the new turn is journalled'],
    ['rewriteTail', 1, 'after', 'after the new turn is journalled'],
    ['markSent', 2, 'after', 'after the new turn was handed to delta'],
    ['ack', 8, 'after', 'after part of the new turn was acknowledged'],
  ] as const) {
    it(`survives a crash ${step}`, async () => {
      await withFake(async (fake, sessions) => {
        await cutShort(fake);
        // Receipts one at a time, so a crash can fall between them.
        fake.script({receiptDelayMs: 30});
        const b = newSession(fake, {
          checkout: REPO_CHECKOUT(fake.root),
          pid: 3_999_951,
        });
        const crash = crashWhen(fake, b.session, method, nth, timing);
        await waitFor(crash.crashed, `the crash ${step}`);
        await sleep(100);
        fake.script({});
        const {session} = privateSession(fake, sessions);
        await drained(session, 'drained after the crash');
        assertComplete(fake);
      });
    });
  }

  it('shows a tool call without its result when Delta ended the turn between them', async () => {
    // Delta refuses an update to a tool call that an ended turn stored, in
    // any later turn (L15.1): the result can't be recorded, and trying stops.
    await withFake(async (fake, sessions) => {
      await cutShort(fake);
      fake.script({receiptDelayMs: 30});
      const b = newSession(fake, {
        checkout: REPO_CHECKOUT(fake.root),
        pid: 3_999_952,
      });
      // biome-ignore lint/suspicious/noExplicitAny: reaching into the controller to simulate a crash
      const s = b.session as any;
      const store = s.store;
      const ack = store.ack.bind(store);
      let crashed = false;
      store.ack = (...args: unknown[]) => {
        const result = ack(...args);
        if (!crashed && written(fake).includes('call-1:pending')) {
          crashed = true;
          store.freeze();
          s.journalBroken = true;
          s.markStopped();
          void s.sender?.stop(0);
          void s.watch?.stop(0);
          fake.killLiveChildren();
        }
        return result;
      };
      await waitFor(() => crashed, 'the crash after the call was stored');
      await sleep(100);
      const turn = fake.producer('session-1')?.turn?.sequence as number;
      fake.supersede('session-1', turn);
      fake.script({});
      const {session} = privateSession(fake, sessions);
      await drained(session, 'drained after the crash');
      await sleep(300);
      assert.equal(session.status().queued, 0);
      const shown = fake.shown().map((i) => `${i.id}:${i.status ?? i.text}`);
      assert.deepEqual(
        shown,
        ['pi-m90:a question', 'pi-m91:the reply', 'call-1:pending'],
        JSON.stringify(records(fake)),
      );
      const journal = readFileSync(
        path.join(fake.stateDir, 'session-1.journal.jsonl'),
        'utf8',
      );
      assert.ok(!journal.includes('"fenced"'), journal);
    });
  });

  it('records the user message once, in the turn it was said in', async () => {
    // Delta records a user message whatever turn it names (contract 3.2).
    await withFake(async (fake, sessions) => {
      await cutShort(fake);
      const {session} = privateSession(fake, sessions);
      await drained(session);
      assert.deepEqual(written(fake), EXPECTED);
      const user = records(fake).filter((r) => key(r) === 'pi-m90');
      assert.equal(user.length, 1);
      assert.equal(user[0]?.turnSequence, 1);
    });
  });

  it('waits for a teammate’s running turn to end before recording again', async () => {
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
      // pi exiting meanwhile says the rest waits for that turn.
      fake.teammateTurn(thread, 'idle');
      await drained(session);
      assertComplete(fake);
      assert.equal(
        fake.state().producers[`teammate|${thread}`]?.turn?.status,
        'finished',
      );
      assert.ok(host.notes.every((n) => !/took over/.test(n.message)));
    });
  });

  it('a never-handed rest also waits for a teammate’s turn (one policy)', async () => {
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
      await drained(session);
      assertComplete(fake);
    });
  });

  it('says at exit that records wait for someone else’s turn', async () => {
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
          ).includes('"fenced"'),
        'the new turn journalled',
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

  it('a run of its own records the rest first, without waiting', async () => {
    await withFake(async (fake, sessions) => {
      await cutShort(fake);
      const thread = fake.threadOf('session-1') as string;
      fake.teammateTurn(thread, 'running');
      const {session, host} = privateSession(fake, sessions);
      await waitFor(
        () => session.status().connection === 'connected',
        'connected',
      );
      await sleep(300);
      simpleRun(session, host, 'next prompt', 'next answer');
      await drained(session);
      const keys = written(fake);
      assert.deepEqual(keys.slice(0, EXPECTED.length), EXPECTED);
      assert.equal(keys.length, EXPECTED.length + 2);
    });
  });

  it('records again what a teammate’s takeover refused after pi’s run had settled', async () => {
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
      await drained(session);
      const answers = records(fake).filter(
        (r) =>
          r.disposition === 'recorded' &&
          r.update.sessionUpdate === 'agent_message',
      );
      assert.equal(answers.length, 1, JSON.stringify(records(fake)));
      assert.equal(host.aborts, 0);
    });
  });

  it('drops late output of a turn taken over while pi ran it, and says so', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({receiptDelayMs: 150});
      const {session, host} = privateSession(fake, sessions);
      host.idle = false;
      session.onAgentStart();
      session.onMessageEnd({role: 'user', content: 'a prompt'});
      session.onMessageEnd({
        role: 'assistant',
        content: [{type: 'text', text: 'partial work'}],
        stopReason: 'toolUse',
      });
      await waitFor(
        () => fake.producer('session-1')?.turn?.status === 'running',
        'turn running in Delta',
      );
      fake.teammateTurn(fake.threadOf('session-1') as string, 'running');
      await waitFor(() => host.aborts > 0, 'pi stopped');
      host.idle = true;
      session.onAgentSettled({aborted: true});
      fake.script({});
      await drained(session);
      await sleep(300);
      const answers = records(fake).filter(
        (r) => r.update.sessionUpdate === 'agent_message',
      );
      assert.ok(answers.every((r) => r.disposition === 'fenced'));
      assert.equal(answers.length, 1);
      assert.ok(
        host.notes.some((n) =>
          /the rest of that turn is not in the thread/.test(n.message),
        ),
        JSON.stringify(host.notes),
      );
    });
  });
});

describe('the notice after recording again (R5-7)', () => {
  it("doesn't say Delta ended a turn early when it can't tell", async () => {
    // The live case b1: Delta stored the whole turn, but its receipts were
    // lost and pi was killed. Delta answers `duplicate` to what it has and
    // to what it refused alike.
    await withFake(async (fake, sessions) => {
      const a = newSession(fake, {
        checkout: REPO_CHECKOUT(fake.root),
        pid: 3_999_953,
      });
      simpleRun(a.session, a.host, 'hello', 'hi');
      await waitFor(
        () => a.session.status().connection === 'connected',
        'connected',
      );
      fake.script({silentReceipts: true});
      simpleRun(a.session, a.host, 'a question', 'the reply');
      await waitFor(
        () =>
          fake.producer('session-1')?.turn?.status === 'finished' &&
          (fake.producer('session-1')?.records.length ?? 0) >=
            // biome-ignore lint/suspicious/noExplicitAny: the journal's state
            (a.session as any).store.state.sentThrough,
        'the turn stored without receipts',
      );
      // biome-ignore lint/suspicious/noExplicitAny: simulating pi killed
      const s = a.session as any;
      assert.ok(s.store.state.sentThrough > s.store.ackedThrough);
      s.store.freeze();
      s.journalBroken = true;
      s.markStopped();
      fake.crash();
      fake.script({});
      const {session, host} = privateSession(fake, sessions);
      await drained(session);
      const notes = host.notes.map((n) => n.message);
      assert.ok(
        notes.some((m) => /may not have reached Delta/.test(m)),
        JSON.stringify(notes),
      );
      assert.ok(
        !notes.some((m) => /Delta had ended a turn/.test(m)),
        JSON.stringify(notes),
      );
    });
  });

  it('says Delta ended a turn early when Delta refused part of it', async () => {
    await withFake(async (fake, sessions) => {
      await cutShort(fake);
      const {session, host} = privateSession(fake, sessions);
      await drained(session);
      assert.ok(
        host.notes.some((n) => /Delta had ended a turn/.test(n.message)),
        JSON.stringify(host.notes),
      );
    });
  });

  it('says Delta ended a turn early when part of it was never handed', async () => {
    await withFake(async (fake, sessions) => {
      await cutShort(fake, false);
      const {session, host} = privateSession(fake, sessions);
      await drained(session);
      assert.ok(
        host.notes.some((n) => /Delta had ended a turn/.test(n.message)),
        JSON.stringify(host.notes),
      );
    });
  });
});
