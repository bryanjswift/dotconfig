// Session-level tests for the second fix list. Each test names its item
// (L1–L4, V1–V8).
import assert from 'node:assert/strict';
import {appendFileSync, chmodSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import {
  contiguous,
  FAST_TIMING,
  NO_CHECKOUT,
  newSession,
  privateSession,
  REPO_CHECKOUT,
  repoSettings,
  simpleRun,
  sleep,
  stateFile,
  waitFor,
  withFake,
} from './helpers.ts';

function isIdle(r: {update: unknown} | undefined): boolean {
  const u = r?.update as {sessionUpdate?: string; state?: string} | undefined;
  return u?.sessionUpdate === 'state_update' && u.state === 'idle';
}

const text = (r: unknown) => JSON.stringify(r);

describe('pause (V2)', () => {
  it('holds back what was said after pausing across a new generation (V2a)', async () => {
    await withFake(async (fake, sessions) => {
      const first = privateSession(fake, sessions);
      simpleRun(first.session, first.host, 'r1', 'a1');
      simpleRun(first.session, first.host, 'r2', 'a2');
      await waitFor(() => first.session.status().queued === 0, 'drained');
      await first.session.shutdown();
      // Delta is ahead of this state, so connecting starts a new generation.
      fake.update((s) => {
        const p = s.producers['pi|session-1'];
        if (p) p.nextSequence = 20;
      });
      fake.script({delays: {'thread status': 400}});
      const {session, host} = privateSession(fake, sessions);
      await waitFor(() => session.status().mode === 'private', 'mode');
      session.onSessionName('Renamed before pause');
      assert.equal(session.pause().ok, true);
      await sleep(50);
      simpleRun(session, host, 'SECRET AFTER PAUSE', 'SECRET REPLY');
      await waitFor(
        () => session.status().connection === 'paused',
        'paused',
        10_000,
      );
      await sleep(300);
      assert.equal(session.status().generation, 1);
      const sent = fake.producer('session-1.g1')?.records ?? [];
      assert.ok(sent.length > 0, 'what came before the pause was sent');
      assert.ok(!sent.some((r) => text(r).includes('SECRET')), text(sent));
      // Resume sends it, in order.
      assert.equal(session.resume().ok, true);
      await waitFor(() => session.status().queued === 0, 'drained');
      const all = fake.producer('session-1.g1')?.records ?? [];
      assert.ok(all.some((r) => text(r).includes('SECRET AFTER PAUSE')));
      assert.ok(contiguous(all.map((r) => r.sequence)));
      assert.ok(all.every((r) => r.disposition === 'recorded'));
      assert.ok(
        all.every((r) => !('held' in r)),
        'the mark is never sent',
      );
    });
  });

  it('a pause that connects to drain never mounts the checkout (V2b)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({receiptDelayMs: 200});
      const {session, host} = privateSession(fake, sessions);
      await waitFor(() => session.status().mode === 'private', 'mode');
      simpleRun(session, host, 'before pause', 'answer');
      session.pause();
      await waitFor(
        () => session.status().connection === 'paused',
        'paused',
        10_000,
      );
      assert.equal(fake.producer('session-1')?.records.length, 5);
      const worktree = fake.calls().filter((c) => c.includes('worktree'));
      assert.deepEqual(worktree, []);
      // Resuming mounts as usual.
      session.resume();
      await waitFor(
        () => session.status().mount.state === 'mounted',
        'mounted after resume',
      );
    });
  });
});

describe('reporting (V8)', () => {
  it('a session shared by hand says it is still syncing when its settings turn invalid', async () => {
    await withFake(async (fake, sessions) => {
      repoSettings(fake, {mode: 'manual'});
      const first = privateSession(fake, sessions);
      await waitFor(() => first.session.status().mode === 'manual', 'mode');
      assert.equal((await first.session.share({kind: 'private'})).ok, true);
      simpleRun(first.session, first.host, 'a', 'b');
      await waitFor(() => first.session.status().queued === 0, 'drained');
      await first.session.shutdown();
      repoSettings(fake, '{not json');
      const {session, host} = privateSession(fake, sessions);
      await waitFor(() => session.status().mode !== undefined, 'mode');
      simpleRun(session, host, 'c', 'd');
      await waitFor(
        () =>
          session.status().connection === 'connected' &&
          session.status().queued === 0,
        'synced',
      );
      assert.equal(session.status().continuing, true);
      assert.equal(session.statusLine(), 'Δ●');
      assert.ok(host.notes.some((n) => /still syncing/.test(n.message)));
      assert.ok(
        !host.notes.some((n) =>
          /Nothing is synced automatically/.test(n.message),
        ),
        text(host.notes),
      );
    });
  });

  it('a paused session is not reported as syncing', async () => {
    await withFake(async (fake, sessions) => {
      const first = privateSession(fake, sessions);
      simpleRun(first.session, first.host, 'a', 'b');
      await waitFor(() => first.session.status().queued === 0, 'drained');
      first.session.pause();
      await waitFor(() => first.session.status().connection === 'paused', 'p');
      await first.session.shutdown();
      repoSettings(fake, {mode: 'manual'});
      const {session, host} = privateSession(fake, sessions);
      await waitFor(() => session.status().mode !== undefined, 'mode');
      assert.equal(session.status().continuing, false);
      assert.ok(!host.notes.some((n) => /still syncing/.test(n.message)));
    });
  });
});

describe('share private (L2)', () => {
  it('a thread created private is not unshared, and the link is given', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({uploadDelayMs: 1500});
      const {session, host} = newSession(fake, {checkout: NO_CHECKOUT});
      sessions.push(session);
      await waitFor(() => session.status().mode === 'manual', 'mode');
      simpleRun(session, host, 'kept', 'local');
      const result = await session.share({kind: 'private'});
      assert.equal(result.ok, true, result.message);
      assert.equal(result.message, 'Syncing privately.');
      assert.match(result.url ?? '', /delta\.dev\/join/);
      assert.ok(!fake.calls().some((c) => c.includes('unshare')));
      await waitFor(() => session.status().queued === 0, 'drained');
    });
  });

  it('waits for the upload before unsharing an organization thread', async () => {
    await withFake(async (fake, sessions) => {
      repoSettings(fake, {mode: 'organization'});
      fake.script({uploadDelayMs: 1500});
      const {session, host} = privateSession(fake, sessions);
      await waitFor(() => session.status().mode === 'organization', 'mode');
      simpleRun(session, host, 'org', 'work');
      await waitFor(() => session.status().queued === 0, 'drained');
      const threadId = fake.threadOf('session-1') ?? '';
      const result = await session.share({kind: 'private'});
      assert.equal(result.ok, true, result.message);
      assert.equal(result.visibility, 'private');
      assert.match(result.url ?? '', /delta\.dev\/join/);
      assert.equal(fake.state().threads[threadId]?.visibility, 'private');
      assert.equal(
        fake.calls().filter((c) => c.includes('unshare')).length,
        1,
        'unshared once, after the upload',
      );
    });
  });

  it('says plainly when the thread could not be confirmed private', async () => {
    await withFake(async (fake, sessions) => {
      repoSettings(fake, {mode: 'organization'});
      fake.script({uploadDelayMs: 60_000});
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, uploadWaitMs: 600},
      });
      await waitFor(() => session.status().mode === 'organization', 'mode');
      simpleRun(session, host, 'org', 'work');
      await waitFor(() => session.status().queued === 0, 'drained');
      const result = await session.share({kind: 'private'});
      assert.equal(result.ok, false);
      assert.match(result.message, /could not be confirmed private/);
      assert.match(result.message, /\/delta share private/);
      assert.equal(stateFile(fake).visibilityChoice, 'private');
    });
  });
});

describe('the lost-state check (V1)', () => {
  it('is made from the watch when thread status fails', async () => {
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

describe('message IDs (V4)', () => {
  it('are never reused in a thread after a new generation', async () => {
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

describe('the shutdown flush (V7)', () => {
  it('waits for the fresh idle that replaces a rejected one', async () => {
    await withFake(async (fake, sessions) => {
      const bad = {
        code: 'invalid_record',
        message: 'bad idle',
        retryable: false,
      };
      // Receipts slower than the kill grace: stopping early loses them.
      fake.script({receiptDelayMs: 450, reject: [{sequence: 5, error: bad}]});
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, shutdownFlushMs: 10_000, killGraceMs: 150},
      });
      simpleRun(session, host, 'hello', 'world');
      await session.shutdown();
      const p = fake.producer('session-1');
      assert.ok(isIdle(p?.records.at(-1)), text(p?.records.at(-1)));
      assert.equal(p?.turn?.status, 'finished');
      assert.deepEqual(host.stderr, []);
    });
  });

  it('waits for a new generation that has more records than the old one', async () => {
    await withFake(async (fake, sessions) => {
      fake.seedProducer('session-1', 10);
      fake.script({receiptDelayMs: 450});
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, shutdownFlushMs: 10_000, killGraceMs: 150},
      });
      simpleRun(session, host, 'hello', 'world');
      await session.shutdown();
      const p = fake.producer('session-1.g1');
      assert.ok(isIdle(p?.records.at(-1)), text(p?.records.at(-1)));
      assert.equal(p?.turn?.status, 'finished');
      assert.deepEqual(host.stderr, []);
    });
  });
});

describe('a turn cut short by exit (L3)', () => {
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

  it('sends the rest of the turn as a new turn, and nothing is fenced', async () => {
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

  it('resends records already handed to Delta unchanged, then records them again', async () => {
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

describe('worktrees (L4)', () => {
  it('reuses a worktree created before an exit that came before its mount was ready', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({mountDelayMs: 1500});
      const a = newSession(fake, {
        checkout: REPO_CHECKOUT(fake.root),
        pid: 3_999_940,
      });
      simpleRun(a.session, a.host, 'x', 'y');
      await waitFor(
        () =>
          fake
            .calls()
            .some((c) => c.includes('mount') && c.includes('worktree')),
        'mount started',
      );
      await a.session.shutdown();
      const creates = () =>
        fake
          .calls()
          .filter((c) => c.includes('worktree') && c.includes('create'));
      assert.equal(creates().length, 1);
      const created = fake.state().worktrees[0]?.id ?? '';
      const {session} = privateSession(fake, sessions);
      await waitFor(
        () => session.status().mount.state === 'mounted',
        'mounted',
        15_000,
      );
      assert.equal(creates().length, 1, 'no second worktree');
      assert.ok(
        session.status().mount.reference?.startsWith(`${created}#`),
        session.status().mount.reference,
      );
      assert.equal(stateFile(fake).worktreeCandidate, undefined);
    });
  });
});
