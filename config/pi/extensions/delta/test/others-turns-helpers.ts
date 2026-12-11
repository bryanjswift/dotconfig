// Helpers shared by the tests of content sent late waiting for a turn
// somebody else is running (`others-turns.test.ts`), and of the same with a
// run made while paused (`others-turns-paused.test.ts`).

import assert from 'node:assert/strict';
import type {DeltaSession} from '../session.ts';
import {
  answer,
  cutShort,
  EXPECTED,
  type FakeDelta,
  inside,
  privateSession,
  type RecordingHost,
  teammate,
  waitFor,
  written,
} from './helpers.ts';

// A reply cut short while a teammate's turn runs, resumed with Delta's
// receipts slowed, so that pi's run can start or end while the session waits
// for the receipts of what the earlier pi handed over.
export async function awaitingReceipts(
  fake: FakeDelta,
  sessions: DeltaSession[],
  receiptDelayMs: number,
  beforeConnecting?: (session: DeltaSession, host: RecordingHost) => void,
) {
  await cutShort(fake);
  const thread = fake.threadOf('session-1') as string;
  fake.teammateTurn(thread, 'running');
  fake.script({receiptDelayMs});
  const {session, host} = privateSession(fake, sessions);
  beforeConnecting?.(session, host);
  const s = inside(session);
  await waitFor(
    () =>
      session.status().connection === 'connected' && s.settleFrom !== undefined,
    'connected, waiting for receipts',
  );
  // At least three still to come, so a failure set now hits one of them.
  assert.ok(s.store.ackedThrough < s.settleFrom - 3, 'receipts awaited');
  return {session, host, thread};
}

/** The receipts are in, and whether the rest waits has been decided. */
export async function receiptsIn(session: DeltaSession): Promise<void> {
  await waitFor(
    () =>
      session.status().connection === 'connected' &&
      inside(session).settleFrom === undefined,
    'the receipts in',
  );
}

/**
 * Pauses, runs `run` while paused, and waits for the pause to take effect
 * after deciding about the rest: the receipts came during its drain and the
 * rest waits. A drain cut short by its time limit decides nothing, and would
 * let a test pass for the wrong reason.
 */
export async function pausing(
  session: DeltaSession,
  run: () => void,
): Promise<void> {
  const s = inside(session);
  const handed = s.settleFrom - 1;
  assert.equal(session.pause().ok, true);
  run();
  await waitFor(() => session.status().connection === 'paused', 'paused');
  assert.ok(s.store.ackedThrough >= handed, 'receipts in during the drain');
  assert.notEqual(s.store.state.guardFrom, undefined, 'the rest waiting');
}

export function waitsForTeammate(fake: FakeDelta, thread: string): void {
  assert.equal(teammate(fake, thread)?.status, 'running', 'taken over');
  assert.ok(!written(fake).includes('pi-m91'), 'the rest sent');
}

/** The rest, then pi's run, each once. */
export function restThenRun(fake: FakeDelta): void {
  const keys = written(fake);
  assert.deepEqual(keys.slice(0, EXPECTED.length), EXPECTED);
  assert.equal(keys.length, EXPECTED.length + 2);
}

export function startRun(session: DeltaSession, host: RecordingHost): void {
  host.idle = false;
  session.onAgentStart();
  session.onMessageEnd({role: 'user', content: 'next prompt'});
}

export function endRun(session: DeltaSession, host: RecordingHost): void {
  session.onMessageEnd(answer('next answer'));
  host.idle = true;
  session.onAgentSettled({aborted: false});
}
