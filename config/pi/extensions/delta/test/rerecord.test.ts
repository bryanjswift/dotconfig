// Recording again what Delta refused, or may have (SPEC.md section 6.5): a
// reply in flight when pi exits must not go missing from the thread. What
// Delta refuses as `fenced` without anyone having taken the turn over while
// this pi process ran it is recorded again in a new turn, once, in order, and
// across a crash at any step.

import assert from 'node:assert/strict';
import {appendFileSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import type {DeltaSession} from '../session.ts';
import {
  alive,
  allSent,
  answer,
  assertComplete,
  connected,
  contiguous,
  crash,
  cutShort,
  dispositions,
  drained,
  EXPECTED,
  type FakeDelta,
  inside,
  isIdle,
  key,
  newSession,
  privateSession,
  REPO_CHECKOUT,
  type RecordingHost,
  records,
  runnings,
  shown,
  simpleRun,
  sleep,
  text,
  turn,
  waitFor,
  withFake,
  written,
} from './helpers.ts';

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

/** A run with a tool call: its records, from `running` to `idle`, in order. */
function toolRun(session: DeltaSession, host: RecordingHost, id: string) {
  host.idle = false;
  session.onAgentStart();
  session.onMessageEnd({role: 'user', content: 'a question'});
  session.onMessageEnd({
    role: 'assistant',
    stopReason: 'toolUse',
    content: [{type: 'toolCall', id, name: 'bash', arguments: {command: 'ls'}}],
  });
  session.onToolStart({
    toolCallId: id,
    toolName: 'bash',
    args: {command: 'ls'},
  });
  session.onToolEnd({
    toolCallId: id,
    toolName: 'bash',
    result: {content: [{type: 'text', text: 'README'}]},
    isError: false,
  });
  session.onMessageEnd(answer('after the tool'));
  host.idle = true;
  session.onAgentSettled({aborted: false});
}

describe('a reply in flight when pi exited', () => {
  it('is recorded in a new turn, in order, once (S6.5)', async () => {
    await withFake(async (fake, sessions) => {
      await cutShort(fake);
      const {session, host} = privateSession(fake, sessions);
      await allSent(session);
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
    it(`survives a crash ${step} (S6.3, S6.5)`, async () => {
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
        await allSent(session, 'drained after the crash');
        assertComplete(fake);
      });
    });
  }

  it('shows a tool call without its result when Delta ended the turn between them (L15.1)', async () => {
    // Delta refuses an update to a tool call that an ended turn stored, in
    // any later turn (L15.1): the result can't be recorded, and trying stops.
    await withFake(async (fake, sessions) => {
      await cutShort(fake);
      fake.script({receiptsHeldAfterCall: 'call-1'});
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
      // Every process the stand-in had registered, earlier sessions'
      // included, gone before the script below lets go of the held result.
      const {pids} = fake.state();
      await waitFor(
        () =>
          [...pids.watch, ...pids.append, ...pids.mount].every(
            (pid) => !alive(pid),
          ),
        'the crashed session’s delta processes gone',
      );
      const turn = fake.producer('session-1')?.turn?.sequence as number;
      fake.supersede('session-1', turn);
      fake.script({});
      const {session} = privateSession(fake, sessions);
      await allSent(session, 'drained after the crash');
      // Trying stops. This wait can't fail a right session: it gives a wrong
      // one that keeps the refused result outside its queue and journal, and
      // records it a moment later (the session has timers that try again),
      // time to show it before the checks below.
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

  it('records the user message once, in the turn it was said in (S6.5)', async () => {
    // Delta records a user message whatever turn it names (contract 3.2).
    await withFake(async (fake, sessions) => {
      await cutShort(fake);
      const {session} = privateSession(fake, sessions);
      await allSent(session);
      assert.deepEqual(written(fake), EXPECTED);
      const user = records(fake).filter((r) => key(r) === 'pi-m90');
      assert.equal(user.length, 1);
      assert.equal(user[0]?.turnSequence, 1);
    });
  });
});

describe('the notice after recording again', () => {
  it("doesn't say Delta ended a turn early when it can't tell (S6.5)", async () => {
    // Seen against Delta: it stored the whole turn, but its receipts were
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
      await allSent(session);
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

  it('says Delta ended a turn early when Delta refused part of it (S6.5)', async () => {
    await withFake(async (fake, sessions) => {
      await cutShort(fake);
      const {session, host} = privateSession(fake, sessions);
      await allSent(session);
      assert.ok(
        host.notes.some((n) => /Delta had ended a turn/.test(n.message)),
        JSON.stringify(host.notes),
      );
    });
  });

  it('says Delta ended a turn early when part of it was never handed (S6.5)', async () => {
    await withFake(async (fake, sessions) => {
      await cutShort(fake, false);
      const {session, host} = privateSession(fake, sessions);
      await allSent(session);
      assert.ok(
        host.notes.some((n) => /Delta had ended a turn/.test(n.message)),
        JSON.stringify(host.notes),
      );
    });
  });
});

describe('a turn cut short by exit', () => {
  /**
   * A session whose turn reached Delta up to its user message, and whose
   * reply and idle were journalled but never handed to `thread append`
   * before pi exited. `handed` marks them handed but unacknowledged instead.
   */
  async function cutShort(
    fake: Parameters<Parameters<typeof withFake>[0]>[0],
    handed: boolean,
  ): Promise<void> {
    const a = newSession(fake, {
      checkout: REPO_CHECKOUT(fake.root),
      pid: 3_999_950,
    });
    a.host.idle = false;
    a.session.onAgentStart();
    a.session.onMessageEnd({role: 'user', content: 'a question'});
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
      `${JSON.stringify({
        schemaVersion: 1,
        sequence: next,
        turnSequence: 1,
        update: {
          sessionUpdate: 'agent_message',
          messageId: 'pi-m90',
          content: [{type: 'text', text: 'the reply'}],
        },
      })}\n${JSON.stringify({
        schemaVersion: 1,
        sequence: next + 1,
        turnSequence: 1,
        update: {
          sessionUpdate: 'state_update',
          state: 'idle',
          stopReason: 'end_turn',
        },
      })}\n`,
    );
    if (handed) {
      state.sentThrough = next + 1;
      writeFileSync(statePath, JSON.stringify(state));
    }
    // With pi and its watch gone, Delta ends the turn.
    fake.supersede('session-1', 1);
  }

  it('sends the rest of the turn as a new turn, and nothing is fenced (S6.5)', async () => {
    await withFake(async (fake, sessions) => {
      await cutShort(fake, false);
      const {session} = privateSession(fake, sessions);
      await waitFor(
        () =>
          session.status().connection === 'connected' &&
          session.status().queued === 0,
        'drained',
      );
      const p = fake.producer('session-1');
      const records = p?.records ?? [];
      assert.ok(
        records.every((r) => r.disposition === 'recorded'),
        text(records),
      );
      const reply = records.find((r) => text(r).includes('the reply'));
      assert.ok(reply);
      assert.notEqual(reply.turnSequence, 1);
      const fresh = records.find((r) => r.sequence === reply.turnSequence);
      assert.equal(
        (fresh?.update as {state?: string} | undefined)?.state,
        'running',
      );
      assert.ok(isIdle(records.at(-1)));
      assert.equal(records.at(-1)?.turnSequence, reply.turnSequence);
      assert.equal(p?.turn?.status, 'finished');
      assert.equal((reply.update as {messageId?: string}).messageId, 'pi-m90');
      assert.ok(contiguous(records.map((r) => r.sequence)));
    });
  });

  it('resends records already handed to Delta unchanged, then records them again (S6.5)', async () => {
    await withFake(async (fake, sessions) => {
      await cutShort(fake, true);
      const {session} = privateSession(fake, sessions);
      await waitFor(
        () =>
          session.status().connection === 'connected' &&
          session.status().queued === 0,
        'drained',
      );
      const records = fake.producer('session-1')?.records ?? [];
      const replies = records.filter((r) => text(r).includes('the reply'));
      assert.equal(replies[0]?.turnSequence, 1);
      assert.equal(replies[0]?.disposition, 'fenced');
      assert.equal(replies.length, 2);
      assert.equal(replies[1]?.disposition, 'recorded');
      assert.notEqual(replies[1]?.turnSequence, 1);
    });
  });
});

describe('recording again what Delta refused or may have refused', () => {
  it('records a reply whose fenced receipt was lost (S6.5)', async () => {
    await withFake(async (fake, sessions) => {
      const {session} = privateSession(fake, sessions);
      await connected(session);
      const thread = session.status().threadId as string;
      session.onAgentStart();
      await waitFor(
        () => inside(session).store.drained && turn(fake)?.status === 'running',
        'pi turn acknowledged',
      );
      // Delta's answers stop reaching pi from here on.
      inside(session).onReceipt = () => {};
      fake.teammateTurn(thread, 'running');
      session.onMessageEnd(answer('lost acknowledgement'));
      session.onAgentSettled({aborted: false});
      await waitFor(
        () => dispositions(fake, 'lost acknowledgement').length === 1,
        'the reply fenced at Delta',
      );
      await session.shutdown();
      const {session: resumed} = privateSession(fake, sessions);
      await waitFor(
        () => resumed.status().connection === 'connected',
        'resumed',
      );
      fake.teammateTurn(thread, 'idle');
      await drained(resumed);
      assert.deepEqual(dispositions(fake, 'lost acknowledgement'), [
        'fenced',
        'recorded',
      ]);
      assert.ok(shown(fake).includes('lost acknowledgement'));
    });
  });

  it('shows nothing twice when what was sent again was stored (S6.3, S6.5)', async () => {
    await withFake(async (fake, sessions) => {
      const a = newSession(fake, {
        checkout: REPO_CHECKOUT(fake.root),
        pid: 3_999_960,
      });
      sessions.push(a.session);
      await connected(a.session);
      a.session.onAgentStart();
      await waitFor(
        () => inside(a.session).store.drained,
        'pi turn acknowledged',
      );
      inside(a.session).onReceipt = () => {};
      toolRun(a.session, a.host, 'call-s');
      a.session.onAgentStart();
      await waitFor(
        () =>
          records(fake).filter((r) => r.disposition === 'recorded').length >= 8,
        'everything stored at Delta',
      );
      // Killed with every answer unread; Delta ends its turn.
      crash(fake, a.session);
      const open = turn(fake)?.sequence as number;
      fake.supersede('session-1', open);
      const {session, host} = privateSession(fake, sessions);
      await drained(session);
      assert.deepEqual(shown(fake), [
        'a question',
        'call-s:completed',
        'after the tool',
      ]);
      assert.equal(host.aborts, 0);
      assert.ok(
        host.notes.every((n) => !/took over/.test(n.message)),
        JSON.stringify(host.notes),
      );
      simpleRun(session, host, 'next', 'next answer');
      await drained(session);
      assert.equal(turn(fake)?.status, 'finished');
      // The run, the turn recorded again, the next run: nothing loops.
      assert.ok(runnings(fake) <= 4, String(runnings(fake)));
    });
  });

  it('drops an update to a tool call Delta already has, and stops there (S6.5, L15.1)', async () => {
    await withFake(async (fake, sessions) => {
      // One receipt at a time, so a teammate can start a turn between the
      // tool call's announcement and its updates.
      fake.script({receiptDelayMs: 150});
      const {session, host} = privateSession(fake, sessions);
      await connected(session);
      const thread = session.status().threadId as string;
      toolRun(session, host, 'call-x');
      await waitFor(
        () =>
          records(fake).some(
            (r) =>
              r.disposition === 'recorded' &&
              r.update.sessionUpdate === 'tool_call_update',
          ),
        'the tool call stored',
      );
      fake.teammateTurn(thread, 'running');
      await waitFor(
        () => records(fake).some((r) => r.disposition === 'fenced'),
        'a fenced record',
      );
      fake.script({});
      fake.teammateTurn(thread, 'idle');
      await drained(session);
      await sleep(800);
      // pi's run, and one turn for what was refused; not one per round.
      assert.equal(runnings(fake), 2, JSON.stringify(records(fake)));
      assert.ok(inside(session).store.drained);
      assert.equal(host.aborts, 0);
      const items = fake.shown();
      assert.equal(items.filter((i) => i.id === 'call-x').length, 1);
      assert.deepEqual(
        items.filter((i) => i.kind !== 'tool_call').map((i) => i.text),
        ['a question', 'after the tool'],
      );
    });
  });
});

describe('a refusal is kept until its mark is on disk', () => {
  it('is not acknowledged while the mark cannot be written (S6.5, S6.9)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      await connected(session);
      const thread = session.status().threadId as string;
      session.onAgentStart();
      await waitFor(
        () => inside(session).store.drained && turn(fake)?.status === 'running',
        'pi turn acknowledged',
      );
      const store = inside(session).store;
      const mark = store.markFenced.bind(store);
      let failing = true;
      store.markFenced = (sequence: number) => {
        const text = store.getRecord(sequence)?.update.content?.[0]?.text;
        if (failing && text === 'lost mark') {
          throw new Error('simulated EIO writing only the fence mark');
        }
        return mark(sequence);
      };
      fake.teammateTurn(thread, 'running');
      session.onMessageEnd(answer('lost mark'));
      session.onAgentSettled({aborted: false});
      await waitFor(
        () => dispositions(fake, 'lost mark').includes('fenced'),
        'the reply fenced',
      );
      await sleep(300);
      const sequence = records(fake).find(
        (r) =>
          (r.update as {content?: {text?: string}[]}).content?.[0]?.text ===
          'lost mark',
      )?.sequence as number;
      assert.ok(store.ackedThrough < sequence, 'acknowledged without its mark');
      assert.ok(
        host.notes.some((n) => /journal/i.test(n.message)),
        JSON.stringify(host.notes),
      );
      // The disk works again.
      failing = false;
      fake.teammateTurn(thread, 'idle');
      await drained(session);
      assert.deepEqual(dispositions(fake, 'lost mark').at(-1), 'recorded');
    });
  });

  it('records the refusal after a restart when the mark never got written (S6.5)', async () => {
    await withFake(async (fake, sessions) => {
      const {session} = privateSession(fake, sessions);
      await connected(session);
      const thread = session.status().threadId as string;
      session.onAgentStart();
      await waitFor(
        () => inside(session).store.drained && turn(fake)?.status === 'running',
        'pi turn acknowledged',
      );
      const store = inside(session).store;
      const mark = store.markFenced.bind(store);
      store.markFenced = (sequence: number) => {
        if (
          store.getRecord(sequence)?.update.content?.[0]?.text === 'lost mark'
        ) {
          throw new Error('simulated EIO writing only the fence mark');
        }
        return mark(sequence);
      };
      fake.teammateTurn(thread, 'running');
      session.onMessageEnd(answer('lost mark'));
      session.onAgentSettled({aborted: false});
      await waitFor(
        () => dispositions(fake, 'lost mark').includes('fenced'),
        'the reply fenced',
      );
      await session.shutdown();
      const {session: resumed} = privateSession(fake, sessions);
      await waitFor(
        () => resumed.status().connection === 'connected',
        'resumed',
      );
      fake.teammateTurn(thread, 'idle');
      await drained(resumed);
      assert.equal(dispositions(fake, 'lost mark').at(-1), 'recorded');
    });
  });
});
