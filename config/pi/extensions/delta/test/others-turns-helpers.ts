// Helpers shared by the tests of content sent late waiting for a turn
// somebody else is running (`others-turns.test.ts`), of the same with a run
// made while paused (`others-turns-paused.test.ts` and
// `others-turns-resume.test.ts`), and of what ends a pause's sending
// (`pause-sending.test.ts`).

import assert from 'node:assert/strict';
import {appendFileSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import type {DeltaSession} from '../session.ts';
import {
  answer,
  connected,
  cutShort,
  EXPECTED,
  FAST_TIMING,
  type FakeDelta,
  inside,
  newSession,
  privateSession,
  REPO_CHECKOUT,
  type RecordingHost,
  teammate,
  waitFor,
  written,
} from './helpers.ts';
import type {Switches} from './switches.ts';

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

// A pause whose drain is still sending what came before it, held open for as
// long as the test needs: its limit is set far beyond any wait here, and
// what keeps it from ending is a hold on the stand-in, released at the end.
export const LONG_DRAIN = {timing: {...FAST_TIMING, pauseDrainMs: 120_000}};

/**
 * A reply cut short while a teammate's turn runs, resumed with the watch's
 * report of the thread's state held back. Once the receipts are in and the
 * rest waits for the teammate's turn, a pause takes effect. Its drain stays
 * open while the report is held: unreported, the rest still counts as
 * records it may yet send.
 */
export async function drainingWhileWaiting(
  fake: FakeDelta,
  sessions: DeltaSession[],
) {
  await cutShort(fake);
  const thread = fake.threadOf('session-1') as string;
  fake.teammateTurn(thread, 'running');
  fake.script({watchTurnHeld: true});
  const {session, host} = privateSession(fake, sessions, LONG_DRAIN);
  const s = inside(session);
  await waitFor(
    () => session.status().waitingForTurn && s.settleFrom === undefined,
    'the receipts in, and the rest waiting for the teammate’s turn',
  );
  assert.equal(session.pause().ok, true);
  await waitFor(() => s.pauseDraining, 'the pause draining');
  return {session, host, thread};
}

/**
 * A reply cut short while a teammate's turn runs, resumed with Delta's
 * receipts held back (`hold`), so that the session waits for the receipts
 * of what the earlier pi handed over. A pause takes effect, and its drain
 * stays open while the receipts are held.
 */
export async function drainingForReceipts(
  fake: FakeDelta,
  sessions: DeltaSession[],
  hold: Switches = {receiptsHeld: true},
) {
  await cutShort(fake);
  const thread = fake.threadOf('session-1') as string;
  fake.teammateTurn(thread, 'running');
  fake.script(hold);
  const {session, host} = privateSession(fake, sessions, LONG_DRAIN);
  const s = inside(session);
  await waitFor(
    () =>
      session.status().connection === 'connected' && s.settleFrom !== undefined,
    'connected, waiting for receipts',
  );
  assert.equal(session.pause().ok, true);
  await waitFor(() => s.pauseDraining, 'the pause draining');
  return {session, host, thread};
}

/** Waits until everything the session has queued so far has run. */
export async function queueRun(session: DeltaSession): Promise<void> {
  const s = inside(session);
  for (;;) {
    const chain = s.opChain;
    await chain;
    if (chain === s.opChain) return;
  }
}

/** The run open now is held by the pause. */
export function runHeld(session: DeltaSession): void {
  const s = inside(session);
  assert.ok(s.store.isHeld(s.store.state.openTurn.sequence), 'the run held');
}

/** The rest, then pi's run; the teammate's turn taken over, not ended. */
export function restThenRunTakingOver(fake: FakeDelta, thread: string): void {
  restThenRun(fake);
  assert.equal(teammate(fake, thread)?.status, 'superseded');
}

/**
 * A connected session with nothing waiting, and a teammate's turn running
 * that the watch has reported, unless `teammateRuns` is false.
 */
export async function nothingWaiting(
  fake: FakeDelta,
  sessions: DeltaSession[],
  teammateRuns = true,
) {
  const {session, host} = privateSession(fake, sessions, LONG_DRAIN);
  await connected(session);
  const thread = session.status().threadId as string;
  if (teammateRuns) {
    fake.teammateTurn(thread, 'running');
    const s = inside(session);
    await waitFor(
      () => s.threadSeen && !s.threadIdle,
      'the teammate’s turn reported',
    );
  }
  return {session, host, thread};
}

/**
 * Hands a title that Delta doesn't answer, then pauses: the pause's sending
 * stays open until the test lets the receipt through. Returns the last
 * record handed.
 */
export async function drainingForTitle(
  fake: FakeDelta,
  session: DeltaSession,
): Promise<number> {
  const s = inside(session);
  fake.script({receiptsHeld: true});
  session.onSessionName('Held title');
  await waitFor(
    () => s.store.state.sentThrough > s.store.ackedThrough,
    'the title handed',
  );
  assert.equal(session.pause().ok, true);
  await waitFor(() => s.pauseDraining, 'the pause draining');
  return s.store.state.sentThrough as number;
}

/**
 * An earlier pi handed a title to Delta without hearing back and, if
 * `withTurn`, journalled a whole turn after it that it never handed. The
 * session opened now waits for the title's receipt, which Delta holds back,
 * so nothing after the title is handed; the watch reports that nobody is
 * running a turn, which lets that turn go once it can be. Returns the
 * title's sequence.
 */
export async function titleAwaited(
  fake: FakeDelta,
  sessions: DeltaSession[],
  withTurn: boolean,
) {
  const a = newSession(fake, {
    checkout: REPO_CHECKOUT(fake.root),
    pid: 3_999_970,
  });
  try {
    await connected(a.session);
  } finally {
    await a.session.shutdown();
  }
  const thread = fake.threadOf('session-1') as string;
  const statePath = path.join(fake.stateDir, 'session-1.json');
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  const title = state.nextSequence as number;
  const lines: object[] = [
    {
      sequence: title,
      update: {sessionUpdate: 'session_info_update', title: 'Handed title'},
    },
  ];
  if (withTurn) {
    const t = title + 1;
    lines.push(
      {
        sequence: t,
        turnSequence: t,
        update: {sessionUpdate: 'state_update', state: 'running'},
      },
      {
        sequence: t + 1,
        turnSequence: t,
        update: {
          sessionUpdate: 'agent_message',
          messageId: 'pi-m73',
          content: [{type: 'text', text: 'answered offline'}],
        },
      },
      {
        sequence: t + 2,
        turnSequence: t,
        update: {
          sessionUpdate: 'state_update',
          state: 'idle',
          stopReason: 'end_turn',
        },
      },
    );
  }
  appendFileSync(
    path.join(fake.stateDir, 'session-1.journal.jsonl'),
    lines.map((l) => `${JSON.stringify({schemaVersion: 1, ...l})}\n`).join(''),
  );
  state.nextSequence = title + lines.length;
  state.sentThrough = title;
  writeFileSync(statePath, JSON.stringify(state));
  fake.script({receiptsHeld: true});
  const {session, host} = privateSession(fake, sessions, LONG_DRAIN);
  const s = inside(session);
  await waitFor(
    () =>
      session.status().connection === 'connected' &&
      s.settleFrom === title + 1 &&
      s.threadSeen &&
      s.threadIdle &&
      s.store.state.guardFrom === undefined,
    'waiting for the title’s receipt, the thread reported idle',
  );
  assert.ok(s.store.ackedThrough < title, 'the title acknowledged');
  return {session, host, thread, title};
}

/** The watch has reported the teammate's turn that has just started. */
export async function teammateReported(
  fake: FakeDelta,
  session: DeltaSession,
  thread: string,
): Promise<void> {
  const s = inside(session);
  fake.teammateTurn(thread, 'running');
  await waitFor(
    () => s.threadSeen && !s.threadIdle,
    'the teammate’s turn reported',
  );
}
