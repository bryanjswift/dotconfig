// What ends a pause's sending of what came before it: `/delta resume` does,
// and a `/delta pause` run again in the same moment does its own work. It
// sends what the resume released before it stops (SPEC.md section 9.1), and
// stops nothing while it waits for a run to finish (section 9.3). Between
// the two pauses the first one's connection may still be up, but nothing
// mounts the checkout on it (section 9.1). Also that file sync stops before
// that sending, once the pause takes effect, and comes back on resume.

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import type {DeltaSession} from '../session.ts';
import {formatStatus} from '../slash.ts';
import {
  alive,
  allSent,
  assertComplete,
  dispositions,
  type FakeDelta,
  inside,
  privateSession,
  simpleRun,
  teammate,
  waitFor,
  withFake,
} from './helpers.ts';
import {
  drainingForTitle,
  drainingWhileWaiting,
  endRun,
  LONG_DRAIN,
  nothingWaiting,
  queueRun,
  restThenRunTakingOver,
  runHeld,
  startRun,
  waitsForTeammate,
} from './others-turns-helpers.ts';

/**
 * Holds the session's queue: what is queued after this waits until the
 * function returned is called.
 */
function holdQueue(session: DeltaSession): () => void {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  void inside(session).serial('Held by the test', () => held, undefined);
  return () => release();
}

describe('/delta resume while the pause still sends', () => {
  it('ends the pause’s sending, so a watch lost meanwhile starts again and the rest goes once the teammate’s turn ends (S6.6, S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, thread} = await drainingWhileWaiting(fake, sessions);
        const s = inside(session);
        // Starting the watch again waits behind the pause's sending.
        process.kill(s.watch.pid as number, 'SIGKILL');
        await waitFor(() => s.watch === undefined, 'the watch gone');
        fake.script({});
        assert.equal(session.resume().ok, true);
        waitsForTeammate(fake, thread);
        fake.teammateTurn(thread, 'idle');
        await allSent(session);
        assertComplete(fake);
        assert.equal(teammate(fake, thread)?.status, 'finished');
      } finally {
        fake.script({});
      }
    }));
});

describe('/delta pause run again in the same moment as /delta resume', () => {
  it('sends what resume released on the same connection before stopping (S6.6, S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread} = await nothingWaiting(fake, sessions);
        const s = inside(session);
        const handed = await drainingForTitle(fake, session);
        startRun(session, host);
        runHeld(session);
        endRun(session, host);
        // A connection made again would start another watch.
        const watches = fake.state().pids.watch.length;
        assert.equal(session.resume().ok, true);
        assert.equal(session.pause().ok, true);
        assert.equal(s.store.state.sentThrough, handed, 'the run handed');
        assert.equal(teammate(fake, thread)?.status, 'running', 'taken over');
        // The run waits for the teammate's turn, which ends while the second
        // pause still waits for the title's receipt.
        fake.teammateTurn(thread, 'idle');
        await waitFor(() => s.threadIdle, 'the teammate’s turn ended');
        fake.script({});
        await waitFor(() => session.status().connection === 'paused', 'paused');
        assert.equal(fake.state().pids.watch.length, watches, 'reconnected');
        assert.deepEqual(dispositions(fake, 'next answer'), ['recorded']);
        assert.equal(teammate(fake, thread)?.status, 'finished');
      } finally {
        fake.script({});
      }
    }));

  it('stops nothing while the pause waits for a run going to finish (S9.1, S9.3)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread} = await drainingWhileWaiting(
          fake,
          sessions,
        );
        const s = inside(session);
        // Stopped and connected again, it would start another watch.
        const watches = fake.state().pids.watch.length;
        const {sender, watch} = s;
        assert.equal(session.resume().ok, true);
        startRun(session, host);
        assert.match(session.pause().message, /when the current turn/);
        await queueRun(session);
        assert.notEqual(s.sender, undefined, 'stopped during the run');
        assert.equal(fake.state().pids.watch.length, watches, 'reconnected');
        assert.equal(s.sender, sender, 'the sender replaced');
        assert.equal(s.watch, watch, 'the watch replaced');
        assert.equal(session.status().connection, 'connected');
        endRun(session, host);
        fake.script({});
        await waitFor(() => session.status().connection === 'paused', 'paused');
        restThenRunTakingOver(fake, thread);
      } finally {
        fake.script({});
      }
    }));

  // This test and the next rely on `startMount()` setting `this.mount` before
  // its first await.
  it('mounts nothing on the connection the first pause made to send (S9.1)', () =>
    withFake(async (fake, sessions) => {
      let release = () => {};
      try {
        fake.script({receiptsHeld: true});
        const {session, host} = privateSession(fake, sessions, LONG_DRAIN);
        await waitFor(() => session.status().mode === 'private', 'mode');
        // In the same turn: the connect `simpleRun` queues then finds the
        // session paused and stops, so the pause makes the connection.
        simpleRun(session, host, 'before pause', 'answer');
        assert.equal(session.pause().ok, true);
        const s = inside(session);
        await waitFor(
          () => s.pauseDraining && s.conn === 'connected' && s.sender?.canSend,
          'the pause connected to send',
        );
        assert.equal(s.mount, undefined, 'mounted to send');
        assert.equal(session.resume().ok, true);
        // The connection resume asks for, queued behind the first pause.
        const connecting = s.opChain;
        // Held after it, so the second pause can't stop a mount first.
        release = holdQueue(session);
        assert.equal(session.pause().ok, true);
        await connecting;
        assert.equal(s.mount, undefined, 'mounted while paused');
        release();
        fake.script({});
        await waitFor(() => session.status().connection === 'paused', 'paused');
        assert.equal(s.sender ?? s.watch ?? s.mount, undefined, 'still up');
        const {pids} = fake.state();
        const started = [...pids.watch, ...pids.append, ...pids.mount];
        await waitFor(() => !started.some(alive), 'its processes stopped');
        assert.deepEqual(pids.mount, []);
      } finally {
        release();
        fake.script({});
      }
    }));

  it('restarts no failed mount while paused, and mounts again once resumed (S9.1)', () =>
    withFake(async (fake, sessions) => {
      const releases: (() => void)[] = [];
      try {
        fake.script({receiptsHeld: true});
        const {session, host} = privateSession(fake, sessions, LONG_DRAIN);
        simpleRun(session, host, 'before pause', 'answer');
        await waitFor(
          () => session.status().mount.state === 'mounted',
          'mounted',
        );
        const s = inside(session);
        // What is queued next waits until the test lets it run.
        releases.push(holdQueue(session));
        // The mount fails for good in a way that can pass, so its restart
        // is queued before the pause.
        const failed = s.mount;
        fake.script({receiptsHeld: true, mountFailTimes: 1000});
        process.kill(fake.state().pids.mount.at(-1) as number, 'SIGKILL');
        await waitFor(
          () =>
            failed.state === 'failed' &&
            s.mountRestarts > 0 &&
            s.mountRestartTimer === undefined,
          'the restart queued',
        );
        const restarted = s.opChain;
        // Held after it, so no pause can stop a mount first.
        releases.push(holdQueue(session));
        assert.equal(session.pause().ok, true);
        assert.equal(session.resume().ok, true);
        assert.equal(session.pause().ok, true);
        releases[0]?.();
        await restarted;
        assert.equal(s.mount, undefined, 'mounted while paused');
        releases[1]?.();
        // Resumed while the second pause sends, on the same connection.
        await waitFor(() => s.pauseDraining, 'the second pause sending');
        const {sender, watch} = s;
        assert.ok(sender && watch, 'not connected');
        fake.script({receiptsHeld: true});
        assert.equal(session.resume().ok, true);
        await waitFor(
          () => session.status().mount.state === 'mounted',
          'mounted again',
        );
        assert.notEqual(s.mount, failed);
        assert.equal(s.sender, sender, 'connected again');
        assert.equal(s.watch, watch, 'connected again');
      } finally {
        for (const release of releases) release();
        fake.script({});
      }
    }));
});

/**
 * A session connected with its checkout mounted, with Delta's receipts held
 * back: a pause then still has what came before it to send, for as long as
 * the test holds the receipts.
 */
async function mountedWithReceiptsHeld(
  fake: FakeDelta,
  sessions: DeltaSession[],
) {
  fake.script({receiptsHeld: true});
  const {session, host} = privateSession(fake, sessions, LONG_DRAIN);
  simpleRun(session, host, 'before pause', 'answer');
  await waitFor(() => session.status().mount.state === 'mounted', 'mounted');
  return {session, host, mount: inside(session).mount};
}

/** The pause sends what came before it, and file sync has stopped. */
async function sendingWithoutFileSync(
  fake: FakeDelta,
  session: DeltaSession,
): Promise<void> {
  const s = inside(session);
  await waitFor(() => s.pauseDraining, 'the pause sending');
  assert.equal(s.mount, undefined, 'file sync while the pause sends');
  const {pids} = fake.state();
  await waitFor(() => !pids.mount.some(alive), 'the mount stopped');
  assert.notEqual(s.sender, undefined, 'stopped sending');
}

describe('/delta pause stops file sync before it sends what came before it', () => {
  it('stops the mount while it sends, and mounts again on a resume once stopped (S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host} = await mountedWithReceiptsHeld(fake, sessions);
        assert.equal(session.pause().ok, true);
        await sendingWithoutFileSync(fake, session);
        assert.match(
          formatStatus(session.status()),
          /^File sync: off \(paused\)$/m,
        );
        const notes = host.notes.filter((n) => /file sync/i.test(n.message));
        assert.deepEqual(notes, []);
        fake.script({});
        await waitFor(() => session.status().connection === 'paused', 'paused');
        assert.equal(session.resume().ok, true);
        await waitFor(
          () => session.status().mount.state === 'mounted',
          'mounted again',
        );
      } finally {
        fake.script({});
      }
    }));

  it('mounts again on a resume while it still sends, on the same connection (S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, mount} = await mountedWithReceiptsHeld(fake, sessions);
        assert.equal(session.pause().ok, true);
        await sendingWithoutFileSync(fake, session);
        const s = inside(session);
        const {sender, watch} = s;
        assert.equal(session.resume().ok, true);
        await waitFor(
          () => session.status().mount.state === 'mounted',
          'mounted again',
        );
        assert.notEqual(s.mount, mount);
        assert.equal(s.sender, sender, 'connected again');
        assert.equal(s.watch, watch, 'connected again');
      } finally {
        fake.script({});
      }
    }));

  it('leaves the mount alone while it waits for a run to finish (S9.1, S9.3)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, mount} = await mountedWithReceiptsHeld(
          fake,
          sessions,
        );
        const s = inside(session);
        startRun(session, host);
        assert.match(session.pause().message, /when the current turn/);
        await queueRun(session);
        assert.equal(s.mount, mount, 'stopped during the run');
        assert.equal(session.status().mount.state, 'mounted');
        endRun(session, host);
        await sendingWithoutFileSync(fake, session);
        fake.script({});
        await waitFor(() => session.status().connection === 'paused', 'paused');
      } finally {
        fake.script({});
      }
    }));
});
