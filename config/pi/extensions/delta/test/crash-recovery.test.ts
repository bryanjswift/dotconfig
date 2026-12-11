// Opening a session again after pi was killed, and continuing in a new
// thread when local state and Delta can't be made to agree (SPEC.md sections
// 6.3 and 6.7).

import assert from 'node:assert/strict';
import {appendFileSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import {
  connected,
  contiguous,
  crash,
  inside,
  isIdle,
  newSession,
  privateSession,
  REPO_CHECKOUT,
  simpleRun,
  sleep,
  text,
  turn,
  waitFor,
  withFake,
} from './helpers.ts';

describe('after a crash or lost state', () => {
  it('never reassigns sequence numbers across a crash and restart (S6.3)', async () => {
    await withFake(async (fake, sessions) => {
      // Manual mode: journal without sending.
      const a = newSession(fake, {pid: 3_999_998});
      a.host.idle = false;
      a.session.onAgentStart();
      a.session.onMessageEnd({role: 'user', content: 'before the crash'});
      a.session.onMessageEnd({
        role: 'assistant',
        stopReason: 'stop',
        content: [{type: 'text', text: 'partial'}],
      });
      // Crash: no settle, no shutdown. The lock holds a dead PID.
      const b = newSession(fake, {pid: 3_999_997});
      sessions.push(b.session);
      simpleRun(b.session, b.host, 'after', 'ok');
      const shared = await b.session.share({kind: 'private'});
      assert.equal(shared.ok, true, shared.message);
      await waitFor(() => b.session.status().queued === 0, 'drained');
      const records = fake.producer('session-1')?.records ?? [];
      assert.ok(contiguous(records.map((r) => r.sequence)));
      assert.ok(records.every((r) => r.disposition === 'recorded'));
      assert.deepEqual(
        records.map((r) => [
          r.update.sessionUpdate,
          (r.update as {stopReason?: string}).stopReason,
        ]),
        [
          ['state_update', undefined],
          ['session_info_update', undefined],
          ['user_message', undefined],
          ['agent_message', undefined],
          ['state_update', 'cancelled'], // closed after the crash
          ['state_update', undefined],
          ['user_message', undefined],
          ['agent_message', undefined],
          ['state_update', 'end_turn'],
        ],
      );
      await a.session.shutdown();
    });
  });

  it('moves to a new generation on sequence_gap (S6.7)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({gapAt: 3});
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'hello', 'world');
      await waitFor(
        () => (fake.producer('session-1.g1')?.records.length ?? 0) >= 5,
        'new generation',
        10000,
      );
      await waitFor(() => session.status().queued === 0, 'drained');
      const status = session.status();
      assert.equal(status.generation, 1);
      assert.equal(status.externalId, 'session-1.g1');
      assert.notEqual(status.threadId, fake.threadOf('session-1'));
      const records = fake.producer('session-1.g1')?.records ?? [];
      assert.ok(contiguous(records.map((r) => r.sequence)));
      // The title, then the closed turn re-started so its output is kept.
      assert.deepEqual(
        records.map((r) => [r.update.sessionUpdate, r.turnSequence]),
        [
          ['session_info_update', undefined],
          ['state_update', 2],
          ['user_message', 2],
          ['agent_message', 2],
          ['state_update', 2],
        ],
      );
      assert.ok(records.every((r) => r.disposition === 'recorded'));
      assert.ok(host.notes.some((n) => /new thread/.test(n.message)));
    });
  });

  it('moves to a new generation when local state was lost (S6.7)', async () => {
    await withFake(async (fake, sessions) => {
      const old = fake.seedProducer('session-1', 12);
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'hi', 'there');
      await waitFor(
        () =>
          session.status().queued === 0 &&
          session.status().connection === 'connected',
        'drained',
      );
      assert.equal(session.status().externalId, 'session-1.g1');
      assert.notEqual(session.status().threadId, old);
      assert.equal(fake.producer('session-1')?.records.length, 0);
      assert.ok(
        contiguous(
          (fake.producer('session-1.g1')?.records ?? []).map((r) => r.sequence),
        ),
      );
    });
  });

  it('starts a new generation when the server is ahead of what was sent (S6.7)', async () => {
    await withFake(async (fake, sessions) => {
      fake.seedProducer('session-1', 4);
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'fresh', 'prompt');
      await waitFor(
        () =>
          session.status().queued === 0 &&
          session.status().connection === 'connected',
        'drained',
      );
      assert.equal(session.status().externalId, 'session-1.g1');
      assert.equal(fake.producer('session-1')?.records.length, 0);
      const records = fake.producer('session-1.g1')?.records ?? [];
      assert.ok(records.some((r) => r.update.sessionUpdate === 'user_message'));
      assert.ok(records.every((r) => r.disposition === 'recorded'));
    });
  });

  it('a hole in the journal moves to a new generation (S6.7)', async () => {
    await withFake(async (fake, sessions) => {
      // Journal five records without sending (no checkout: manual).
      const a = newSession(fake, {pid: 3_999_970});
      simpleRun(a.session, a.host, 'kept', 'records');
      await sleep(100);
      await a.session.shutdown();
      const file = path.join(fake.stateDir, 'session-1.journal.jsonl');
      const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
      assert.equal(lines.length, 5);
      writeFileSync(
        file,
        `${[...lines.slice(0, 2), ...lines.slice(3)].join('\n')}\n`,
      );
      const {session, host} = privateSession(fake, sessions);
      await waitFor(
        () =>
          session.status().connection === 'connected' &&
          session.status().queued === 0,
        'drained',
      );
      assert.equal(session.status().generation, 1);
      const records = fake.producer('session-1.g1')?.records ?? [];
      assert.ok(contiguous(records.map((r) => r.sequence)));
      assert.ok(records.length >= 4);
      assert.equal(
        host.notes.filter((n) => /missing from its journal/.test(n.message))
          .length,
        1,
      );
    });
  });

  it('closes a turn whose start was journalled but not saved (S6.3)', async () => {
    await withFake(async (fake, sessions) => {
      const a = newSession(fake, {pid: 3_999_960});
      a.host.idle = false;
      a.session.onAgentStart();
      a.session.onMessageEnd({role: 'user', content: 'cut short'});
      await sleep(100);
      // Crash before the state file recorded the open turn.
      const statePath = path.join(fake.stateDir, 'session-1.json');
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      delete state.openTurn;
      writeFileSync(statePath, JSON.stringify(state));
      const {session} = privateSession(fake, sessions);
      await waitFor(() => session.status().queued === 0, 'drained');
      const records = fake.producer('session-1')?.records ?? [];
      assert.ok(isIdle(records.at(-1)), 'turn closed');
      assert.equal(fake.producer('session-1')?.turn?.status, 'finished');
      await a.session.shutdown();
    });
  });
});

describe('a crash inside recovery keeps the session in its thread', () => {
  it('survives a crash between the journal rewrite and the state save (S6.3)', async () => {
    await withFake(async (fake, sessions) => {
      const {session: initial} = privateSession(fake, sessions);
      await connected(initial);
      initial.onAgentStart();
      await waitFor(
        () => inside(initial).store.drained && turn(fake)?.status === 'running',
        'turn started',
      );
      const oldThread = initial.status().threadId;
      const oldTurn = turn(fake)?.sequence as number;
      await initial.shutdown();
      const statePath = path.join(fake.stateDir, 'session-1.json');
      const journalPath = path.join(fake.stateDir, 'session-1.journal.jsonl');
      const assigned = JSON.parse(readFileSync(statePath, 'utf8')).nextSequence;
      // A partial journalled, never handed, then pi killed.
      appendFileSync(
        journalPath,
        `${JSON.stringify({
          schemaVersion: 1,
          sequence: assigned,
          turnSequence: oldTurn,
          update: {
            sessionUpdate: 'agent_message',
            messageId: 'pi-m99',
            content: [{type: 'text', text: 'never handed'}],
          },
          partial: true,
        })}\n`,
      );
      fake.supersede('session-1', oldTurn);
      const second = newSession(fake, {
        checkout: REPO_CHECKOUT(fake.root),
        pid: 3_999_970,
      }).session;
      const store = inside(second).store;
      const rewrite = store.rewriteTail.bind(store);
      const save = store.saveState.bind(store);
      let before: string | undefined;
      let died = false;
      store.rewriteTail = (...args: unknown[]) => {
        before = readFileSync(journalPath, 'utf8');
        try {
          return rewrite(...args);
        } finally {
          before = undefined;
        }
      };
      store.saveState = () => {
        // The journal has been replaced, its state not saved yet: die.
        if (
          before !== undefined &&
          readFileSync(journalPath, 'utf8') !== before
        ) {
          died = true;
          crash(fake, second);
          throw new Error('simulated crash just after the journal rename');
        }
        return save();
      };
      await waitFor(() => died, 'the crash after the rename');
      await second.shutdown();
      const {session: third} = privateSession(fake, sessions);
      assert.equal(await third.connect(), true);
      assert.equal(third.status().generation, 0);
      assert.equal(third.status().threadId, oldThread);
      assert.ok(
        third.status().connection !== 'error',
        JSON.stringify(third.status().error),
      );
    });
  });
});

describe('the lost-state check', () => {
  it('is made from the watch when thread status fails (S6.7)', async () => {
    await withFake(async (fake, sessions) => {
      fake.seedProducer('session-1', 4);
      fake.script({failFirst: {status: 3}});
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'fresh prompt', 'fresh answer');
      await waitFor(
        () =>
          session.status().generation === 1 &&
          session.status().connection === 'connected' &&
          session.status().queued === 0,
        'drained in a new generation',
      );
      assert.equal(fake.producer('session-1')?.nextSequence, 4, 'untouched');
      const records = fake.producer('session-1.g1')?.records ?? [];
      assert.ok(records.some((r) => text(r).includes('fresh prompt')));
      assert.ok(records.every((r) => r.disposition === 'recorded'));
    });
  });
});

describe('message IDs in a new thread', () => {
  it('are never reused in a thread after a new generation (S6.7)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({gapAt: 11});
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'one', 'a');
      simpleRun(session, host, 'two', 'b');
      simpleRun(session, host, 'three', 'c');
      await waitFor(
        () =>
          session.status().generation === 1 && session.status().queued === 0,
        'new generation drained',
      );
      simpleRun(session, host, 'four', 'd');
      simpleRun(session, host, 'five', 'e');
      await waitFor(() => session.status().queued === 0, 'drained');
      const ids = (fake.producer('session-1.g1')?.records ?? [])
        .map((r) => (r.update as {messageId?: string}).messageId)
        .filter((id): id is string => id !== undefined);
      assert.ok(ids.length >= 6, text(ids));
      assert.equal(new Set(ids).size, ids.length, text(ids));
    });
  });
});
