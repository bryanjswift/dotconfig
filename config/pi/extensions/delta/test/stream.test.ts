// Replies appear in Delta while they stream: each partial resends the whole
// message so far under the message ID its final record keeps, throttled, and
// only when it can go out at once.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import {
  assistantUpdates,
  type DeltaRecord,
  type PiMessage,
  STREAM_MAX_CHARS,
} from '../records.ts';
import type {DeltaSession} from '../session.ts';
import {
  CONNECT_LIMIT_MS,
  contiguous,
  FAST_TIMING,
  type FakeDelta,
  newSession,
  privateSession,
  REPO_CHECKOUT,
  type RecordingHost,
  records,
  simpleRun,
  sleep,
  testConfig,
  waitFor,
  withFake,
} from './helpers.ts';

function messageId(r: DeltaRecord): string | undefined {
  return (r.update as {messageId?: string}).messageId;
}

function text(r: DeltaRecord): string {
  const c = (r.update as {content?: {type: string; text?: string}[]}).content;
  return c?.[0]?.text ?? '';
}

/** What the thread shows, as the fake models Delta: [kind, text] in order. */
function thread(fake: FakeDelta): [string, string | undefined][] {
  return fake.shown().map((item) => [item.kind, item.text]);
}

/** A clock that runs with real time and can be moved forward. */
function clock(): {now: () => number; advance: (ms: number) => void} {
  let offset = 0;
  return {
    now: () => Date.now() + offset,
    advance: (ms) => {
      offset += ms;
    },
  };
}

function storeOf(session: DeltaSession): {drained: boolean} {
  // biome-ignore lint/suspicious/noExplicitAny: the store's own idea of drained
  return (session as any).store;
}

async function drained(
  session: DeltaSession,
  what = 'drained',
  timeoutMs?: number,
) {
  await waitFor(
    () =>
      session.status().connection === 'connected' && storeOf(session).drained,
    what,
    timeoutMs,
  );
}

const reply = (thinking: string, answer: string): PiMessage => ({
  role: 'assistant',
  content: [
    {type: 'thinking', thinking},
    {type: 'text', text: answer},
  ],
});

/** A run whose user message has reached Delta, so partials may go. */
async function startRun(
  session: DeltaSession,
  host: RecordingHost,
  prompt = 'a question',
): Promise<void> {
  host.idle = false;
  session.onAgentStart();
  session.onMessageEnd({role: 'user', content: prompt});
  await drained(session, 'the run started in Delta', CONNECT_LIMIT_MS);
}

function streaming(fake: FakeDelta, timing = {}) {
  const c = clock();
  const s = privateSession(fake, [], {now: c.now, ...timing});
  return {...s, clock: c};
}

describe('streaming replies', () => {
  it('sends thinking and text while they stream, under the IDs their final records keep (S5.3)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host, clock: c} = streaming(fake);
      sessions.push(session);
      await startRun(session, host);
      const before = records(fake).length;
      session.onMessageStart({role: 'assistant', content: []});
      session.onMessageUpdate(reply('Let me', ''));
      assert.equal(records(fake).length, before, 'not before the interval');
      c.advance(1000);
      session.onMessageUpdate(reply('Let me think', ''));
      await drained(session);
      c.advance(1000);
      session.onMessageUpdate(reply('Let me think about it', 'Hello'));
      await drained(session);
      const final: PiMessage = {
        role: 'assistant',
        content: [
          {type: 'thinking', thinking: 'Let me think about it.'},
          {type: 'text', text: 'Hello world'},
          {
            type: 'toolCall',
            id: 'call-1',
            name: 'read',
            arguments: {path: 'a'},
          },
        ],
        stopReason: 'toolUse',
      };
      session.onMessageEnd(final);
      session.onAgentSettled({aborted: false});
      host.idle = true;
      await drained(session);

      const all = records(fake).slice(before);
      assert.ok(all.every((r) => r.disposition === 'recorded'));
      const thought = all.filter(
        (r) => r.update.sessionUpdate === 'agent_thought',
      );
      const answer = all.filter(
        (r) => r.update.sessionUpdate === 'agent_message',
      );
      // Two partials of the thought (it grew), one of the answer, and finals.
      assert.deepEqual(thought.map(text), [
        'Let me think',
        'Let me think about it',
        'Let me think about it.',
      ]);
      assert.deepEqual(answer.map(text), ['Hello', 'Hello world']);
      assert.equal(new Set(thought.map(messageId)).size, 1);
      assert.equal(new Set(answer.map(messageId)).size, 1);
      assert.notEqual(
        messageId(thought[0] as DeltaRecord),
        messageId(answer[0] as DeltaRecord),
      );
      // The final records are exactly today's, with the streamed IDs.
      const finals = all.slice(-4, -1).map((r) => r.update);
      const expected = assistantUpdates(final, fake.root).map((u, i) =>
        i === 0
          ? {...u, messageId: messageId(thought[0] as DeltaRecord)}
          : i === 1
            ? {...u, messageId: messageId(answer[0] as DeltaRecord)}
            : u,
      );
      assert.deepEqual(finals, expected);
      assert.equal(
        fake.shown().find((m) => m.id === messageId(answer[0] as DeltaRecord))
          ?.text,
        'Hello world',
      );
      assert.ok(contiguous(records(fake).map((r) => r.sequence)));
    });
  });

  it('records the same thread as before when every partial is skipped (S5.3)', async () => {
    const run = async (intervalMs: number) => {
      let shown: [string, string | undefined][] = [];
      await withFake(async (fake, sessions) => {
        const c = clock();
        const {session, host} = privateSession(fake, sessions, {
          now: c.now,
          config: testConfig(fake, {streamIntervalMs: intervalMs}),
        });
        await startRun(session, host);
        session.onMessageStart({role: 'assistant', content: []});
        for (const t of ['x', 'xy', 'xyz']) {
          c.advance(1000);
          session.onMessageUpdate(reply('', t));
          await drained(session);
        }
        session.onMessageEnd({...reply('', 'xyzw'), stopReason: 'stop'});
        host.idle = true;
        session.onAgentSettled({aborted: false});
        await drained(session);
        shown = thread(fake);
        assert.equal(
          records(fake).filter((r) => text(r).startsWith('x')).length,
          intervalMs === 0 ? 1 : 4,
          'streamIntervalMs 0 sends only the final',
        );
      });
      return shown;
    };
    const off = await run(0);
    const on = await run(1000);
    assert.deepEqual(on, off);
    assert.deepEqual(off, [
      ['user_message', 'a question'],
      ['agent_message', 'xyzw'],
    ]);
  });

  it('widens the interval as the reply grows, and stops streaming a long one (S5.3, L15.6)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host, clock: c} = streaming(fake);
      sessions.push(session);
      await startRun(session, host);
      session.onMessageStart({role: 'assistant', content: []});
      const count = () =>
        records(fake).filter((r) => r.update.sessionUpdate === 'agent_message')
          .length;
      // 16,384 characters: twice the base interval.
      const mid = 'x'.repeat(16_384);
      c.advance(1000);
      session.onMessageUpdate(reply('', mid));
      await drained(session);
      assert.equal(count(), 0, 'not after one interval');
      c.advance(1100);
      session.onMessageUpdate(reply('', `${mid}y`));
      await drained(session);
      assert.equal(count(), 1, 'after two');
      // Too long to stream: nothing more until the final.
      const long = 'z'.repeat(STREAM_MAX_CHARS + 1);
      c.advance(60_000);
      session.onMessageUpdate(reply('', long));
      c.advance(60_000);
      session.onMessageUpdate(reply('', `${long}!`));
      await sleep(200);
      assert.equal(count(), 1);
      session.onMessageEnd({...reply('', `${long}!`), stopReason: 'stop'});
      await drained(session);
      assert.equal(count(), 2);
    });
  });

  it('skips partials that cannot go out now, and queues none (L15.6)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host, clock: c} = streaming(fake);
      sessions.push(session);
      await startRun(session, host);
      session.onMessageStart({role: 'assistant', content: []});
      const partials = () =>
        records(fake).filter((r) => r.update.sessionUpdate === 'agent_message')
          .length;

      // Something else is waiting for its receipt: skipped. The title can't
      // be acknowledged before the update: nothing between them lets a
      // receipt be read.
      session.onSessionName('a title');
      c.advance(1000);
      session.onMessageUpdate(reply('', 'one'));
      await drained(session);
      assert.equal(partials(), 0);

      // A pause asked for during the run: nothing more streams.
      session.pause();
      c.advance(1000);
      session.onMessageUpdate(reply('', 'one two'));
      await sleep(150);
      assert.equal(partials(), 0);
      assert.equal(session.status().queued, 0, 'nothing queued');
      session.resume();
      await drained(session);
      c.advance(1000);
      session.onMessageUpdate(reply('', 'one two three'));
      await drained(session);
      assert.equal(partials(), 1);

      // Taken over: the turn is no longer this process's.
      fake.teammateTurn(fake.threadOf('session-1') as string, 'running');
      await waitFor(() => host.aborts > 0, 'pi stopped');
      c.advance(1000);
      session.onMessageUpdate(reply('', 'one two three four'));
      await sleep(150);
      assert.equal(partials(), 1);
    });
  });

  it('sends no partial in manual mode or while paused (S3.2, S9.1)', async () => {
    await withFake(async (fake, sessions) => {
      const c = clock();
      const {session, host} = newSession(fake, {now: c.now});
      sessions.push(session);
      simpleRun(session, host, 'manual', 'not shared');
      host.idle = false;
      session.onAgentStart();
      session.onMessageStart({role: 'assistant', content: []});
      c.advance(1000);
      session.onMessageUpdate(reply('', 'private words'));
      await sleep(200);
      assert.equal(fake.calls().filter((a) => a.includes('append')).length, 0);
      session.onAgentSettled({aborted: false});

      // Shared, then paused: nothing said while paused leaves, partial or not.
      await session.share({kind: 'private'});
      await drained(session);
      session.pause();
      await waitFor(() => session.status().connection === 'paused', 'paused');
      session.onAgentStart();
      session.onMessageStart({role: 'assistant', content: []});
      c.advance(1000);
      session.onMessageUpdate(reply('', 'said while paused'));
      await sleep(200);
      const journal = readFileSync(
        path.join(fake.stateDir, 'session-1.journal.jsonl'),
        'utf8',
      );
      assert.ok(!journal.includes('said while paused'));
      assert.ok(!JSON.stringify(records(fake)).includes('said while paused'));
    });
  });

  it('never makes pi wait at exit for a partial, nor counts it as not sent (S6.4)', async () => {
    await withFake(async (fake, sessions) => {
      const {
        session,
        host,
        clock: c,
      } = streaming(fake, {
        timing: {...FAST_TIMING, shutdownFlushMs: 5000},
      });
      sessions.push(session);
      await startRun(session, host);
      fake.script({receiptDelayMs: 3000});
      session.onMessageStart({role: 'assistant', content: []});
      c.advance(1000);
      session.onMessageUpdate(reply('', 'half a'));
      await waitFor(
        () => fake.state().pids.append.length > 0,
        'the partial handed',
      );
      const started = Date.now();
      await session.shutdown();
      sessions.length = 0;
      assert.ok(Date.now() - started < 1500, `${Date.now() - started} ms`);
      assert.deepEqual(host.stderr, []);
    });
  });

  for (const ended of [false, true]) {
    it(`a crash after a partial was handed reuses neither its number nor its ID${ended ? ', and the turn Delta ended is not recorded again for it' : ''} (S6.3, L15.2)`, async () => {
      await withFake(async (fake, sessions) => {
        const c = clock();
        const a = newSession(fake, {
          checkout: REPO_CHECKOUT(fake.root),
          pid: 3_999_952,
          now: c.now,
        });
        await startRun(a.session, a.host);
        a.session.onMessageStart({role: 'assistant', content: []});
        // biome-ignore lint/suspicious/noExplicitAny: simulating a crash
        const s = a.session as any;
        const markSent = s.store.markSent.bind(s.store);
        s.store.markSent = (n: number) => {
          markSent(n);
          // Killed just after the partial was written to `thread append`:
          // nothing more is written to disk or sent.
          queueMicrotask(() => {
            s.store.freeze();
            s.journalBroken = true;
            s.markStopped();
          });
        };
        c.advance(1000);
        a.session.onMessageUpdate(reply('', 'half an answer'));
        await waitFor(
          () => records(fake).some((r) => text(r) === 'half an answer'),
          'the partial reached Delta',
        );
        await s.sender?.stop(0);
        await s.watch?.stop(0);
        fake.killLiveChildren();
        const partialId = messageId(
          records(fake).find(
            (r) => text(r) === 'half an answer',
          ) as DeltaRecord,
        );
        // On disk: the partial, handed and never acknowledged.
        const journal = readFileSync(
          path.join(fake.stateDir, 'session-1.journal.jsonl'),
          'utf8',
        );
        assert.match(journal, /half an answer.*"partial":true/);
        const saved = JSON.parse(
          readFileSync(path.join(fake.stateDir, 'session-1.json'), 'utf8'),
        );
        assert.ok(saved.sentThrough > saved.ackedThrough);
        if (ended) fake.supersede('session-1', 1);

        const {session, host} = privateSession(fake, sessions);
        simpleRun(session, host, 'next question', 'next answer');
        await drained(session);
        assert.deepEqual(fake.state().conflicts ?? [], []);
        assert.ok(contiguous(records(fake).map((r) => r.sequence)));
        const next = records(fake).find((r) => text(r) === 'next answer');
        assert.ok(next);
        assert.notEqual(messageId(next), partialId);
        const n = (id: string | undefined) => Number(id?.slice(4));
        assert.ok(n(messageId(next)) > n(partialId));
        // The partial is never recorded again in a new turn.
        assert.equal(
          records(fake).filter((r) => text(r) === 'half an answer').length,
          1,
        );
        assert.ok(
          host.notes.every((note) => !/as a new turn/.test(note.message)),
        );
      });
    });
  }

  it('a rejected partial is skipped quietly and the turn goes on (S5.3)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host, clock: c} = streaming(fake);
      sessions.push(session);
      await startRun(session, host);
      const next = (fake.producer('session-1')?.nextSequence ?? 0) as number;
      fake.script({
        reject: [
          {
            sequence: next,
            error: {
              code: 'invalid_record',
              reason: 'invalid_record',
              message: 'invalid recording: no',
              retryable: false,
            },
          },
        ],
      });
      session.onMessageStart({role: 'assistant', content: []});
      c.advance(1000);
      session.onMessageUpdate(reply('', 'rejected part'));
      await drained(session);
      session.onMessageEnd({
        ...reply('', 'the whole answer'),
        stopReason: 'stop',
      });
      host.idle = true;
      session.onAgentSettled({aborted: false});
      await drained(session);
      assert.equal(session.status().connection, 'connected');
      assert.equal(fake.producer('session-1')?.turn?.status, 'finished');
      assert.ok(
        records(fake).some(
          (r) => r.disposition === 'recorded' && text(r) === 'the whole answer',
        ),
      );
      assert.ok(host.notes.every((n) => !/rejected/.test(n.message)));
      assert.equal(fake.state().consumed['reject.0'], 1);
    });
  });
});

describe('what streamed and is not in the finished reply', () => {
  /** Streams each of `steps` as the reply so far, a second apart. */
  async function stream(
    session: DeltaSession,
    c: {advance: (ms: number) => void},
    steps: PiMessage[],
  ): Promise<void> {
    session.onMessageStart({role: 'assistant', content: []});
    for (const step of steps) {
      c.advance(1000);
      session.onMessageUpdate(step);
      await drained(session);
    }
  }

  async function end(
    session: DeltaSession,
    host: RecordingHost,
    message: PiMessage,
  ): Promise<void> {
    session.onMessageEnd(message);
    host.idle = true;
    session.onAgentSettled({aborted: false});
    await drained(session);
  }

  it('clears a streamed block the finished message leaves empty (S5.3)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host, clock: c} = streaming(fake);
      sessions.push(session);
      await startRun(session, host);
      await stream(session, c, [reply('', 'partial later removed')]);
      assert.deepEqual(thread(fake), [
        ['user_message', 'a question'],
        ['agent_message', 'partial later removed'],
      ]);
      await end(session, host, {...reply('', ''), stopReason: 'stop'});
      assert.deepEqual(thread(fake), [['user_message', 'a question']]);
    });
  });

  it('clears streamed thinking the finished message drops (S5.3)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host, clock: c} = streaming(fake);
      sessions.push(session);
      await startRun(session, host);
      await stream(session, c, [reply('pondering', 'an ans')]);
      await end(session, host, {
        role: 'assistant',
        content: [
          {type: 'thinking', thinking: '', redacted: true},
          {type: 'text', text: 'an answer'},
        ],
        stopReason: 'stop',
      });
      assert.deepEqual(thread(fake), [
        ['user_message', 'a question'],
        ['agent_message', 'an answer'],
      ]);
    });
  });

  it('does not reuse a streamed ID for a block of another kind (S5.3)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host, clock: c} = streaming(fake);
      sessions.push(session);
      await startRun(session, host);
      await stream(session, c, [
        {role: 'assistant', content: [{type: 'text', text: 'first'}]},
      ]);
      await end(session, host, {
        role: 'assistant',
        content: [{type: 'thinking', thinking: 'first, thought over'}],
        stopReason: 'stop',
      });
      assert.deepEqual(thread(fake), [
        ['user_message', 'a question'],
        ['agent_thought', 'first, thought over'],
      ]);
    });
  });

  it('clears a reply that streamed and never ended (S5.3)', async () => {
    // pi replaces a run that failed with a message of its own.
    await withFake(async (fake, sessions) => {
      const {session, host, clock: c} = streaming(fake);
      sessions.push(session);
      await startRun(session, host);
      await stream(session, c, [reply('', 'cut off mid')]);
      const failure: PiMessage = {
        role: 'assistant',
        content: [{type: 'text', text: ''}],
        stopReason: 'aborted',
      };
      session.onMessageStart(failure);
      await end(session, host, failure);
      assert.deepEqual(thread(fake), [['user_message', 'a question']]);
    });
  });
});
