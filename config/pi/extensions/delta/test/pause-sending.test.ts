// What ends a pause's sending of what came before it: `/delta resume` does,
// and a `/delta pause` run again in the same moment sends what the resume
// released before it stops (SPEC.md section 9.1).

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {
  allSent,
  assertComplete,
  inside,
  teammate,
  waitFor,
  withFake,
} from './helpers.ts';
import {
  drainingForReceipts,
  drainingWhileWaiting,
  endRun,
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
        assert.equal(session.resume().ok, true);
        startRun(session, host);
        assert.match(session.pause().message, /when the current turn/);
        await queueRun(session);
        assert.notEqual(s.sender, undefined, 'stopped during the run');
        assert.equal(fake.state().pids.watch.length, watches, 'reconnected');
        assert.equal(session.status().connection, 'connected');
        endRun(session, host);
        fake.script({});
        await waitFor(() => session.status().connection === 'paused', 'paused');
        restThenRunTakingOver(fake, thread);
      } finally {
        fake.script({});
      }
    }));
});
