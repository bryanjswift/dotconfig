// Session-level tests for the fixes from the review and the live run. Each
// test names its item in the fix list (E1, E2, m1, m2, R1–R20).
import assert from 'node:assert/strict';
import {chmodSync, existsSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import {
  contiguous,
  FAST_TIMING,
  journalLines,
  newSession,
  privateSession,
  repoSettings,
  simpleRun,
  sleep,
  stateFile,
  waitFor,
  withFake,
} from './helpers.ts';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isIdle(r: {update: unknown} | undefined): boolean {
  const u = r?.update as {sessionUpdate?: string; state?: string} | undefined;
  return u?.sessionUpdate === 'state_update' && u.state === 'idle';
}

describe('shutdown drains (E1)', () => {
  it('keeps sending until the slow first receipt arrives', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({firstReceiptDelayMs: 2500});
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, shutdownFlushMs: 10_000},
      });
      simpleRun(session, host, 'one prompt', 'one answer');
      const started = Date.now();
      await session.shutdown();
      assert.ok(Date.now() - started < 9000, 'bounded');
      assert.deepEqual(journalLines(fake), []);
      const records = fake.producer('session-1')?.records ?? [];
      assert.equal(records.length, 5);
      assert.ok(isIdle(records.at(-1)));
      assert.equal(fake.producer('session-1')?.turn?.status, 'finished');
      assert.deepEqual(host.stderr, []);
    });
  });

  it('gives up at once when signed out, and says what was not sent', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({signedOut: true});
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, shutdownFlushMs: 10_000},
      });
      simpleRun(session, host, 'one prompt', 'one answer');
      const started = Date.now();
      await session.shutdown();
      assert.ok(Date.now() - started < 3000, 'did not wait out the bound');
      assert.equal(host.stderr.length, 1);
      assert.match(
        host.stderr[0] ?? '',
        /5 records .* were not sent\. Resuming the session sends them; what belongs to a turn Delta has closed since is recorded as a new turn\./,
      );
      assert.equal(journalLines(fake).length, 5);
    });
  });
});

describe('worktree binding (E2)', () => {
  it('two sessions that list before either mounts end on the bound worktree', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({mountDelayMs: 600});
      const a = privateSession(fake, sessions, {sessionId: 'a'});
      const b = privateSession(fake, sessions, {sessionId: 'b'});
      simpleRun(a.session, a.host, 'x', 'y');
      simpleRun(b.session, b.host, 'x', 'y');
      await waitFor(
        () =>
          a.session.status().mount.state === 'mounted' &&
          b.session.status().mount.state === 'mounted',
        'both mounted',
        15_000,
      );
      const state = fake.state();
      const creates = fake
        .calls()
        .filter((c) => c.includes('worktree') && c.includes('create'));
      assert.equal(creates.length, 2, 'both created one');
      const ra = a.session.status().mount.reference;
      assert.equal(ra, b.session.status().mount.reference);
      const bound = Object.values(state.bindings ?? {});
      assert.equal(bound.length, 1);
      assert.ok(ra?.startsWith(`${bound[0]}#`), `${ra} vs ${bound[0]}`);
      const attached = state.worktrees.map((w) => w.attached.length).sort();
      assert.deepEqual(attached, [0, 2], 'the loser detached its own');
      for (const id of ['a', 'b']) {
        const saved = stateFile(fake, id).worktree as {reference: string};
        assert.equal(saved.reference, ra);
      }
    });
  });
});

describe('share (m2, R1)', () => {
  it('waits for the link after sharing privately (m2)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({linkDelayMs: 1200});
      const {session, host} = privateSession(fake, sessions);
      // The link exists once the thread has uploaded, after its first append.
      simpleRun(session, host, 'a', 'b');
      const result = await session.share({kind: 'private'});
      assert.equal(result.ok, true, result.message);
      assert.match(result.url ?? '', /delta\.dev\/join/);
    });
  });

  it('keeps a private choice across a reopen and a new generation (R1)', async () => {
    await withFake(async (fake, sessions) => {
      repoSettings(fake, {mode: 'organization'});
      const first = privateSession(fake, sessions);
      await waitFor(
        () => first.session.status().mode === 'organization',
        'mode',
      );
      const shared = await first.session.share({kind: 'private'});
      assert.equal(shared.ok, true, shared.message);
      simpleRun(first.session, first.host, 'secret', 'work');
      await waitFor(() => first.session.status().queued === 0, 'drained');
      await first.session.shutdown();
      fake.script({gapAt: 6});
      const second = privateSession(fake, sessions);
      simpleRun(second.session, second.host, 'more', 'work');
      await waitFor(
        () =>
          second.session.status().generation === 1 &&
          second.session.status().queued === 0,
        'new generation drained',
        10_000,
      );
      const threadId = fake.threadOf('session-1.g1') ?? '';
      assert.ok(threadId);
      assert.equal(fake.state().threads[threadId]?.visibility, 'private');
    });
  });

  it('unshares when the visibility is not reported yet (R1)', async () => {
    await withFake(async (fake, sessions) => {
      repoSettings(fake, {mode: 'organization'});
      fake.script({noVisibility: true});
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'org', 'work');
      await waitFor(() => session.status().queued === 0, 'drained');
      const threadId = fake.threadOf('session-1') ?? '';
      assert.equal(fake.state().threads[threadId]?.visibility, 'organization');
      const result = await session.share({kind: 'private'});
      assert.equal(result.ok, true, result.message);
      assert.ok(fake.calls().some((c) => c.includes('unshare')));
      assert.equal(fake.state().threads[threadId]?.visibility, 'private');
      assert.equal(stateFile(fake).visibilityChoice, 'private');
    });
  });
});

describe('reporting (m1, R2)', () => {
  it('says a session still syncs after its repository turned manual (R2)', async () => {
    await withFake(async (fake, sessions) => {
      const first = privateSession(fake, sessions);
      simpleRun(first.session, first.host, 'a', 'b');
      await waitFor(() => first.session.status().queued === 0, 'drained');
      await first.session.shutdown();
      repoSettings(fake, {mode: 'manual'});
      const {session, host} = privateSession(fake, sessions);
      await waitFor(() => session.status().mode !== undefined, 'mode');
      assert.equal(session.status().continuing, true);
      simpleRun(session, host, 'c', 'd');
      await waitFor(
        () =>
          session.status().queued === 0 &&
          session.status().connection === 'connected',
        'still syncing',
      );
      assert.equal(session.statusLine(), 'Δ●');
      const notes = host.notes.filter((n) => /still syncing/.test(n.message));
      assert.equal(notes.length, 1);
      assert.match(notes[0]?.message ?? '', /\/delta pause/);
      assert.equal(fake.producer('session-1')?.records.length, 9);
    });
  });

  it('says so when the repository settings became invalid (R2)', async () => {
    await withFake(async (fake, sessions) => {
      const first = privateSession(fake, sessions);
      simpleRun(first.session, first.host, 'a', 'b');
      await waitFor(() => first.session.status().queued === 0, 'drained');
      await first.session.shutdown();
      repoSettings(fake, '{not json');
      const {session, host} = privateSession(fake, sessions);
      await waitFor(() => session.status().mode !== undefined, 'mode');
      assert.equal(session.status().continuing, true);
      simpleRun(session, host, 'c', 'd');
      await waitFor(() => session.status().queued === 0, 'drained');
      assert.equal(session.statusLine(), 'Δ●');
      assert.ok(host.notes.some((n) => /still syncing/.test(n.message)));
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

  it('no write after shutdown from a slow worktree create (R5)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({delays: {'worktree create': 1500}});
      const a = newSession(fake, {
        checkout: {root: fake.root, hasRemote: true, mountable: true},
        pid: 3_999_980,
      });
      simpleRun(a.session, a.host, 'x', 'y');
      await waitFor(
        () =>
          fake
            .calls()
            .some((c) => c.includes('create') && c.includes('worktree')),
        'create started',
      );
      await a.session.shutdown();
      const b = privateSession(fake, sessions);
      assert.equal(b.session.pause().ok, true);
      await sleep(400);
      assert.equal(stateFile(fake).paused, true);
      await sleep(1600);
      assert.equal(stateFile(fake).paused, true, 'old controller wrote state');
    });
  });

  it('starts a new generation when the server is ahead of what was sent (R6)', async () => {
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

  it('stops sending and says why when the journal cannot be written (R7)', {
    skip: process.getuid?.() === 0 ? 'root ignores file modes' : false,
  }, async () => {
    await withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'a', 'b');
      await waitFor(() => session.status().queued === 0, 'drained');
      const file = path.join(fake.stateDir, 'session-1.journal.jsonl');
      assert.ok(existsSync(file));
      chmodSync(file, 0o444);
      try {
        const before = fake.producer('session-1')?.records.length ?? 0;
        simpleRun(session, host, 'c', 'd');
        await waitFor(() => session.status().connection === 'error', 'error');
        assert.match(session.status().error?.message ?? '', /journal/i);
        assert.ok(session.status().error?.fix);
        await sleep(150);
        assert.equal(fake.producer('session-1')?.records.length, before);
      } finally {
        chmodSync(file, 0o644);
      }
    });
  });

  it('a hole in the journal moves to a new generation (R9)', async () => {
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

  it('closes a turn whose start was journalled but not saved (R12)', async () => {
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

  it('records a watch PID before it is ready (R17)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({watchReadyDelayMs: 1500});
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'a', 'b');
      await waitFor(() => {
        const owner = stateFile(fake).owner as
          | {children: {kind: string}[]}
          | undefined;
        return !!owner?.children.some((c) => c.kind === 'watch');
      }, 'watch recorded');
      assert.equal(session.status().connection, 'connecting');
    });
  });

  it('kills a slow one-shot command at shutdown (R17)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({delays: {'thread create': 5000}});
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, shutdownFlushMs: 300},
      });
      simpleRun(session, host, 'a', 'b');
      await waitFor(
        () => fake.oneshotPids().some((p) => p.command === 'thread create'),
        'create running',
      );
      const pid =
        fake.oneshotPids().find((p) => p.command === 'thread create')?.pid ?? 0;
      const started = Date.now();
      await session.shutdown();
      assert.ok(Date.now() - started < 2500, 'bounded');
      await waitFor(() => !alive(pid), 'create killed', 2000);
    });
  });

  it('a mount that hangs is killed and counted, and gives up (R18)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({mountHang: true});
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, mountReadyTimeoutMs: 300},
      });
      simpleRun(session, host, 'a', 'b');
      await waitFor(
        () => session.status().mount.state === 'failed',
        'mount failed',
        15_000,
      );
      const pids = fake.state().pids.mount;
      assert.ok(
        pids.length >= 1 &&
          pids.length <= FAST_TIMING.maxConsecutiveFailures + 1,
      );
      await waitFor(() => pids.every((p) => !alive(p)), 'mounts dead', 3000);
    });
  });

  it('a watch that exits right after ready is not restarted in a busy loop (R18, R5-2)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({watchExitAfterReady: true});
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'a', 'b');
      // Its restarts within the connection, then reconnects whose wait has
      // grown to its cap (`reconnectMaxMs`).
      await sleep(3000);
      const watches = fake.state().pids.watch.length;
      await sleep(1000);
      const more = fake.state().pids.watch.length - watches;
      assert.ok(
        more <= Math.ceil(1000 / FAST_TIMING.reconnectMaxMs) + 1,
        `${more} watches in 1 s`,
      );
      assert.equal(session.status().connection, 'offline');
    });
  });
});
