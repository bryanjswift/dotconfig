// Other participants in the thread: their activity reaching the agent, and
// somebody taking over the turn (SPEC.md section 7).

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {
  allSent,
  journalLines,
  privateSession,
  records,
  simpleRun,
  sleep,
  stateFile,
  waitFor,
  withFake,
} from './helpers.ts';

describe('other participants', () => {
  it('adds remote activity to context once, across watch reconnects', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'start', 'ok');
      await waitFor(
        () => session.status().connection === 'connected',
        'connected',
      );
      const thread = session.status().threadId as string;
      fake.putItem(thread, {
        id: 'r1',
        kind: 'user_message',
        author: {user_id: 'u2', name: 'alice', actor_id: 'a2'},
        open: false,
        content: {text: 'please check the tests'},
      });
      fake.putItem(thread, {
        id: 'r2',
        kind: 'agent_thought',
        author: {name: 'Claude Code'},
        open: false,
        content: {text: 'hmm'},
      });
      fake.event(thread, {
        type: 'turn',
        state: 'idle',
        turn_id: null,
        user: null,
      });
      await waitFor(() => host.contexts.length === 1, 'first batch');
      const first = host.contexts[0];
      assert.equal(first?.delivery, 'append');
      assert.match(
        first?.batch.content ?? '',
        /alice \(message\):\nplease check the tests/,
      );
      assert.doesNotMatch(first?.batch.content ?? '', /hmm/);

      // Reconnect: the watch replays a full snapshot.
      for (const pid of fake.state().pids.watch) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
      await waitFor(
        () => fake.state().pids.watch.length >= 2,
        'watch restarted',
      );
      await sleep(300);
      assert.equal(host.contexts.length, 1, 'not repeated');

      // The item grows during a run. Nothing is steered into the run: the
      // new part is held, the user is told once, and it is appended when the
      // run settles.
      host.idle = false;
      session.onAgentStart();
      fake.appendItem(thread, 'r1', ' and the docs');
      fake.event(thread, {
        type: 'turn',
        state: 'idle',
        turn_id: null,
        user: null,
      });
      await waitFor(
        () => host.notes.some((n) => /when this run finishes/.test(n.message)),
        'held notice',
      );
      await sleep(300);
      assert.equal(host.contexts.length, 1, 'held during the run');
      assert.equal(
        host.notes.filter((n) => /when this run finishes/.test(n.message))
          .length,
        1,
      );
      host.idle = true;
      session.onAgentSettled({aborted: false});
      await waitFor(() => host.contexts.length === 2, 'second batch');
      const second = host.contexts[1];
      assert.equal(second?.delivery, 'append');
      assert.equal(second?.batch.entries[0]?.text, ' and the docs');
      await sleep(100);
      assert.equal(host.contexts.length, 2);
      await session.shutdown();
      const delivered = stateFile(fake).delivered as Record<
        string,
        {length: number}
      >;
      assert.equal(
        delivered.r1?.length,
        'please check the tests and the docs'.length,
      );
      assert.equal(delivered.r2, undefined);
    });
  });
});

describe('recording', () => {
  it('aborts on a superseded event for the open turn, once', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'first', 'answer');
      host.idle = false;
      session.onAgentStart();
      session.onMessageEnd({role: 'user', content: 'second'});
      const turn = session.status().openTurn?.sequence ?? -1;
      await waitFor(
        () => fake.producer('session-1')?.turn?.sequence === turn,
        'turn running',
      );
      fake.supersede('session-1', 2); // our own older turn: ignored
      await sleep(150);
      assert.equal(host.aborts, 0);
      fake.supersede('session-1', turn);
      await waitFor(() => host.aborts === 1, 'abort');
      assert.equal(session.status().openTurn?.superseded, true);
      const before =
        journalLines(fake).length +
        (fake.producer('session-1')?.records.length ?? 0);
      session.onMessageEnd({
        role: 'assistant',
        stopReason: 'aborted',
        content: [{type: 'text', text: 'late'}],
      });
      session.onToolStart({toolCallId: 't9', toolName: 'read', args: {}});
      host.idle = true;
      session.onAgentSettled({aborted: true});
      await sleep(150);
      const after =
        journalLines(fake).length +
        (fake.producer('session-1')?.records.length ?? 0);
      assert.equal(
        after,
        before,
        'nothing more journalled for a superseded turn',
      );
      assert.equal(session.status().openTurn, undefined);
      assert.equal(
        host.notes.filter((n) => /took over/.test(n.message)).length,
        1,
      );
    });
  });

  it('treats a fenced receipt for the open turn as a takeover', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      host.idle = false;
      session.onAgentStart();
      session.onMessageEnd({role: 'user', content: 'hi'});
      const turn = session.status().openTurn?.sequence ?? -1;
      await waitFor(
        () => fake.producer('session-1')?.turn?.sequence === turn,
        'turn',
      );
      // Taken over without the watch noticing.
      fake.update((s) => {
        const p = s.producers['pi|session-1'];
        if (p?.turn) p.turn.status = 'superseded';
      });
      session.onMessageEnd({
        role: 'assistant',
        stopReason: 'stop',
        content: [{type: 'text', text: 'x'}],
      });
      await waitFor(() => host.aborts === 1, 'abort');
      const last = fake.producer('session-1')?.records.at(-1);
      assert.equal(last?.disposition, 'fenced');
    });
  });
});

describe('sequence and durability', () => {
  it('a user message after a takeover carries the old turn (R14)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      host.idle = false;
      session.onAgentStart();
      session.onMessageEnd({role: 'user', content: 'first'});
      await waitFor(
        () => fake.producer('session-1')?.turn?.sequence === 1,
        'turn running',
      );
      fake.supersede('session-1', 1);
      await waitFor(() => host.aborts === 1, 'abort');
      session.onMessageEnd({role: 'user', content: 'queued steer'});
      host.idle = true;
      session.onAgentSettled({aborted: true});
      await waitFor(() => session.status().queued === 0, 'drained');
      const late = (fake.producer('session-1')?.records ?? []).find(
        (r) =>
          r.update.sessionUpdate === 'user_message' &&
          JSON.stringify(r.update).includes('queued steer'),
      );
      assert.ok(late, 'sent');
      assert.equal(late.turnSequence, 1);
      // Delta records a user message whatever turn it names (contract 3.2).
      assert.equal(late.disposition, 'recorded');
    });
  });
});

describe('a reply in flight when pi exited (part 1)', () => {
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
      await allSent(session);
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
