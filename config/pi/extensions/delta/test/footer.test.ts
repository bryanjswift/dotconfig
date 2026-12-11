// The footer is redrawn whenever what it shows changes (S12.1), including
// who can see the thread after sharing, unsharing, or a status read.
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import type {DeltaSession} from '../session.ts';
import {
  FAST_TIMING,
  type FakeDelta,
  privateSession,
  type RecordingHost,
  simpleRun,
  waitFor,
  withFake,
} from './helpers.ts';

/** The footer as pi last drew it, not as the session would draw it now. */
function footer(host: RecordingHost): string | undefined {
  return host.statuses.at(-1);
}

async function synced(
  fake: FakeDelta,
  sessions: DeltaSession[],
  words = false,
  given?: {session: DeltaSession; host: RecordingHost},
) {
  const {session, host} =
    given ??
    privateSession(fake, sessions, {config: words ? {footer: 'words'} : {}});
  simpleRun(session, host, 'a question', 'an answer');
  await waitFor(
    () =>
      session.status().connection === 'connected' &&
      session.status().queued === 0 &&
      session.status().mount.state === 'mounted',
    'synced',
  );
  return {session, host, threadId: session.status().threadId as string};
}

describe('the footer follows the connection (R5-3)', () => {
  it('is redrawn as soon as an append loses Delta, before it restarts', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, retryBaseMs: 2000, retryMaxMs: 2000},
      });
      await synced(fake, sessions, false, {session, host});
      assert.equal(footer(host), 'Δ●');
      fake.script({appendFailLines: 1});
      simpleRun(session, host, 'another question', 'another answer');
      // The watch is still up; only the append has exited, and its restart
      // is 2 s away.
      await waitFor(
        () => footer(host)?.startsWith('Δ○') === true,
        'Δ○ before the append restarts',
        1000,
      );
      assert.equal(session.status().connection, 'offline');
    }));

  it('is redrawn when an idle session’s append is running again', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await synced(fake, sessions);
      assert.equal(footer(host), 'Δ●');
      // Nothing is queued, so the append that replaces this one gets no
      // receipt that would redraw the footer.
      const before = fake.state().pids.append.at(-1) as number;
      process.kill(before, 'SIGKILL');
      await waitFor(
        () => footer(host)?.startsWith('Δ○') === true,
        'Δ○ once the append is gone',
      );
      await waitFor(
        () => fake.state().pids.append.at(-1) !== before,
        'the append started again',
      );
      await waitFor(() => footer(host) === 'Δ●', 'Δ● again', 1000);
      assert.equal(session.status().connection, 'connected');
    }));
});

describe('the footer follows the audience (R5-3)', () => {
  it('is redrawn by /delta share, /delta share private and /delta unshare', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await synced(fake, sessions);
      assert.equal(footer(host), 'Δ●');
      const shared = await session.share({kind: 'organization'});
      assert.equal(shared.ok, true, shared.message);
      assert.equal(footer(host), 'Δ◉');
      const unshared = await session.unshare();
      assert.equal(unshared.ok, true, unshared.message);
      assert.equal(footer(host), 'Δ●');
      await session.share({kind: 'organization'});
      assert.equal(footer(host), 'Δ◉');
      const made = await session.share({kind: 'private'});
      assert.equal(made.ok, true, made.message);
      assert.equal(footer(host), 'Δ●');
    }));

  it('is redrawn in words too', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await synced(fake, sessions, true);
      assert.equal(footer(host), 'Δ synced');
      await session.share({kind: 'organization'});
      assert.equal(footer(host), 'Δ synced (org)');
      await session.unshare();
      assert.equal(footer(host), 'Δ synced');
    }));

  it('is redrawn when a status read learns of a share made elsewhere', () =>
    withFake(async (fake, sessions) => {
      const {session, host, threadId} = await synced(fake, sessions);
      fake.update((s) => {
        const t = s.threads[threadId];
        if (t) t.visibility = 'organization';
      });
      await session.refreshStatus();
      assert.equal(footer(host), 'Δ◉');
    }));

  it('is redrawn when /delta resume cancels a pause the run was waiting for', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await synced(fake, sessions);
      host.idle = false;
      session.onAgentStart();
      const paused = session.pause();
      assert.match(paused.message, /when the current turn finishes/);
      assert.equal(footer(host), 'Δ‖');
      session.resume();
      assert.equal(footer(host), 'Δ●');
      host.idle = true;
      session.onAgentSettled({aborted: false});
    }));
});
