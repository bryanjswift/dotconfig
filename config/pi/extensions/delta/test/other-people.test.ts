// Other participants in the thread: their activity reaching the agent, and
// somebody taking over the turn (SPEC.md section 7).

import assert from 'node:assert/strict';
import path from 'node:path';
import {describe, it} from 'node:test';
import {context, gitCheckout, load, run, withAgentDir} from './entry-point.ts';
import {
  allSent,
  journalLines,
  privateSession,
  records,
  simpleRun,
  sleep,
  stateFile,
  text,
  turn,
  waitFor,
  withFake,
} from './helpers.ts';
import type {Switches} from './switches.ts';

describe('other people’s activity', () => {
  it('adds remote activity to context once, across watch reconnects (S7.1, S7.3, S7.5)', async () => {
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

describe('a teammate taking over the turn', () => {
  it('aborts on a superseded event for the open turn, once (S7.4)', async () => {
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

  it('treats a fenced receipt for the open turn as a takeover (S7.4)', async () => {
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

  it('a user message after a takeover carries the old turn (S5.1)', async () => {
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

  it('drops late output of a turn taken over while pi ran it, and says so (S7.4)', async () => {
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

const ALICE = {user_id: 'u2', name: 'alice', actor_id: 'a2'};

/** Someone else's message in the thread. */
const message = (id: string, text: string) => ({
  id,
  kind: 'user_message',
  author: ALICE,
  open: false,
  content: {text},
});

const idle = {type: 'turn', state: 'idle', turn_id: null, user: null};

/**
 * Someone else's message and their agent's reply arrive during a run, and
 * someone then takes the turn over, so that the session has seen both by
 * the time pi is told to stop. The run then settles, which is when activity
 * held during a run is handed to the agent. Returns what the session held
 * for the agent when pi was told to stop, and what it gave the agent.
 */
async function activityInARun(setting: 'context' | 'off') {
  let pending = -1;
  let given: string[] = [];
  await withFake(async (fake, sessions) => {
    const {session, host} = privateSession(fake, sessions, {
      config: {remoteActivity: setting},
    });
    host.idle = false;
    session.onAgentStart();
    session.onMessageEnd({role: 'user', content: 'a prompt'});
    await waitFor(() => turn(fake)?.status === 'running', 'the turn');
    const thread = fake.threadOf('session-1') as string;
    fake.putItem(thread, message('r1', 'a message from alice'));
    fake.putItem(thread, {
      id: 'r2',
      kind: 'agent_message',
      author: {name: 'Claude Code', actor_id: 'a3'},
      open: false,
      content: {text: 'a reply from alice’s agent'},
    });
    fake.teammateTurn(thread, 'running');
    await waitFor(() => host.aborts === 1, 'pi stopped');
    pending = session.status().pendingRemoteItems;
    host.idle = true;
    session.onAgentSettled({aborted: true});
    given = host.contexts.map((c) => c.batch.content);
  });
  return {pending, given: given.join('\n')};
}

/**
 * A run's prompt and answer are recorded with the stand-in's `switches`,
 * then someone else writes in the thread and it goes idle, when the
 * session hands the agent everything it then holds. What it has given the
 * agent by the time that message is among it.
 */
async function givenAfterOwnRun(switches: Switches): Promise<string> {
  let given = '';
  await withFake(async (fake, sessions) => {
    fake.script(switches);
    const {session, host} = privateSession(fake, sessions);
    simpleRun(session, host, 'my own prompt', 'my own answer');
    await allSent(session);
    const thread = session.status().threadId as string;
    fake.putItem(thread, message('r1', 'from alice'));
    fake.event(thread, idle);
    await waitFor(
      () => host.contexts.some((c) => /from alice/.test(c.batch.content)),
      'alice’s message',
    );
    given = host.contexts.map((c) => c.batch.content).join('\n');
  });
  return given;
}

describe('others’ activity reaching pi', () => {
  it('never starts a run with it, whether pi is idle or running one (S7.2)', () =>
    withFake((fake) =>
      withAgentDir(fake, {}, async () => {
        const root = gitCheckout(path.join(fake.root, 'checkout'));
        const loaded = load();
        const ctx = context(fake, 'sess-72', root);
        try {
          await loaded.fire('session_start', {reason: 'startup'}, ctx);
          await run(loaded, ctx, 'a first prompt', 'an answer');
          await waitFor(() => !!fake.threadOf('sess-72'), 'the thread');
          const thread = fake.threadOf('sess-72') as string;
          const activity = () =>
            loaded.sent.filter(
              (s) => s.message.customType === 'delta-activity',
            );

          const delivered = (said: string) =>
            text(activity().map((s) => s.message.content)).includes(said);

          // pi idle: the activity reaches pi (the control).
          fake.putItem(thread, message('r1', 'while pi is idle'));
          fake.event(thread, idle);
          await waitFor(() => delivered('while pi is idle'), 'the first');

          // pi running: held, then handed over when the run settles.
          ctx.idle = false;
          await loaded.fire('agent_start', {}, ctx);
          await loaded.fire(
            'message_end',
            {message: {role: 'user', content: 'a prompt'}},
            ctx,
          );
          fake.putItem(thread, message('r2', 'while pi runs'));
          fake.event(thread, idle);
          await waitFor(
            () => ctx.notes.some((n) => /when this run finishes/.test(n)),
            'the activity held',
          );
          ctx.idle = true;
          await loaded.fire('agent_settled', {aborted: false}, ctx);
          await waitFor(() => delivered('while pi runs'), 'the second');

          // Each was handed over as a message pi adds to its transcript and
          // context, with no options: none that starts or follows a run.
          for (const {options} of activity()) {
            assert.equal(options, undefined, text(activity()));
          }
          for (const {options} of loaded.sent) {
            const o = options as
              | {triggerTurn?: boolean; deliverAs?: string}
              | undefined;
            assert.notEqual(o?.triggerTurn, true, text(loaded.sent));
            assert.notEqual(o?.deliverAs, 'followUp', text(loaded.sent));
          }
          assert.deepEqual(loaded.userMessages, []);
          // The control: the stub records a user message when one is sent.
          loaded.pi.sendUserMessage('a control');
          assert.deepEqual(loaded.userMessages, ['a control']);
        } finally {
          await loaded.fire('session_shutdown', {reason: 'quit'}, ctx);
        }
      }),
    ));

  it('keeps it all out of the agent’s context with remoteActivity off (S7.6)', async () => {
    const on = await activityInARun('context');
    assert.equal(on.pending, 2, 'the control: both held for the agent');
    assert.match(on.given, /a message from alice/);
    assert.match(on.given, /a reply from alice’s agent/);
    const off = await activityInARun('off');
    assert.equal(off.pending, 0);
    assert.equal(off.given, '');
  });

  it('never gives the session its own records back as others’ activity (S7.7)', async () => {
    // The control, through the same path: were the session's own watch
    // shown its records, it would hand them to the agent as others'.
    const shown = await givenAfterOwnRun({
      recordsAsItems: true,
      ownRecordsShown: true,
    });
    assert.match(shown, /my own prompt/);
    assert.match(shown, /my own answer/);
    // As Delta does: shown to every watch but the session's own.
    const hidden = await givenAfterOwnRun({recordsAsItems: true});
    assert.match(hidden, /from alice/);
    assert.doesNotMatch(hidden, /my own/);
  });
});
