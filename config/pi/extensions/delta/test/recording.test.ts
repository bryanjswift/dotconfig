// What a syncing session records in its thread (SPEC.md section 5), and what
// happens when Delta rejects one of the records.

import assert from 'node:assert/strict';
import {chmodSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import {
  context,
  gitCheckout,
  load,
  statusShows,
  withAgentDir,
} from './entry-point.ts';
import {
  contiguous,
  type FakeDelta,
  isIdle,
  privateSession,
  simpleRun,
  text,
  waitFor,
  withFake,
} from './helpers.ts';

describe('what is recorded', () => {
  it('records a run with tools in a private thread (S5.1)', async () => {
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

  it('closes an aborted run as cancelled and skips the empty aborted message (S5.1)', async () => {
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
});

describe('a record Delta rejects', () => {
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

  it('stops sending when a turn start is rejected (S6.2)', async () => {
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

  it('follows a replaced idle with a fresh one', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({
        reject: [
          {
            sequence: 5,
            error: {
              code: 'invalid_record',
              message: 'bad idle',
              retryable: false,
            },
          },
        ],
      });
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'one', 'two');
      await waitFor(
        () => (fake.producer('session-1')?.records.length ?? 0) >= 6,
        'six records',
      );
      const records = fake.producer('session-1')?.records ?? [];
      assert.equal(records[4]?.update.sessionUpdate, 'session_info_update');
      assert.ok(isIdle(records[5]));
      assert.equal(records[5]?.turnSequence, 1);
      assert.equal(fake.producer('session-1')?.turn?.status, 'finished');
      assert.notEqual(session.status().connection, 'error');
    });
  });

  it('stops when the fresh idle is rejected too (S6.2)', async () => {
    await withFake(async (fake, sessions) => {
      const bad = {
        code: 'invalid_record',
        message: 'bad idle',
        retryable: false,
      };
      fake.script({
        reject: [
          {sequence: 5, error: bad},
          {sequence: 6, error: bad},
        ],
      });
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'one', 'two');
      await waitFor(() => session.status().connection === 'error', 'error');
    });
  });

  it('a failure while replacing a rejected record is an error, and resume recovers (S6.9, S9.4)', {
    skip: process.getuid?.() === 0 ? 'root ignores file modes' : false,
  }, async () => {
    await withFake(async (fake, sessions) => {
      const bad = {code: 'invalid_record', message: 'bad', retryable: false};
      fake.script({
        receiptDelayMs: 150,
        reject: [{sequence: 5, error: bad, times: 2}],
      });
      const {session, host} = privateSession(fake, sessions);
      await waitFor(() => session.status().mode === 'private', 'mode');
      simpleRun(session, host, 'one', 'two');
      const file = path.join(fake.stateDir, 'session-1.journal.jsonl');
      chmodSync(file, 0o444);
      try {
        await waitFor(() => session.status().connection === 'error', 'error');
        assert.equal(session.statusLine(), 'Δ!');
        assert.match(session.status().error?.message ?? '', /record 5/);
      } finally {
        chmodSync(file, 0o644);
      }
      assert.equal(session.resume().ok, true);
      await waitFor(
        () =>
          session.status().connection === 'connected' &&
          session.status().queued === 0,
        'reconnected and drained',
      );
      const p = fake.producer('session-1');
      assert.equal(p?.turn?.status, 'finished');
      assert.ok(isIdle(p?.records.at(-1)));
    });
  });
});

describe('what else is sent', () => {
  it('sends nothing of pi’s settings, credentials or environment, nor files outside the checkout (S5.7)', () =>
    withFake(async (fake) => {
      // Made-up values, planted where each could be picked up.
      const planted = {
        env: 'planted-env-5f7c',
        key: 'planted-key-5f7c',
        settings: 'planted-settings-5f7c',
        auth: 'planted-auth-5f7c',
        deltaJson: 'planted-delta-json-5f7c',
        outside: 'planted-outside-5f7c',
      };
      const root = gitCheckout(path.join(fake.root, 'checkout'));
      const outside = path.join(fake.root, 'outside');
      mkdirSync(outside);
      writeFileSync(path.join(outside, 'notes.txt'), planted.outside);
      const was = {
        env: process.env.PI_DELTA_TEST_PLANTED,
        key: process.env.PI_DELTA_TEST_PLANTED_API_KEY,
      };
      process.env.PI_DELTA_TEST_PLANTED = planted.env;
      process.env.PI_DELTA_TEST_PLANTED_API_KEY = planted.key;
      try {
        await withAgentDir(
          fake,
          {note: planted.deltaJson},
          async (agentDir) => {
            writeFileSync(
              path.join(agentDir, 'settings.json'),
              JSON.stringify({defaultModel: planted.settings}),
            );
            writeFileSync(
              path.join(agentDir, 'auth.json'),
              JSON.stringify({example: {type: 'api_key', key: planted.auth}}),
            );
            await editingRun(fake, root);
          },
        );
      } finally {
        for (const [name, value] of [
          ['PI_DELTA_TEST_PLANTED', was.env],
          ['PI_DELTA_TEST_PLANTED_API_KEY', was.key],
        ] as const) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }

      // Everything the stand-in was given: each command's arguments, and
      // each line written to `thread append`, which it keeps as a record.
      const calls = fake.calls();
      const records = Object.values(fake.state().producers).flatMap(
        (p) => p.records,
      );
      assert.ok(contiguous(records.map((r) => r.sequence)), 'every line kept');
      const given = `${text(calls)}\n${text(records)}`;
      // The control: what the session did send is there to be found.
      assert.match(given, /the prompt 5f7c/);
      assert.ok(captured(calls, 'start') && captured(calls, 'stop'));
      const mount = calls.find((c) => c.includes('mount'));
      assert.ok(mount?.includes(root), text(mount));
      for (const value of Object.values(planted)) {
        assert.ok(!given.includes(value), `${value} was sent`);
      }
      // No argument that is a path names a place outside the checkout, once
      // `..` is resolved (a relative one from the checkout, where `delta`
      // runs). Taken as a path: an absolute one, one that starts with a dot,
      // and any other that has a separator in it.
      const paths = (a: string) =>
        path.isAbsolute(a) || a.startsWith('.') || a.includes(path.sep);
      for (const arg of calls.flat().filter(paths)) {
        const at = path.resolve(root, arg);
        assert.ok(at === root || at.startsWith(`${root}${path.sep}`), arg);
      }
    }));
});

/** Whether the stand-in was asked to `thread capture` `action`. */
function captured(calls: string[][], action: string): boolean {
  return calls.some((c) => c.includes('capture') && c.includes(action));
}

/**
 * One run through the extension's entry point in the checkout at `root`,
 * once its files sync, that writes a file with an attributed tool call,
 * then pi quits once the stand-in has the run's end and the call's capture.
 */
async function editingRun(fake: FakeDelta, root: string): Promise<void> {
  const loaded = load();
  const ctx = context(fake, 'sess-57', root);
  const input = {path: 'a.txt', content: 'edited'};
  try {
    await loaded.fire('session_start', {reason: 'startup'}, ctx);
    ctx.idle = false;
    await loaded.fire('agent_start', {}, ctx);
    await loaded.fire(
      'message_end',
      {message: {role: 'user', content: 'the prompt 5f7c'}},
      ctx,
    );
    await statusShows(loaded, ctx, /Edit attribution: on/);
    await loaded.fire(
      'message_end',
      {
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: [
            {type: 'toolCall', id: 'c1', name: 'write', arguments: input},
          ],
        },
      },
      ctx,
    );
    const call = {toolCallId: 'c1', toolName: 'write'};
    await loaded.fire('tool_call', {...call, input}, ctx);
    await loaded.fire('tool_execution_start', {...call, args: input}, ctx);
    await loaded.fire(
      'tool_execution_end',
      {
        ...call,
        result: {content: [{type: 'text', text: 'wrote a.txt'}]},
        isError: false,
      },
      ctx,
    );
    await loaded.fire(
      'message_end',
      {
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: [{type: 'text', text: 'done'}],
        },
      },
      ctx,
    );
    ctx.idle = true;
    await loaded.fire('agent_settled', {aborted: false}, ctx);
    await waitFor(
      () =>
        isIdle(fake.producer('sess-57')?.records.at(-1)) &&
        captured(fake.calls(), 'stop'),
      'the run’s end and the capture’s',
    );
  } finally {
    await loaded.fire('session_shutdown', {reason: 'quit'}, ctx);
  }
}
