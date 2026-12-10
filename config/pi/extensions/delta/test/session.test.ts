import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import {type DeltaSession, startDeltaSession} from '../session.ts';
import {
  contiguous,
  FAST_TIMING,
  type FakeDelta,
  journalLines,
  NO_CHECKOUT,
  newSession,
  privateSession,
  recordingHost,
  simpleRun,
  sleep,
  stateFile,
  testConfig,
  waitFor,
  withFake,
} from './helpers.ts';

const NO_PS = (() => {
  try {
    execFileSync('ps', ['-o', 'command=', '-p', String(process.pid)], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return false;
  } catch {
    return 'ps cannot run here';
  }
})();

describe('activation', () => {
  it('does nothing when disabled or ephemeral', async () => {
    await withFake(async (fake) => {
      const host = recordingHost();
      const base = {
        sessionId: 's',
        cwd: fake.root,
        host,
        timing: FAST_TIMING,
      };
      assert.equal(
        startDeltaSession({
          ...base,
          config: testConfig(fake, {enabled: false}),
          sessionFile: '/tmp/x.jsonl',
        }),
        undefined,
      );
      assert.equal(
        startDeltaSession({
          ...base,
          config: testConfig(fake),
          sessionFile: undefined,
        }),
        undefined,
      );
      assert.equal(existsSync(fake.stateDir), false);
      assert.deepEqual(fake.calls(), []);
      assert.deepEqual(host.notes, []);
    });
  });

  it('stays inactive when another live pi process owns the session', async () => {
    await withFake(async (fake, sessions) => {
      const first = privateSession(fake, sessions, {pid: process.pid});
      const second = privateSession(fake, sessions, {pid: 4_000_000});
      assert.equal(second.session.status().ownedElsewhere, true);
      assert.equal(second.session.status().ownerPid, process.pid);
      second.session.onAgentStart();
      assert.equal(second.session.status().queued, 0);
      assert.equal(second.session.pause().ok, false);
      assert.equal(first.session.status().ownedElsewhere, false);
    });
  });
});

describe('recording', () => {
  it('records a run with tools in a private thread', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({failFirst: {watch: 1}}); // the app cold-starting
      const {session, host} = privateSession(fake, sessions, {
        sessionName: 'My session',
      });
      host.idle = false;
      session.onAgentStart();
      session.onAgentStart(); // retry inside the same run: no new turn
      session.onMessageEnd({role: 'system', content: 'sys'});
      session.onMessageEnd({role: 'user', content: 'list files'});
      session.onMessageEnd({
        role: 'assistant',
        stopReason: 'toolUse',
        content: [
          {type: 'thinking', thinking: ''},
          {type: 'text', text: 'Listing.'},
          {
            type: 'toolCall',
            id: 'toolu_1',
            name: 'bash',
            arguments: {command: 'ls'},
          },
        ],
      });
      session.onToolStart({
        toolCallId: 'toolu_1',
        toolName: 'bash',
        args: {command: 'ls'},
      });
      session.onToolEnd({
        toolCallId: 'toolu_1',
        toolName: 'bash',
        result: {content: [{type: 'text', text: 'README'}]},
        isError: false,
      });
      session.onMessageEnd({
        role: 'toolResult',
        content: [{type: 'text', text: 'README'}],
      });
      session.onMessageEnd({
        role: 'assistant',
        stopReason: 'stop',
        content: [{type: 'text', text: 'There is a README.'}],
      });
      host.idle = true;
      session.onAgentSettled({aborted: false});

      await waitFor(
        () => (fake.producer('session-1')?.records.length ?? 0) >= 9,
        'records',
      );
      const records = fake.producer('session-1')?.records ?? [];
      assert.deepEqual(
        records.map((r) => [
          r.sequence,
          r.update.sessionUpdate,
          r.turnSequence,
          r.disposition,
        ]),
        [
          [1, 'session_info_update', undefined, 'recorded'],
          [2, 'state_update', 2, 'recorded'],
          [3, 'user_message', 2, 'recorded'],
          [4, 'agent_message', 2, 'recorded'],
          [5, 'tool_call_update', 2, 'recorded'],
          [6, 'tool_call_update', 2, 'recorded'],
          [7, 'tool_call_update', 2, 'recorded'],
          [8, 'agent_message', 2, 'recorded'],
          [9, 'state_update', 2, 'recorded'],
        ],
      );
      assert.deepEqual(records[5]?.update, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'toolu_1',
        status: 'in_progress',
      });
      assert.equal(
        (records[8]?.update as {stopReason?: string} | undefined)?.stopReason,
        'end_turn',
      );
      const create = fake
        .calls()
        .find((c) => c.includes('create') && c.includes('thread'));
      assert.ok(
        create?.includes('--organization') && create.includes('private'),
      );
      await waitFor(() => session.status().mount.state === 'mounted', 'mount');
      assert.equal(session.status().connection, 'connected');
      assert.equal(session.statusLine(), 'Δ●');
      assert.ok(host.statuses.includes('Δ●'));
      await waitFor(() => session.status().queued === 0, 'acks');
    });
  });

  it('closes an aborted run as cancelled and skips the empty aborted message', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      host.idle = false;
      session.onAgentStart();
      session.onMessageEnd({role: 'user', content: 'go'});
      session.onMessageEnd({
        role: 'assistant',
        stopReason: 'aborted',
        content: [],
      });
      host.idle = true;
      session.onAgentSettled({aborted: true});
      await waitFor(
        () => (fake.producer('session-1')?.records.length ?? 0) >= 4,
        'records',
      );
      const records = fake.producer('session-1')?.records ?? [];
      assert.deepEqual(
        records.map((r) => r.update.sessionUpdate),
        ['state_update', 'session_info_update', 'user_message', 'state_update'],
      );
      assert.equal(
        (records[1]?.update as {title?: string} | undefined)?.title,
        'go',
      );
      assert.equal(
        (records[3]?.update as {stopReason?: string} | undefined)?.stopReason,
        'cancelled',
      );
    });
  });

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

describe('durability', () => {
  it('never reassigns sequence numbers across a crash and restart', async () => {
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

  it('resends after the sender restarts, with no gaps', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({failFirst: {append: 1}, receiptDelayMs: 30});
      const {session, host} = privateSession(fake, sessions);
      for (let i = 0; i < 3; i++) simpleRun(session, host, `q${i}`, `a${i}`);
      await waitFor(
        () => (fake.producer('session-1')?.records.length ?? 0) >= 4,
        'some records',
      );
      // Kill the append child mid-stream.
      for (const pid of fake.state().pids.append) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
      for (let i = 3; i < 5; i++) simpleRun(session, host, `q${i}`, `a${i}`);
      await waitFor(() => session.status().queued === 0, 'drained', 15000);
      const records = fake.producer('session-1')?.records ?? [];
      assert.equal(records.length, 21);
      assert.ok(contiguous(records.map((r) => r.sequence)));
    });
  });

  it('tombstones a rejected record and keeps going', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({
        reject: [
          {
            sequence: 4,
            error: {
              code: 'invalid_record',
              reason: 'invalid_record',
              message: 'invalid recording: nope',
              retryable: false,
            },
          },
        ],
      });
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'one', 'two');
      simpleRun(session, host, 'three', 'four');
      await waitFor(() => session.status().queued === 0, 'drained');
      const records = fake.producer('session-1')?.records ?? [];
      assert.ok(contiguous(records.map((r) => r.sequence)));
      assert.equal(records[3]?.update.sessionUpdate, 'session_info_update');
      assert.equal(
        (records[3]?.update as {title?: string} | undefined)?.title,
        'one',
      );
      assert.equal(records.length, 9);
      const rejected = readFileSync(
        path.join(fake.stateDir, 'session-1.rejected.jsonl'),
        'utf8',
      );
      assert.match(rejected, /invalid recording: nope/);
      assert.ok(host.notes.some((n) => /rejected a record/.test(n.message)));
    });
  });

  it('stops sending when a turn start is rejected', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({
        reject: [
          {
            sequence: 1,
            error: {
              code: 'invalid_record',
              message: 'bad running',
              retryable: false,
            },
            times: 99,
          },
        ],
      });
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'one', 'two');
      await waitFor(
        () => session.status().connection === 'error',
        'error state',
      );
      assert.match(session.status().error?.message ?? '', /start of a turn/);
      assert.equal(fake.producer('session-1')?.records.length, 0);
    });
  });

  it('moves to a new generation on sequence_gap', async () => {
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

  it('moves to a new generation when local state was lost', async () => {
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
});

describe('modes, sharing and pausing', () => {
  it('journals without sending in manual mode, then drains on share', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host} = newSession(fake, {checkout: NO_CHECKOUT});
      sessions.push(session);
      await waitFor(() => session.status().mode === 'manual', 'mode');
      simpleRun(session, host, 'private work', 'done');
      await sleep(150);
      assert.equal(session.status().connection, 'manual');
      assert.equal(session.statusLine(), 'Δ○');
      assert.ok(!fake.calls().some((c) => c.includes('create')));
      assert.equal(journalLines(fake).length, 5);
      const result = await session.share({kind: 'organization'});
      assert.equal(result.ok, true, result.message);
      assert.equal(result.visibility, 'organization');
      assert.match(result.url ?? '', /delta\.dev\/join/);
      await waitFor(() => session.status().queued === 0, 'drained');
      assert.equal(fake.producer('session-1')?.records.length, 5);
      assert.ok(fake.calls().some((c) => c.includes('share')));
      assert.equal(session.status().mount.state, 'unavailable');
      // No checkout to mount is not news.
      assert.ok(!host.notes.some((n) => /file sync/.test(n.message)));
      // Shared by hand outside a repository: there is no repository setting
      // to mention. The symbol says the organization can see it.
      assert.equal(session.statusLine(), 'Δ◉');
      const invite = await session.share({
        kind: 'emails',
        emails: ['a@example.com'],
      });
      assert.equal(invite.ok, true);
      assert.equal(invite.message, 'Invited a@example.com.');
      // Delta exits 0 for these too; only its results say who was invited.
      const mixed = await session.share({
        kind: 'emails',
        emails: ['a@example.com', 'not-an-address', 'b@example.com'],
      });
      assert.equal(mixed.ok, true);
      assert.equal(
        mixed.message,
        "Invited b@example.com. Not invited: a@example.com (already invited); not-an-address (Email address must contain an '@' sign).",
      );
      const none = await session.share({
        kind: 'emails',
        emails: ['not-an-address'],
      });
      assert.equal(none.ok, false);
      assert.match(none.message, /^Not invited: not-an-address/);
      const unshare = await session.unshare();
      assert.equal(unshare.ok, true);
      assert.equal(unshare.visibility, 'private');
      assert.equal(session.statusLine(), 'Δ●');
      assert.equal(stateFile(fake).shared, true);
    });
  });

  it('creates a private thread when asked to, in an organization-mode checkout', async () => {
    await withFake(async (fake, sessions) => {
      mkdirSync(path.join(fake.root, '.delta'));
      writeFileSync(
        path.join(fake.root, '.delta', 'settings.json'),
        JSON.stringify({threads: {mode: 'organization'}}),
      );
      const {session} = privateSession(fake, sessions);
      await waitFor(() => session.status().mode === 'organization', 'mode');
      const result = await session.share({kind: 'private'});
      assert.equal(result.ok, true, result.message);
      const threadId = fake.threadOf('session-1') ?? '';
      assert.equal(fake.state().threads[threadId]?.visibility, 'private');
    });
  });

  it('pauses after the open turn settles and drains on resume', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      host.idle = false;
      session.onAgentStart();
      session.onMessageEnd({role: 'user', content: 'working'});
      const paused = session.pause();
      assert.equal(paused.ok, true);
      assert.equal(session.status().pausePending, true);
      session.onMessageEnd({
        role: 'assistant',
        stopReason: 'stop',
        content: [{type: 'text', text: 'done'}],
      });
      host.idle = true;
      session.onAgentSettled({aborted: false});
      await waitFor(() => session.status().connection === 'paused', 'paused');
      const sent = fake.producer('session-1')?.records ?? [];
      assert.equal(sent.at(-1)?.update.sessionUpdate, 'state_update');
      assert.equal(fake.producer('session-1')?.turn?.status, 'finished');
      simpleRun(session, host, 'while paused', 'queued');
      await sleep(150);
      assert.equal(fake.producer('session-1')?.records.length, sent.length);
      assert.equal(session.status().queued, 4);
      assert.equal(session.statusLine(), 'Δ‖4');
      assert.equal(session.resume().ok, true);
      await waitFor(() => session.status().queued === 0, 'drained');
      assert.equal(fake.producer('session-1')?.records.length, sent.length + 4);
      assert.equal(session.status().connection, 'connected');
    });
  });
});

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

describe('mounting', () => {
  it('reuses the worktree bound to the checkout instead of creating another', async () => {
    await withFake(async (fake, sessions) => {
      const first = privateSession(fake, sessions, {sessionId: 'a'});
      simpleRun(first.session, first.host, 'x', 'y');
      await waitFor(
        () => first.session.status().mount.state === 'mounted',
        'first mount',
      );
      const second = privateSession(fake, sessions, {sessionId: 'b'});
      simpleRun(second.session, second.host, 'x', 'y');
      await waitFor(
        () => second.session.status().mount.state === 'mounted',
        'second mount',
      );
      const creates = fake
        .calls()
        .filter((c) => c.includes('worktree') && c.includes('create'));
      assert.equal(creates.length, 1);
      assert.equal(fake.state().worktrees[0]?.attached.length, 2);
      assert.match(first.session.status().mount.reference ?? '', /^wt-2#/);
    });
  });

  it('carries on as a conversation-only thread when the mount fails', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({
        mountError: {
          code: 'worktree_conflict',
          message: 'checkout is already bound to another worktree',
          retryable: false,
        },
      });
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'x', 'y');
      await waitFor(
        () => session.status().mount.state === 'failed',
        'mount failed',
      );
      assert.match(session.status().mount.reason ?? '', /already bound/);
      await waitFor(() => session.status().queued === 0, 'drained');
      assert.equal(session.status().connection, 'connected');
      // Said in the footer, and once as a notice with the reason.
      assert.equal(session.statusLine(), 'Δ◐');
      const notices = host.notes.filter((n) =>
        /file sync is off/.test(n.message),
      );
      assert.equal(notices.length, 1);
      assert.match(notices[0]?.message ?? '', /already bound/);
    });
  });
});

describe('shutdown', () => {
  it('stops children, releases the lock and records no children', async () => {
    await withFake(async (fake) => {
      const {session, host} = privateSession(fake, []);
      simpleRun(session, host, 'x', 'y');
      await waitFor(
        () => session.status().mount.state === 'mounted',
        'mounted',
      );
      const pids = [...fake.state().pids.watch, ...fake.state().pids.mount];
      await session.shutdown();
      await sleep(100);
      for (const pid of pids) {
        assert.throws(() => process.kill(pid, 0), `child ${pid} still alive`);
      }
      assert.equal(
        existsSync(path.join(fake.stateDir, 'session-1.lock')),
        false,
      );
      assert.deepEqual(
        (stateFile(fake).owner as {children: unknown[]}).children,
        [],
      );
      assert.equal(host.statuses.at(-1), undefined);
      // Late calls after shutdown are harmless.
      session.onAgentStart();
      assert.deepEqual(
        readdirSync(fake.stateDir).filter((f) => f.endsWith('.tmp')),
        [],
      );
    });
  });

  it('kills a dead session’s leftover watch at the next start', {
    skip: NO_PS,
  }, async () => {
    await withFake(async (fake, sessions) => {
      // Looks like `delta --json thread watch T` to ps.
      const child = spawn(
        process.execPath,
        [
          '-e',
          'setTimeout(()=>{}, 30000)',
          '--',
          '--json',
          'thread',
          'watch',
          'T',
        ],
        {stdio: 'ignore', argv0: 'delta'},
      );
      const exited = new Promise((r) => child.on('exit', r));
      try {
        const old = newSession(fake, {sessionId: 'old', pid: 3_999_990});
        await waitFor(() => old.session.status().mode !== undefined, 'init');
        await old.session.shutdown();
        const statePath = path.join(fake.stateDir, 'old.json');
        const state = JSON.parse(readFileSync(statePath, 'utf8'));
        state.owner = {
          pid: 3_999_990,
          children: [{pid: child.pid, kind: 'watch', target: 'T'}],
        };
        writeFileSync(statePath, JSON.stringify(state));
        privateSession(fake, sessions, {sessionId: 'new'});
        await Promise.race([exited, sleep(3000)]);
        assert.equal(child.signalCode, 'SIGTERM');
        await waitFor(
          () =>
            (JSON.parse(readFileSync(statePath, 'utf8')).owner?.children ?? [])
              .length === 0,
          'old state cleaned',
        );
      } finally {
        child.kill('SIGKILL');
      }
    });
  });
});

describe('a computer without delta', () => {
  it('stays quiet: no notice, and the footer reads as not connected', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions, {
        config: testConfig(fake, {
          deltaBinary: path.join(fake.root, 'no-such-delta'),
        }),
      });
      simpleRun(session, host, 'hello', 'hi');
      await waitFor(
        () => session.status().connection === 'not_installed',
        'not installed',
      );
      assert.equal(session.statusLine(), 'Δ○');
      assert.deepEqual(host.notes, []);
      assert.match(session.status().error?.message ?? '', /Cannot run/);
      assert.ok(session.status().queued > 0, 'still journalled');
    });
  });
});

describe('the footer setting', () => {
  it('shows the state in words after the mark when set to words', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions, {
        config: testConfig(fake, {footer: 'words'}),
      });
      simpleRun(session, host, 'hello', 'hi');
      await waitFor(
        () =>
          session.status().connection === 'connected' &&
          session.status().queued === 0 &&
          session.status().mount.state === 'mounted',
        'synced',
      );
      assert.equal(session.statusLine(), 'Δ synced');
      session.pause();
      await waitFor(() => session.status().connection === 'paused', 'paused');
      simpleRun(session, host, 'more', 'ok');
      assert.match(session.statusLine() ?? '', /^Δ paused \(\d+ queued\)$/);
    });
  });
});

describe('unsharing says private only when Delta does (D1)', () => {
  async function uploaded(fake: FakeDelta, sessions: DeltaSession[]) {
    const result = privateSession(fake, sessions);
    const {session, host} = result;
    simpleRun(session, host, 'hello', 'hi');
    const threadId = () => session.status().threadId ?? '';
    await waitFor(
      () =>
        session.status().queued === 0 &&
        !!fake.state().threads[threadId()]?.url,
      'the first upload',
    );
    return {...result, threadId: threadId()};
  }

  /** Replaces the session's `thread status` with `fn` around the real one. */
  function wrapStatus(
    session: DeltaSession,
    fn: (real: () => Promise<unknown>, n: number) => Promise<unknown>,
  ): void {
    // biome-ignore lint/suspicious/noExplicitAny: replacing a CLI call
    const cli = (session as any).cli;
    const real = cli.threadStatus.bind(cli);
    let n = 0;
    cli.threadStatus = (...args: unknown[]) => fn(() => real(...args), ++n);
  }

  it('never says private again with the thread visible to the organization (R3-8)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, threadId} = await uploaded(fake, sessions);
      // Shared from elsewhere right after the session asked.
      wrapStatus(session, (real, n) => {
        if (n === 2) {
          fake.update((s) => {
            const t = s.threads[threadId];
            if (t) t.visibility = 'organization';
          });
        }
        return real();
      });
      const result = await session.unshare();
      assert.equal(result.ok, true, result.message);
      assert.match(result.message, /private again/);
      assert.equal(result.visibility, 'private');
    });
  });

  it('unshares an uploaded thread whose status gives no visibility (R3-8)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, threadId} = await uploaded(fake, sessions);
      fake.update((s) => {
        const t = s.threads[threadId];
        if (t) t.visibility = 'organization';
      });
      fake.script({noVisibility: true});
      const result = await session.unshare();
      assert.equal(result.ok, true, result.message);
      assert.equal(fake.calls().filter((c) => c.includes('unshare')).length, 1);
      assert.equal(fake.state().threads[threadId]?.visibility, 'private');
    });
  });

  it('does not say private when the read after unsharing fails', async () => {
    await withFake(async (fake, sessions) => {
      const {session, threadId} = await uploaded(fake, sessions);
      fake.update((s) => {
        const t = s.threads[threadId];
        if (t) t.visibility = 'organization';
      });
      wrapStatus(session, async (real) => {
        if (fake.calls().some((c) => c.includes('unshare'))) {
          return {
            ok: false,
            error: {code: 'failed', message: 'unreachable', retryable: true},
          };
        }
        return real();
      });
      const result = await session.unshare();
      assert.equal(result.ok, false);
      assert.match(result.message, /could not be asked to confirm/);
      assert.match(result.message, /\/delta unshare/);
    });
  });
});

describe('a thread shared from outside this session', () => {
  it('is really unshared by unshare, whatever the session remembers', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'hello', 'hi');
      await waitFor(
        () =>
          session.status().connection === 'connected' &&
          session.status().queued === 0,
        'synced',
      );
      const threadId = session.status().threadId ?? '';
      // As the Delta app or another session would.
      fake.update((s) => {
        const t = s.threads[threadId];
        if (t) t.visibility = 'organization';
      });
      const result = await session.unshare();
      assert.equal(result.ok, true);
      assert.ok(fake.calls().some((c) => c.includes('unshare')));
      assert.equal(fake.state().threads[threadId]?.visibility, 'private');
    });
  });
});
