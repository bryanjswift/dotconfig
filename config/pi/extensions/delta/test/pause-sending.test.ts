// What ends a pause's sending of what came before it: `/delta resume` does,
// and a `/delta pause` run again in the same moment does its own work. It
// sends what the resume released before it stops (SPEC.md section 9.1), and
// stops nothing while it waits for a run to finish (section 9.3). Between
// the two pauses the first one's connection may still be up, but nothing
// mounts the checkout on it (section 9.1).

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {
  alive,
  allSent,
  assertComplete,
  inside,
  privateSession,
  simpleRun,
  teammate,
  waitFor,
  withFake,
} from './helpers.ts';
import {
  drainingForReceipts,
  drainingWhileWaiting,
  endRun,
  LONG_DRAIN,
  queueRun,
  restThenRunTakingOver,
  runHeld,
  startRun,
  waitsForTeammate,
} from './others-turns-helpers.ts';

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
        const {session, host, thread} = await drainingForReceipts(
          fake,
          sessions,
        );
        startRun(session, host);
        runHeld(session);
        endRun(session, host);
        // A connection made again would start another watch.
        const watches = fake.state().pids.watch.length;
        assert.equal(session.resume().ok, true);
        assert.equal(session.pause().ok, true);
        fake.script({});
        await waitFor(() => session.status().connection === 'paused', 'paused');
        assert.equal(fake.state().pids.watch.length, watches, 'reconnected');
        restThenRunTakingOver(fake, thread);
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

  it('mounts nothing on the connection the first pause made to send (S9.1)', () =>
    withFake(async (fake, sessions) => {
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
        assert.equal(session.pause().ok, true);
        await connecting;
        assert.equal(s.mount, undefined, 'mounted while paused');
        fake.script({});
        await waitFor(() => session.status().connection === 'paused', 'paused');
        assert.equal(s.sender ?? s.watch ?? s.mount, undefined, 'still up');
        const {pids} = fake.state();
        const started = [...pids.watch, ...pids.append, ...pids.mount];
        await waitFor(() => !started.some(alive), 'its processes stopped');
        assert.deepEqual(pids.mount, []);
      } finally {
        fake.script({});
      }
    }));

  it('restarts no failed mount while paused, and mounts again once resumed (S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        fake.script({receiptsHeld: true});
        const {session, host} = privateSession(fake, sessions, LONG_DRAIN);
        simpleRun(session, host, 'before pause', 'answer');
        await waitFor(
          () => session.status().mount.state === 'mounted',
          'mounted',
        );
        assert.equal(session.pause().ok, true);
        const s = inside(session);
        await waitFor(() => s.pauseDraining, 'the pause sending');
        // The mount fails for good in a way that can pass, so its restart
        // is queued behind the pause's sending.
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
        assert.equal(session.resume().ok, true);
        const connecting = s.opChain;
        assert.equal(session.pause().ok, true);
        await connecting;
        assert.equal(s.mount, undefined, 'mounted while paused');
        // Resumed while the second pause sends, on the same connection.
        fake.script({receiptsHeld: true});
        assert.equal(session.resume().ok, true);
        await waitFor(
          () => session.status().mount.state === 'mounted',
          'mounted again',
        );
        assert.notEqual(s.mount, failed);
      } finally {
        fake.script({});
      }
    }));
});
