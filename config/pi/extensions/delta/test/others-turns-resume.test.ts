// A run made while the session is paused, at `/delta resume`, while a turn
// somebody else is running has been reported and nothing waited for it
// before the pause: one that has ended by the resume waits until that turn
// ends, whether the pause is still sending what came before it or has
// stopped the session's processes, and one still going takes that turn
// over (SPEC.md section 6.6). With nobody else running a turn, what was
// said while paused goes at the resume (section 9.2), but one that has
// ended and can't be handed yet waits again if a turn is then reported.

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {
  allSent,
  dispositions,
  type FakeDelta,
  inside,
  teammate,
  waitFor,
  withFake,
} from './helpers.ts';
import {
  drainingForTitle,
  endRun,
  nothingWaiting,
  runHeld,
  startRun,
  teammateReported,
  titleAwaited,
} from './others-turns-helpers.ts';

/** pi's run, made while paused and ended, as Delta recorded it. */
function heldRunRecorded(fake: FakeDelta): void {
  assert.deepEqual(dispositions(fake, 'next answer'), ['recorded']);
}

describe('a run made while paused, at /delta resume, while a teammate’s turn runs', () => {
  it('one that has ended waits for that turn to end, when resumed while the pause still sends (S6.6)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread} = await nothingWaiting(fake, sessions);
        const s = inside(session);
        const handed = await drainingForTitle(fake, session);
        startRun(session, host);
        runHeld(session);
        endRun(session, host);
        assert.equal(session.resume().ok, true);
        assert.equal(s.store.state.sentThrough, handed, 'the run handed');
        assert.ok(session.status().waitingForTurn, 'not waiting');
        // Delta answers what was handed; nothing more has been.
        fake.script({});
        await waitFor(() => s.store.ackedThrough >= handed, 'the receipts in');
        assert.equal(s.store.state.sentThrough, handed, 'the run handed');
        assert.ok(session.status().waitingForTurn, 'not waiting');
        assert.equal(teammate(fake, thread)?.status, 'running', 'taken over');
        fake.teammateTurn(thread, 'idle');
        await allSent(session);
        heldRunRecorded(fake);
        assert.equal(teammate(fake, thread)?.status, 'finished');
      } finally {
        fake.script({});
      }
    }));

  it('one that has ended waits for that turn to end, when resumed once the pause has stopped the session’s processes (S6.6)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread} = await nothingWaiting(fake, sessions);
        const s = inside(session);
        assert.equal(session.pause().ok, true);
        await waitFor(() => session.status().connection === 'paused', 'paused');
        assert.equal(s.sender, undefined, 'still sending');
        startRun(session, host);
        runHeld(session);
        const run = s.store.state.openTurn.sequence as number;
        endRun(session, host);
        assert.equal(session.resume().ok, true);
        // Connected again, with the teammate's turn reported by a new watch.
        await waitFor(
          () =>
            session.status().connection === 'connected' &&
            s.threadSeen &&
            !s.threadIdle,
          'reconnected, the teammate’s turn reported',
        );
        assert.ok(session.status().waitingForTurn, 'not waiting');
        assert.ok(s.store.state.sentThrough < run, 'the run handed');
        assert.equal(teammate(fake, thread)?.status, 'running', 'taken over');
        fake.teammateTurn(thread, 'idle');
        await allSent(session);
        heldRunRecorded(fake);
        assert.equal(teammate(fake, thread)?.status, 'finished');
      } finally {
        fake.script({});
      }
    }));

  it('one still going takes that turn over once connected again, when resumed once the pause has stopped the session’s processes (S6.6)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread} = await nothingWaiting(fake, sessions);
        const s = inside(session);
        assert.equal(session.pause().ok, true);
        await waitFor(() => session.status().connection === 'paused', 'paused');
        startRun(session, host);
        runHeld(session);
        const run = s.store.state.openTurn.sequence as number;
        assert.equal(session.resume().ok, true);
        await waitFor(() => s.store.ackedThrough >= run, 'the run’s start');
        assert.equal(teammate(fake, thread)?.status, 'superseded');
        endRun(session, host);
        await allSent(session);
        heldRunRecorded(fake);
      } finally {
        fake.script({});
      }
    }));

  it('with nobody else running a turn, one that has ended goes at the resume while the pause still sends (S6.6, S9.2)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host} = await nothingWaiting(fake, sessions, false);
        const handed = await drainingForTitle(fake, session);
        startRun(session, host);
        runHeld(session);
        endRun(session, host);
        assert.equal(session.resume().ok, true);
        assert.equal(session.status().waitingForTurn, false, 'waiting');
        // Handed at the resume, before Delta answers the title.
        assert.ok(
          inside(session).store.state.sentThrough > handed,
          'not handed',
        );
        fake.script({});
        await allSent(session);
        heldRunRecorded(fake);
      } finally {
        fake.script({});
      }
    }));

  it('one that has ended waits again when that turn is reported after an idle report let it go, while a receipt is still awaited (S6.6)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread, title} = await titleAwaited(
          fake,
          sessions,
          false,
        );
        const s = inside(session);
        assert.equal(session.pause().ok, true);
        await waitFor(() => s.pauseDraining, 'the pause draining');
        startRun(session, host);
        runHeld(session);
        endRun(session, host);
        assert.equal(session.resume().ok, true);
        // Nobody is running a turn yet: the run may go once it can.
        assert.equal(session.status().waitingForTurn, false, 'waiting');
        await teammateReported(fake, session, thread);
        assert.ok(session.status().waitingForTurn, 'not waiting');
        fake.script({});
        await waitFor(() => s.store.ackedThrough >= title, 'the receipt');
        assert.equal(s.store.state.sentThrough, title, 'the run handed');
        assert.equal(teammate(fake, thread)?.status, 'running', 'taken over');
        fake.teammateTurn(thread, 'idle');
        await allSent(session);
        heldRunRecorded(fake);
        assert.equal(teammate(fake, thread)?.status, 'finished');
      } finally {
        fake.script({});
      }
    }));
});
