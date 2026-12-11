// Turning the extension on and off, a computer without `delta`, and the
// mode that decides whether a session syncs (SPEC.md sections 3 and 4).

import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import {startDeltaSession} from '../session.ts';
import {
  FAST_TIMING,
  newSession,
  privateSession,
  REPO_CHECKOUT,
  recordingHost,
  repoSettings,
  simpleRun,
  sleep,
  testConfig,
  text,
  waitFor,
  withFake,
} from './helpers.ts';
import {
  root,
  Subagent,
  shutdown,
  startParent,
  stateFiles,
} from './subagent-harness.ts';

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

describe('what a killed pi left of a subagent (R4-9, R4-11, R4-14)', () => {
  it('records no subagent and reports nothing at exit where delta isn’t installed (R4-11)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions, {
        config: {deltaBinary: path.join(fake.root, 'no-such-delta')},
      });
      simpleRun(parent.session, parent.host, 'a prompt', 'an answer');
      await waitFor(
        () => parent.session.status().connection === 'not_installed',
        'delta found missing',
      );
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.run('A task', 'An answer');
      await sleep(200);
      await shutdown(parent);
      assert.deepEqual(stateFiles(fake, 'child-1'), []);
      assert.deepEqual(parent.stderr, []);
      assert.deepEqual(parent.host.stderr, [], 'nothing for the session');
      assert.deepEqual(parent.host.notes, []);
      // The session's own records are journalled all the same (S6.1).
      assert.ok(
        stateFiles(fake, 'session-1').includes('session-1.journal.jsonl'),
      );
    }));

  it('says nothing at exit about a session’s records where delta isn’t installed (R4-11)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = newSession(fake, {
        sessionFile: '/tmp/session.jsonl',
        checkout: REPO_CHECKOUT(root(fake)),
        config: {deltaBinary: path.join(fake.root, 'no-such-delta')},
      });
      sessions.push(session);
      simpleRun(session, host, 'a prompt', 'an answer');
      await waitFor(
        () => session.status().connection === 'not_installed',
        'delta found missing',
      );
      assert.ok(session.queued > 0, 'records were journalled (S6.1)');
      await session.shutdown();
      assert.deepEqual(host.stderr, []);
      assert.deepEqual(host.notes, []);
    }));

  it('reports nothing at exit for a subagent that started before delta was found missing (R4-11)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions, {
        config: {deltaBinary: path.join(fake.root, 'no-such-delta')},
      });
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      simpleRun(parent.session, parent.host, 'a prompt', 'an answer');
      child.run('A task', 'An answer');
      await waitFor(
        () => parent.session.status().connection === 'not_installed',
        'delta found missing',
      );
      await sleep(200);
      await shutdown(parent);
      assert.deepEqual(parent.stderr, []);
      assert.deepEqual(parent.host.stderr, []);
    }));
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
