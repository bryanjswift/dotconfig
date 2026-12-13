// Syncing the checkout's files: the worktree, and carrying on without it
// (SPEC.md sections 5.5 and 5.6).

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {entries} from './diagnostics-helpers.ts';
import {
  alive,
  CONNECT_LIMIT_MS,
  FAST_TIMING,
  footer,
  inside,
  newSession,
  privateSession,
  REPO_CHECKOUT,
  simpleRun,
  stateFile,
  waitFor,
  withFake,
} from './helpers.ts';

describe('mounting the checkout', () => {
  it('reuses the worktree bound to the checkout instead of creating another (L15.9)', async () => {
    await withFake(async (fake, sessions) => {
      const first = privateSession(fake, sessions, {sessionId: 'a'});
      simpleRun(first.session, first.host, 'x', 'y');
      await waitFor(
        () => first.session.status().mount.state === 'mounted',
        'first mount',
        CONNECT_LIMIT_MS,
      );
      const second = privateSession(fake, sessions, {sessionId: 'b'});
      simpleRun(second.session, second.host, 'x', 'y');
      await waitFor(
        () => second.session.status().mount.state === 'mounted',
        'second mount',
        CONNECT_LIMIT_MS,
      );
      const creates = fake
        .calls()
        .filter((c) => c.includes('worktree') && c.includes('create'));
      assert.equal(creates.length, 1);
      assert.equal(fake.state().worktrees[0]?.attached.length, 2);
      assert.match(first.session.status().mount.reference ?? '', /^wt-2#/);
    });
  });

  it('carries on as a conversation-only thread when the mount fails (S5.6)', async () => {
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
        CONNECT_LIMIT_MS,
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

describe('binding the checkout to a worktree', () => {
  it('two sessions that list before either mounts end on the bound worktree (L15.9)', async () => {
    await withFake(async (fake, sessions) => {
      // No mount binds the checkout until both are waiting to: by then each
      // session has listed the worktrees before either mounted, however
      // long its `delta` commands took. The sessions' limit for a mount to
      // become ready is longer than the test's waits together.
      fake.script({held: {'worktree mount': true}});
      const timing = {...FAST_TIMING, mountReadyTimeoutMs: 180_000};
      const a = privateSession(fake, sessions, {sessionId: 'a', timing});
      const b = privateSession(fake, sessions, {sessionId: 'b', timing});
      simpleRun(a.session, a.host, 'x', 'y');
      simpleRun(b.session, b.host, 'x', 'y');
      await waitFor(
        () =>
          fake.oneshotPids().filter((p) => p.command === 'worktree mount')
            .length >= 2,
        'both mounts waiting',
        60_000,
      );
      fake.script({});
      await waitFor(
        () =>
          a.session.status().mount.state === 'mounted' &&
          b.session.status().mount.state === 'mounted',
        'both mounted',
        60_000,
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

  it('reuses a worktree created before an exit that came before its mount was ready (S5.5)', async () => {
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
        CONNECT_LIMIT_MS,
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
        CONNECT_LIMIT_MS,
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

describe('a mount that fails', () => {
  it('a mount that hangs is killed and counted, and gives up (S5.6)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({mountHang: true});
      const timing = {
        ...FAST_TIMING,
        // Longer than a start of the stand-in slowed by a busy machine, so
        // that a mount gets as far as hanging before the session stops it.
        mountReadyTimeoutMs: 5000,
        // Two tries: enough to count failures, and each waits out the limit.
        maxConsecutiveFailures: 1,
      };
      const {session, host} = privateSession(fake, sessions, {timing});
      simpleRun(session, host, 'a', 'b');
      await waitFor(
        () => session.status().mount.state === 'failed',
        'mount failed',
        CONNECT_LIMIT_MS,
      );
      // The mounts the session started, from its log, however slow their
      // starts. A slow one can be stopped before the stand-in notes its
      // process (`fake-delta.mjs` notes it once running).
      const started = entries(fake).filter(
        (e) =>
          e.type === 'process' && e.process === 'mount' && e.event === 'start',
      );
      assert.ok(
        started.length >= 1 &&
          started.length <= timing.maxConsecutiveFailures + 1,
        `${started.length} mounts started`,
      );
      assert.ok(
        started.every((e) => typeof e.childPid === 'number'),
        "a mount's start entry has no process id",
      );
      const pids = started.map((e) => Number(e.childPid));
      const noted = fake.state().pids.mount;
      assert.ok(
        noted.length >= 1,
        "no mount got as far as hanging within the test's mountReadyTimeoutMs",
      );
      assert.ok(
        noted.every((p) => pids.includes(p)),
        'every mount the stand-in noted is one the session started',
      );
      await waitFor(() => pids.every((p) => !alive(p)), 'mounts dead', 3000);
    });
  });

  it('starts file sync again after the mount gave up on errors that pass (S5.6)', () =>
    withFake(async (fake, sessions) => {
      // More failures than the mount's own retries.
      fake.script({mountFailTimes: FAST_TIMING.maxConsecutiveFailures + 4});
      // A mount slow to become ready is rightly stopped and tried again
      // once it misses its limit, which isn't what this test is about: the
      // limit is longer than the test's two waits together, so a machine
      // that slow ends in the test's own wait.
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, mountReadyTimeoutMs: 150_000},
      });
      // What the session's current mount reports, each time it reports it
      // (`lastMount`), with the mount that reported it and what the session
      // shows in its status once it has dealt with the report: the session
      // shows `failed` only until it starts a new mount, which a test
      // reading the status now and then can miss. The status is read in a
      // microtask, once the session's handler of the report has returned
      // and before any timer can run, so before the restart it schedules,
      // a timer of at least `retryBaseMs`: anyone reading the status in
      // that time sees the same.
      const s = inside(session);
      assert.ok(
        Object.hasOwn(s.fileSync, 'lastMount'),
        'file sync has no lastMount',
      );
      const reported: {state: string; mount: unknown; shown?: string}[] = [];
      let last = s.fileSync.lastMount;
      Object.defineProperty(s.fileSync, 'lastMount', {
        configurable: true,
        enumerable: true,
        get: () => last,
        set: (value: {state: string}) => {
          last = value;
          if (s.mount?.state !== value.state) return; // one let go of
          const report: (typeof reported)[number] = {
            state: value.state,
            mount: s.mount,
          };
          reported.push(report);
          queueMicrotask(() => {
            report.shown = session.status().mount.state;
          });
        },
      });
      simpleRun(session, host, 'a question', 'an answer');
      // Each wait spans many `delta` starts, one after another.
      await waitFor(
        () => reported.some((r) => r.state === 'failed'),
        'the mount gave up',
        60_000,
      );
      await waitFor(
        () => session.status().mount.state === 'mounted',
        'the mount started again',
        60_000,
      );
      const gaveUp = reported.find((r) => r.state === 'failed');
      assert.notEqual(
        s.mount,
        gaveUp?.mount,
        'mounted by the one that gave up',
      );
      assert.equal(gaveUp?.shown, 'failed', 'what /delta status showed');
      assert.equal(footer(host), 'Δ●');
      const notes = host.notes.filter((n) => /file sync/.test(n.message));
      assert.equal(notes.length, 1, JSON.stringify(host.notes));
      assert.match(notes[0]?.message ?? '', /pi keeps trying/);
    }));

  it('waits the shortest time again before starting file sync after /delta resume (S5.6, S9.4)', () =>
    withFake(async (fake, sessions) => {
      // Every mount fails, in a way that can pass.
      fake.script({mountFailTimes: 1000});
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'a question', 'an answer');
      const s = inside(session);
      await waitFor(
        () => s.mountRestarts >= 2,
        'the second restart scheduled',
        CONNECT_LIMIT_MS,
      );
      assert.equal(session.pause().ok, true);
      await waitFor(() => session.status().connection === 'paused', 'paused');
      assert.equal(session.resume().ok, true);
      // Counted afresh: the next start waits as after a first failure.
      assert.equal(s.mountRestarts, 0);
    }));
});
