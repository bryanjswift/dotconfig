// What a syncing session records in its thread (SPEC.md section 5), and what
// happens when Delta rejects one of the records.

import assert from 'node:assert/strict';
import {chmodSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import {
  contiguous,
  isIdle,
  privateSession,
  simpleRun,
  waitFor,
  withFake,
} from './helpers.ts';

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
});

describe('durability', () => {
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
});

describe('sequence and durability', () => {
  it('follows a replaced idle with a fresh one (R13)', async () => {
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

  it('stops when the fresh idle is rejected too (R13)', async () => {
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
});

describe('the sender (V6)', () => {
  it('a failure while replacing a rejected record is an error, and resume recovers', {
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
