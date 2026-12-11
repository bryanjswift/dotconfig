// `/delta pause` and `/delta resume` (SPEC.md section 9).

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {
  contiguous,
  privateSession,
  simpleRun,
  sleep,
  text,
  waitFor,
  withFake,
} from './helpers.ts';

describe('modes, sharing and pausing', () => {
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

describe('sequence and durability', () => {
  it('nothing journalled after pause takes effect is sent until resume (R3)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({receiptDelayMs: 150});
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'before', 'pause');
      await waitFor(() => session.status().connection === 'connected', 'conn');
      assert.equal(session.pause().ok, true);
      // A run inside the teardown window, while receipts are outstanding.
      simpleRun(session, host, 'during', 'teardown');
      await waitFor(() => session.status().connection === 'paused', 'paused');
      await sleep(300);
      const sent = fake.producer('session-1')?.records ?? [];
      assert.ok(
        sent.every((r) => r.sequence <= 5),
        JSON.stringify(sent.map((r) => r.sequence)),
      );
      assert.equal(session.resume().ok, true);
      await waitFor(() => session.status().queued === 0, 'drained');
      const all = fake.producer('session-1')?.records ?? [];
      assert.ok(contiguous(all.map((r) => r.sequence)));
      assert.equal(all.length, 9);
    });
  });
});

describe('lifecycle (R15, R17, R18)', () => {
  it('resume during pause teardown ends connected (R15)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({watchIgnoreTerm: true});
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'a', 'b');
      await waitFor(
        () =>
          session.status().connection === 'connected' &&
          session.status().queued === 0,
        'connected',
      );
      session.pause();
      await sleep(100); // teardown is waiting for the watch to die
      session.resume();
      await waitFor(
        () => session.status().connection === 'connected',
        'reconnected',
      );
      simpleRun(session, host, 'c', 'd');
      await waitFor(() => session.status().queued === 0, 'drained');
      assert.equal(fake.producer('session-1')?.records.length, 9);
      fake.killLiveChildren();
    });
  });
});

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
