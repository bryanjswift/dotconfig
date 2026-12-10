// Recovery after Delta refused records, or may have: what was refused is
// recorded again, once, without taking over a teammate's turn, across a
// crash at any step, and without acting on a stale view of the thread.
import assert from 'node:assert/strict';
import {appendFileSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import {type DeltaSession, realProcessOps} from '../session.ts';
import {isDeltaChild, type ProcessOps} from '../store.ts';
import {
  type FakeDelta,
  newSession,
  privateSession,
  REPO_CHECKOUT,
  type RecordingHost,
  simpleRun,
  sleep,
  stateFile,
  waitFor,
  withFake,
} from './helpers.ts';

// biome-ignore lint/suspicious/noExplicitAny: reaching into the controller
type Internals = any;

const inside = (session: DeltaSession): Internals => session;

const answer = (text: string) => ({
  role: 'assistant',
  stopReason: 'stop',
  content: [{type: 'text', text}],
});

function turn(fake: FakeDelta) {
  return fake.producer('session-1')?.turn;
}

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

/** What the thread shows: message text, or a tool call's ID and status. */
function shown(fake: FakeDelta): string[] {
  return fake
    .shown()
    .map((i) =>
      i.kind === 'tool_call' ? `${i.id}:${i.status}` : (i.text ?? ''),
    );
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

/** pi is killed: nothing more is written or sent, and its children die. */
function crash(fake: FakeDelta, session: DeltaSession): void {
  const s = inside(session);
  s.store.freeze();
  s.journalBroken = true;
  s.markStopped();
  void s.sender?.stop(0);
  void s.watch?.stop(0);
  void s.mount?.stop();
  fake.killLiveChildren();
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

describe('recording again what Delta refused or may have refused (A1)', () => {
  it('records a reply whose fenced receipt was lost (R3-2)', async () => {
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

  it('shows nothing twice when what was sent again was stored', async () => {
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

  it('drops an update to a tool call Delta already has, and stops there', async () => {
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

describe('a refusal leads to recording again only on a fresh view (A2)', () => {
  it('does not take over a teammate the watch has not reported yet (R3-1)', async () => {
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

describe('a refusal is kept until its mark is on disk (A3)', () => {
  it('is not acknowledged while the mark cannot be written (R3-3)', async () => {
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

  it('records the refusal after a restart when the mark never got written', async () => {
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

describe('a crash inside recovery keeps the session in its thread (A4)', () => {
  it('survives a crash between the journal rewrite and the state save (R3-4)', async () => {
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

describe('turns an earlier pi left unsent wait for a teammate (A5)', () => {
  it('sends them only once nobody else is running a turn', async () => {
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

describe('a thread append left by a killed pi (A6)', () => {
  it('is recorded among the session’s children', async () => {
    await withFake(async (fake, sessions) => {
      const {session} = privateSession(fake, sessions);
      await connected(session);
      const pid = inside(session).sender.pid as number;
      await waitFor(
        () =>
          (
            (stateFile(fake).owner as {children: {pid: number; kind: string}[]})
              ?.children ?? []
          ).some((c) => c.pid === pid && c.kind === 'append'),
        'the append child recorded',
      );
    });
  });

  it('is recognised by its command line', () => {
    const child = {pid: 1, kind: 'append', target: 'thread-1'} as const;
    assert.ok(
      isDeltaChild(
        '/bin/delta --json thread append --source pi --external-id s --acknowledge server thread-1',
        '/bin/delta',
        child as never,
      ),
    );
    assert.ok(
      !isDeltaChild(
        '/bin/delta --json thread watch thread-1 --source pi',
        '/bin/delta',
        child as never,
      ),
    );
  });

  it('is stopped before the session connects again', async () => {
    await withFake(async (fake, sessions) => {
      const a = newSession(fake, {
        checkout: REPO_CHECKOUT(fake.root),
        pid: 3_999_990,
      });
      await connected(a.session);
      await a.session.shutdown();
      // The state an earlier process left: its append child still running.
      const statePath = path.join(fake.stateDir, 'session-1.json');
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      state.owner = {
        pid: 3_999_990,
        children: [{pid: 4_000_001, kind: 'append', target: state.threadId}],
      };
      writeFileSync(statePath, JSON.stringify(state));
      const alive = new Set([4_000_001]);
      let callsAtKill = -1;
      const ops: ProcessOps = {
        isAlive: (pid) => alive.has(pid) || realProcessOps.isAlive(pid),
        startTime: realProcessOps.startTime,
        commandLine: async (pid) => {
          if (pid !== 4_000_001) return realProcessOps.commandLine(pid);
          await sleep(300);
          return `${fake.binary} --json thread append --source pi --external-id session-1 --acknowledge server ${state.threadId}`;
        },
        kill: (pid, signal) => {
          if (pid !== 4_000_001) return realProcessOps.kill(pid, signal);
          callsAtKill = fake.calls().length;
          alive.delete(pid);
        },
      };
      const {session} = privateSession(fake, sessions, {processOps: ops});
      simpleRun(session, recordingHostOf(session), 'q', 'a');
      await drained(session);
      assert.ok(callsAtKill >= 0, 'the orphan was stopped');
      const before = fake.calls().slice(0, callsAtKill);
      const after = fake.calls();
      const firstWatch = after.findIndex((c) => c.includes('watch'));
      const watchesBefore = before.filter((c) => c.includes('watch')).length;
      // One watch from the earlier process, none yet from this one.
      assert.equal(watchesBefore, 1, JSON.stringify(after));
      assert.ok(firstWatch >= 0);
    });
  });
});

function recordingHostOf(session: DeltaSession): RecordingHost {
  return inside(session).host;
}
