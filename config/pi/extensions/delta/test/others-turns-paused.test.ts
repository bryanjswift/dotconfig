// A run made while the session is paused, released by `/delta resume` while
// the pause is still sending what came before it, counts as it would have
// unheld: what waits for a turn somebody else is running (SPEC.md section
// 6.6) goes ahead of it, and nothing is released while paused (section 9.1).
// Also what ends that sending of what came before the pause.

import assert from 'node:assert/strict';
import {appendFileSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import type {DeltaSession} from '../session.ts';
import {
  allSent,
  answer,
  assertComplete,
  connected,
  cutShort,
  dispositions,
  drained,
  EXPECTED,
  FAST_TIMING,
  type FakeDelta,
  inside,
  newSession,
  privateSession,
  REPO_CHECKOUT,
  type RecordingHost,
  records,
  simpleRun,
  teammate,
  turn,
  waitFor,
  withFake,
  written,
} from './helpers.ts';
import {
  endRun,
  receiptsIn,
  restThenRun,
  startRun,
  waitsForTeammate,
} from './others-turns-helpers.ts';
import type {Switches} from './switches.ts';

// A pause whose drain is still sending what came before it, held open for as
// long as the test needs: its limit is set far beyond any wait here, and
// what keeps it from ending is a hold on the stand-in, released at the end.
const LONG_DRAIN = {timing: {...FAST_TIMING, pauseDrainMs: 120_000}};

// A pause that gives up sending at once while Delta's receipts are held, and
// then waits for the `thread append` it stops for as long as the test needs.
const SLOW_STOP = {
  timing: {...FAST_TIMING, pauseDrainMs: 1, killGraceMs: 120_000},
};

/**
 * A reply cut short while a teammate's turn runs, resumed with the watch's
 * report of the thread's state held back. Once the receipts are in and the
 * rest waits for the teammate's turn, a pause takes effect. Its drain stays
 * open while the report is held: unreported, the rest still counts as
 * records it may yet send.
 */
async function drainingWhileWaiting(fake: FakeDelta, sessions: DeltaSession[]) {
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
async function drainingForReceipts(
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

/**
 * Stops the running `thread append`, and waits for the session to start
 * another and for that one to answer, so the session counts as reaching
 * Delta again.
 */
async function appendStartedAgain(session: DeltaSession): Promise<void> {
  const sender = inside(session).sender;
  const first = sender?.pid as number | undefined;
  assert.notEqual(first, undefined, 'no append running');
  process.kill(first as number, 'SIGTERM');
  await waitFor(
    () =>
      sender.pid !== undefined && sender.pid !== first && !sender.unreachable,
    'another append started, and answering',
  );
}

/**
 * A reply cut short while a teammate's turn runs, resumed and left until the
 * receipts are in, the rest waits for the teammate's turn and the watch has
 * reported that turn: nothing is left that can be sent. A pause then has
 * nothing to drain, and stops the session's processes at once.
 */
async function stoppedWhileWaiting(fake: FakeDelta, sessions: DeltaSession[]) {
  await cutShort(fake);
  const thread = fake.threadOf('session-1') as string;
  fake.teammateTurn(thread, 'running');
  const {session, host} = privateSession(fake, sessions);
  const s = inside(session);
  await waitFor(
    () =>
      session.status().waitingForTurn &&
      s.settleFrom === undefined &&
      s.threadSeen &&
      !s.threadIdle,
    'the rest waiting, and the teammate’s turn reported',
  );
  assert.equal(session.pause().ok, true);
  await waitFor(() => session.status().connection === 'paused', 'paused');
  assert.equal(s.sender, undefined, 'still sending');
  return {session, host, thread};
}

/**
 * An earlier pi left a title it hadn't handed to Delta and, after it, a whole
 * turn it journalled while offline, while a teammate's turn runs. Once the
 * watch has reported that turn, only the title can be sent, and the turn
 * waits; Delta's receipts are held, so a pause's drain stays open until the
 * test lets the title's receipt through. No record is refused on the way.
 */
async function titleDrainWhileWaiting(
  fake: FakeDelta,
  sessions: DeltaSession[],
) {
  const a = newSession(fake, {
    checkout: REPO_CHECKOUT(fake.root),
    pid: 3_999_960,
  });
  try {
    await connected(a.session);
  } finally {
    await a.session.shutdown();
  }
  const thread = fake.threadOf('session-1') as string;
  const statePath = path.join(fake.stateDir, 'session-1.json');
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  const n = state.nextSequence as number;
  const lines = [
    {
      sequence: n,
      update: {sessionUpdate: 'session_info_update', title: 'Left title'},
    },
    {
      sequence: n + 1,
      turnSequence: n + 1,
      update: {sessionUpdate: 'state_update', state: 'running'},
    },
    {
      sequence: n + 2,
      turnSequence: n + 1,
      update: {
        sessionUpdate: 'agent_message',
        messageId: 'pi-m71',
        content: [{type: 'text', text: 'answered offline'}],
      },
    },
    {
      sequence: n + 3,
      turnSequence: n + 1,
      update: {
        sessionUpdate: 'state_update',
        state: 'idle',
        stopReason: 'end_turn',
      },
    },
  ];
  appendFileSync(
    path.join(fake.stateDir, 'session-1.journal.jsonl'),
    lines.map((l) => `${JSON.stringify({schemaVersion: 1, ...l})}\n`).join(''),
  );
  state.nextSequence = n + 4;
  writeFileSync(statePath, JSON.stringify(state));
  fake.teammateTurn(thread, 'running');
  fake.script({receiptsHeld: true});
  const {session, host} = privateSession(fake, sessions, LONG_DRAIN);
  const s = inside(session);
  await waitFor(
    () =>
      session.status().waitingForTurn &&
      s.store.state.sentThrough >= n &&
      s.threadSeen &&
      !s.threadIdle,
    'the title handed, and the turn waiting for the teammate’s',
  );
  assert.equal(s.store.state.guardFrom, n + 1);
  assert.ok(s.store.ackedThrough < n, 'the title acknowledged already');
  assert.equal(session.pause().ok, true);
  await waitFor(() => s.pauseDraining, 'the pause draining');
  return {session, host, thread};
}

/**
 * A connected session whose run's start Delta has, then a pause asked for
 * while it runs, with Delta's receipts held: the run's reply and `idle` are
 * handed without an answer, and the pause, taking effect as the run ends,
 * drains for them. `answered` is how many receipts the append has printed.
 */
async function drainingFirstRun(fake: FakeDelta, sessions: DeltaSession[]) {
  const paused = await firstRunPaused(fake, sessions, LONG_DRAIN);
  await waitFor(
    () => inside(paused.session).pauseDraining,
    'the pause draining',
  );
  return paused;
}

/** `drainingFirstRun` up to the run's end, with the timing in `options`. */
async function firstRunPaused(
  fake: FakeDelta,
  sessions: DeltaSession[],
  options: typeof LONG_DRAIN,
) {
  const {session, host} = privateSession(fake, sessions, options);
  await connected(session);
  const thread = session.status().threadId as string;
  const s = inside(session);
  const appendPid = s.sender.pid;
  host.idle = false;
  session.onAgentStart();
  session.onMessageEnd({role: 'user', content: 'first prompt'});
  await waitFor(
    () => s.store.drained && turn(fake)?.status === 'running',
    "pi's turn running in Delta",
  );
  // This append has answered every record so far, one each.
  assert.equal(s.sender.pid, appendPid, 'append started again');
  const answered = s.store.ackedThrough as number;
  fake.script({receiptsHeld: true});
  assert.equal(session.pause().ok, true);
  session.onMessageEnd(answer('first answer'));
  host.idle = true;
  session.onAgentSettled({aborted: false});
  return {session, host, thread, answered};
}

/**
 * A reply cut short while a teammate's turn runs, and after it a whole turn
 * journalled while offline, resumed with Delta's receipts held: the session
 * waits for the receipts of the reply, and the offline turn waits for the
 * teammate's. A pause's drain stays open while the receipts are held.
 */
async function bothWaitsDraining(fake: FakeDelta, sessions: DeltaSession[]) {
  await cutShort(fake);
  const thread = fake.threadOf('session-1') as string;
  const statePath = path.join(fake.stateDir, 'session-1.json');
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  // After the reply, which was handed.
  const n = (state.sentThrough as number) + 1;
  const lines = [
    {
      sequence: n,
      turnSequence: n,
      update: {sessionUpdate: 'state_update', state: 'running'},
    },
    {
      sequence: n + 1,
      turnSequence: n,
      update: {
        sessionUpdate: 'agent_message',
        messageId: 'pi-m72',
        content: [{type: 'text', text: 'answered offline'}],
      },
    },
    {
      sequence: n + 2,
      turnSequence: n,
      update: {
        sessionUpdate: 'state_update',
        state: 'idle',
        stopReason: 'end_turn',
      },
    },
  ];
  appendFileSync(
    path.join(fake.stateDir, 'session-1.journal.jsonl'),
    lines.map((l) => `${JSON.stringify({schemaVersion: 1, ...l})}\n`).join(''),
  );
  state.nextSequence = n + 3;
  writeFileSync(statePath, JSON.stringify(state));
  fake.teammateTurn(thread, 'running');
  fake.script({receiptsHeld: true});
  const {session, host} = privateSession(fake, sessions, LONG_DRAIN);
  const s = inside(session);
  await waitFor(
    () =>
      session.status().connection === 'connected' &&
      s.settleFrom !== undefined &&
      s.store.state.guardFrom === n,
    'waiting for receipts, and the offline turn for the teammate’s',
  );
  assert.equal(session.pause().ok, true);
  await waitFor(() => s.pauseDraining, 'the pause draining');
  return {session, host, thread};
}

/**
 * Stops the running append; each one started again fails until the sender
 * gives up, and its teardown waits behind the pause's sending. `hold` is
 * the script kept meanwhile and after.
 */
async function appendHalts(
  fake: FakeDelta,
  session: DeltaSession,
  hold: Switches,
): Promise<void> {
  const s = inside(session);
  fake.script({...hold, failFirst: {append: 100}});
  process.kill(s.sender.pid as number, 'SIGTERM');
  await waitFor(
    () => s.sender !== undefined && !s.sender.canSend,
    'the append stopped by itself',
  );
  fake.script(hold);
}

/**
 * Resumes a session whose append stopped by itself while the pause still
 * sent, with the offline turn waiting: it still waits once reconnected,
 * and a new run lets it go.
 */
async function offlineTurnStillWaits(
  fake: FakeDelta,
  session: DeltaSession,
  host: RecordingHost,
  thread: string,
): Promise<void> {
  const s = inside(session);
  assert.equal(session.resume().ok, true);
  // Still saved as waiting, so the line at exit says so until reconnected.
  assert.notEqual(s.store.state.guardFrom, undefined, 'released');
  fake.script({});
  await queueRun(session);
  await waitFor(
    () => session.status().waitingForTurn && s.settleFrom === undefined,
    'waiting again',
  );
  assert.equal(teammate(fake, thread)?.status, 'running', 'taken over');
  assert.deepEqual(dispositions(fake, 'answered offline'), []);
  simpleRun(session, host, 'later prompt', 'later answer');
  await allSent(session);
  const at = (text: string) => recordedAt(fake, text);
  assert.ok(at('answered offline') >= 0, 'the offline turn recorded');
  assert.ok(at('answered offline') < at('next answer'));
  assert.ok(at('next answer') < at('later answer'));
}

/** Where Delta recorded the message with this text, or -1. */
function recordedAt(fake: FakeDelta, text: string): number {
  return records(fake).findIndex(
    (r) =>
      r.disposition === 'recorded' &&
      (r.update as {content?: {text?: string}[]}).content?.[0]?.text === text,
  );
}

/** A run started now takes the thread over: the rest, then `runs` runs. */
async function newRunLetsRestGo(
  fake: FakeDelta,
  session: DeltaSession,
  host: RecordingHost,
  runs: number,
): Promise<void> {
  simpleRun(session, host, 'later prompt', 'later answer');
  await allSent(session);
  const keys = written(fake);
  assert.deepEqual(keys.slice(0, EXPECTED.length), EXPECTED);
  assert.equal(keys.length, EXPECTED.length + 2 * runs);
}

/** Waits until everything the session has queued so far has run. */
async function queueRun(session: DeltaSession): Promise<void> {
  const s = inside(session);
  for (;;) {
    const chain = s.opChain;
    await chain;
    if (chain === s.opChain) return;
  }
}

/** The run open now is held by the pause. */
function runHeld(session: DeltaSession): void {
  const s = inside(session);
  assert.ok(s.store.isHeld(s.store.state.openTurn.sequence), 'the run held');
}

/** The run open now is held by the pause, and the rest still waits. */
function heldAndWaiting(session: DeltaSession): void {
  runHeld(session);
  assert.notEqual(inside(session).store.state.guardFrom, undefined, 'released');
}

/** The rest, then pi's run; the teammate's turn taken over, not ended. */
function restThenRunTakingOver(fake: FakeDelta, thread: string): void {
  restThenRun(fake);
  assert.equal(teammate(fake, thread)?.status, 'superseded');
}

describe('a run made while paused, resumed while the pause still sends', () => {
  it('a run going records the rest first, without the teammate’s turn ending (S6.6, S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread} = await drainingWhileWaiting(
          fake,
          sessions,
        );
        startRun(session, host);
        heldAndWaiting(session);
        waitsForTeammate(fake, thread);
        assert.equal(session.resume().ok, true);
        endRun(session, host);
        await allSent(session);
        restThenRunTakingOver(fake, thread);
      } finally {
        fake.script({});
      }
    }));

  it('a run that has ended records the rest first, without the teammate’s turn ending (S6.6, S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread} = await drainingWhileWaiting(
          fake,
          sessions,
        );
        startRun(session, host);
        heldAndWaiting(session);
        endRun(session, host);
        assert.notEqual(inside(session).store.state.guardFrom, undefined);
        waitsForTeammate(fake, thread);
        assert.equal(session.resume().ok, true);
        await allSent(session);
        restThenRunTakingOver(fake, thread);
      } finally {
        fake.script({});
      }
    }));

  it('a run that ends before the receipts arrive records the rest first (S6.6, S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread} = await drainingForReceipts(
          fake,
          sessions,
        );
        startRun(session, host);
        runHeld(session);
        assert.equal(session.resume().ok, true);
        endRun(session, host);
        assert.notEqual(inside(session).settleFrom, undefined, 'receipts in');
        fake.script({});
        await allSent(session);
        restThenRunTakingOver(fake, thread);
      } finally {
        fake.script({});
      }
    }));

  it('a run that ended before the resume, with the receipts still to come, records the rest first (S6.6, S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread} = await drainingForReceipts(
          fake,
          sessions,
        );
        startRun(session, host);
        runHeld(session);
        endRun(session, host);
        assert.equal(session.resume().ok, true);
        assert.notEqual(inside(session).settleFrom, undefined, 'receipts in');
        fake.script({});
        await allSent(session);
        restThenRunTakingOver(fake, thread);
      } finally {
        fake.script({});
      }
    }));

  it('a run that ended before the append was started again releases nothing once resumed (S6.6, S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        // Each append answers once, then holds the rest of the receipts.
        const {session, host, thread} = await drainingForReceipts(
          fake,
          sessions,
          {receiptsHeldAfter: 1},
        );
        startRun(session, host);
        runHeld(session);
        endRun(session, host);
        await appendStartedAgain(session);
        assert.equal(session.resume().ok, true);
        assert.notEqual(inside(session).settleFrom, undefined, 'receipts in');
        fake.script({});
        await receiptsIn(session);
        assert.ok(session.status().waitingForTurn, 'waiting');
        waitsForTeammate(fake, thread);
        // A run started now takes the thread over, so the rest goes first.
        simpleRun(session, host, 'later prompt', 'later answer');
        await allSent(session);
        const keys = written(fake);
        assert.deepEqual(keys.slice(0, EXPECTED.length), EXPECTED);
        assert.equal(keys.length, EXPECTED.length + 4);
      } finally {
        fake.script({});
      }
    }));

  it('a run that ended before the append was started again, with the rest already waiting, releases nothing once resumed (S6.6, S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread} = await drainingWhileWaiting(
          fake,
          sessions,
        );
        startRun(session, host);
        heldAndWaiting(session);
        endRun(session, host);
        await appendStartedAgain(session);
        assert.equal(session.resume().ok, true);
        assert.ok(session.status().waitingForTurn, 'released');
        waitsForTeammate(fake, thread);
        // A run started now takes the thread over, so the rest goes first.
        simpleRun(session, host, 'later prompt', 'later answer');
        await allSent(session);
        const keys = written(fake);
        assert.deepEqual(keys.slice(0, EXPECTED.length), EXPECTED);
        assert.equal(keys.length, EXPECTED.length + 4);
        assert.equal(teammate(fake, thread)?.status, 'superseded');
      } finally {
        fake.script({});
      }
    }));

  it('a run going when a refusal makes the session wait for receipts records the rest first, also when it ends before them (S6.5, S6.6, S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread, answered} = await drainingFirstRun(
          fake,
          sessions,
        );
        const s = inside(session);
        // A run made while paused, before anything waits.
        host.idle = false;
        session.onAgentStart();
        session.onMessageEnd({role: 'user', content: 'held prompt'});
        runHeld(session);
        assert.equal(s.settleFrom, undefined, 'waiting for receipts');
        assert.equal(s.store.state.guardFrom, undefined, 'waiting');
        // A teammate takes over pi's first turn, which Delta still runs:
        // the reply comes back refused, and the `idle` after it is held.
        fake.teammateTurn(thread, 'running');
        fake.script({receiptsHeldAfter: answered + 1});
        await waitFor(() => s.settleFrom !== undefined, 'the reply refused');
        assert.deepEqual(dispositions(fake, 'first answer'), ['fenced']);
        session.onMessageEnd(answer('held answer'));
        host.idle = true;
        session.onAgentSettled({aborted: false});
        assert.equal(session.resume().ok, true);
        fake.script({});
        await allSent(session);
        assert.deepEqual(dispositions(fake, 'first answer'), [
          'fenced',
          'recorded',
        ]);
        assert.ok(
          recordedAt(fake, 'first answer') < recordedAt(fake, 'held answer'),
        );
        assert.equal(teammate(fake, thread)?.status, 'superseded');
      } finally {
        fake.script({});
      }
    }));

  it('without a run made while paused, the rest still waits once resumed (S6.6, S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread} = await drainingWhileWaiting(
          fake,
          sessions,
        );
        assert.equal(session.resume().ok, true);
        assert.ok(session.status().waitingForTurn, 'released');
        waitsForTeammate(fake, thread);
        // A run started now takes the thread over, so the rest goes first.
        simpleRun(session, host, 'next prompt', 'next answer');
        await allSent(session);
        restThenRunTakingOver(fake, thread);
      } finally {
        fake.script({});
      }
    }));
  it('a run made while receipts are awaited records the rest first, also when the receipts arrive before the resume (S6.6, S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        // The watch's report is held too, so the drain stays open once the
        // receipts are in: unreported, the rest still counts as sendable.
        const {session, host, thread} = await drainingForReceipts(
          fake,
          sessions,
          {receiptsHeld: true, watchTurnHeld: true},
        );
        const s = inside(session);
        startRun(session, host);
        runHeld(session);
        endRun(session, host);
        fake.script({watchTurnHeld: true});
        await waitFor(() => s.settleFrom === undefined, 'the receipts in');
        assert.ok(s.pauseDraining, 'the drain over');
        assert.notEqual(s.store.state.guardFrom, undefined, 'released');
        waitsForTeammate(fake, thread);
        assert.equal(session.resume().ok, true);
        await allSent(session);
        restThenRunTakingOver(fake, thread);
      } finally {
        fake.script({});
      }
    }));
  it('a run going when the append is started again while receipts are awaited records the rest first, also when it ends before the resume (S6.6, S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        // Each append answers once, then holds the rest of the receipts.
        const {session, host, thread} = await drainingForReceipts(
          fake,
          sessions,
          {receiptsHeldAfter: 1},
        );
        startRun(session, host);
        runHeld(session);
        await appendStartedAgain(session);
        endRun(session, host);
        assert.equal(session.resume().ok, true);
        assert.notEqual(inside(session).settleFrom, undefined, 'receipts in');
        fake.script({});
        await allSent(session);
        restThenRunTakingOver(fake, thread);
      } finally {
        fake.script({});
      }
    }));

  it('a run going when the append is started again, with the rest already waiting, records the rest first, also when it ends before the resume (S6.6, S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread} = await drainingWhileWaiting(
          fake,
          sessions,
        );
        startRun(session, host);
        heldAndWaiting(session);
        await appendStartedAgain(session);
        endRun(session, host);
        assert.notEqual(inside(session).store.state.guardFrom, undefined);
        waitsForTeammate(fake, thread);
        assert.equal(session.resume().ok, true);
        await allSent(session);
        restThenRunTakingOver(fake, thread);
      } finally {
        fake.script({});
      }
    }));

  it('a refusal while paused, with no run made since, leaves the rest waiting once resumed (S6.5, S6.6, S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread, answered} = await drainingFirstRun(
          fake,
          sessions,
        );
        const s = inside(session);
        // A teammate takes over pi's first turn, which Delta still runs:
        // the reply comes back refused, and the `idle` after it is held.
        fake.teammateTurn(thread, 'running');
        fake.script({receiptsHeldAfter: answered + 1});
        await waitFor(() => s.settleFrom !== undefined, 'the reply refused');
        assert.deepEqual(dispositions(fake, 'first answer'), ['fenced']);
        assert.equal(session.resume().ok, true);
        assert.notEqual(s.settleFrom, undefined, 'receipts in');
        fake.script({});
        await receiptsIn(session);
        assert.ok(session.status().waitingForTurn, 'released');
        assert.equal(teammate(fake, thread)?.status, 'running', 'taken over');
        assert.deepEqual(dispositions(fake, 'first answer'), ['fenced']);
        // A run started now takes the thread over, so the rest goes first.
        simpleRun(session, host, 'later prompt', 'later answer');
        await allSent(session);
        assert.deepEqual(dispositions(fake, 'first answer'), [
          'fenced',
          'recorded',
        ]);
        assert.ok(
          recordedAt(fake, 'first answer') < recordedAt(fake, 'later answer'),
        );
      } finally {
        fake.script({});
      }
    }));

  it('a run made once the append has stopped by itself leaves the rest waiting at resume (S6.6, S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread} = await drainingWhileWaiting(
          fake,
          sessions,
        );
        const s = inside(session);
        // Each append started again fails, until the sender gives up. Its
        // teardown waits behind the pause's sending.
        fake.script({watchTurnHeld: true, failFirst: {append: 100}});
        process.kill(s.sender.pid as number, 'SIGTERM');
        await waitFor(
          () => s.sender !== undefined && !s.sender.canSend,
          'the append stopped by itself',
        );
        fake.script({watchTurnHeld: true});
        startRun(session, host);
        heldAndWaiting(session);
        endRun(session, host);
        assert.equal(session.resume().ok, true);
        // Still saved as waiting, so status and exit say so until reconnected.
        assert.notEqual(s.store.state.guardFrom, undefined, 'released');
        fake.script({});
        // A connection the held run asked for while the pause still sent
        // goes first, then resume's teardown and its own connection.
        await queueRun(session);
        await waitFor(() => session.status().waitingForTurn, 'waiting again');
        waitsForTeammate(fake, thread);
        await newRunLetsRestGo(fake, session, host, 2);
      } finally {
        fake.script({});
      }
    }));

  it('a run going when the append is started again, with the turn that waits already in Delta, records that turn first once resumed (S6.6, S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        // Delta stores pi's first run but prints no receipt, and the watch
        // doesn't say so: the run waits once the append is started again.
        fake.script({watchTurnHeld: true});
        const {session, host} = privateSession(fake, sessions, LONG_DRAIN);
        assert.equal(await session.connect(), true);
        await drained(session);
        const thread = session.status().threadId as string;
        const s = inside(session);
        fake.script({watchTurnHeld: true, silentReceipts: true});
        startRun(session, host);
        const first = s.store.state.openTurn.sequence as number;
        endRun(session, host);
        await waitFor(() => turn(fake)?.status === 'finished', 'run stored');
        fake.teammateTurn(thread, 'running');
        await appendStartedAgain(session);
        assert.equal(s.store.state.guardFrom, first);
        // A watch started now reports what Delta has of this session.
        const lost = s.watch;
        process.kill(lost.pid as number, 'SIGKILL');
        await waitFor(
          () =>
            s.watch !== undefined &&
            s.watch !== lost &&
            s.readyProducer?.nextSequence > s.store.state.sentThrough,
          'a watch reporting the run stored',
        );
        assert.equal(session.pause().ok, true);
        await waitFor(() => s.pauseDraining, 'the pause draining');
        host.idle = false;
        session.onAgentStart();
        session.onMessageEnd({role: 'user', content: 'held prompt'});
        heldAndWaiting(session);
        // Nothing after what Delta has starts a turn but the held run.
        await appendStartedAgain(session);
        session.onMessageEnd(answer('held answer'));
        host.idle = true;
        session.onAgentSettled({aborted: false});
        // Answered again before resume hands both runs to the append.
        fake.script({watchTurnHeld: true});
        assert.equal(session.resume().ok, true);
        assert.equal(s.store.state.guardFrom, undefined, 'still waiting');
        fake.script({});
        await allSent(session);
        assert.equal(teammate(fake, thread)?.status, 'superseded');
        assert.ok(recordedAt(fake, 'held answer') >= 0, 'the run recorded');
      } finally {
        fake.script({});
      }
    }));

  it('a run made once the append has stopped by itself, while receipts are awaited, leaves the rest waiting at resume (S6.6, S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread} = await bothWaitsDraining(fake, sessions);
        await appendHalts(fake, session, {receiptsHeld: true});
        startRun(session, host);
        heldAndWaiting(session);
        endRun(session, host);
        await offlineTurnStillWaits(fake, session, host, thread);
      } finally {
        fake.script({});
      }
    }));

  it('a run going when the append stops by itself, while receipts are awaited, leaves the rest waiting at resume once it has ended (S6.6, S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread} = await bothWaitsDraining(fake, sessions);
        startRun(session, host);
        heldAndWaiting(session);
        await appendHalts(fake, session, {receiptsHeld: true});
        endRun(session, host);
        await offlineTurnStillWaits(fake, session, host, thread);
      } finally {
        fake.script({});
      }
    }));
});

describe('a run made while paused, resumed once the pause has stopped sending', () => {
  it('a run made then leaves the rest waiting at resume (S6.6, S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread} = await stoppedWhileWaiting(
          fake,
          sessions,
        );
        const s = inside(session);
        startRun(session, host);
        runHeld(session);
        endRun(session, host);
        assert.equal(session.resume().ok, true);
        // Still saved as waiting, so status and exit say so until reconnected.
        assert.notEqual(s.store.state.guardFrom, undefined, 'released');
        await waitFor(() => session.status().waitingForTurn, 'waiting again');
        waitsForTeammate(fake, thread);
        await newRunLetsRestGo(fake, session, host, 2);
      } finally {
        fake.script({});
      }
    }));

  it('a run made while the pause still sent leaves the rest waiting at resume once the pause has stopped sending (S6.6, S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread} = await titleDrainWhileWaiting(
          fake,
          sessions,
        );
        const s = inside(session);
        startRun(session, host);
        heldAndWaiting(session);
        endRun(session, host);
        // The title's receipt leaves nothing that can be sent: the drain
        // ends with it, and the pause stops the session's processes.
        fake.script({});
        await waitFor(() => session.status().connection === 'paused', 'paused');
        assert.equal(s.sender, undefined, 'still sending');
        assert.notEqual(s.store.state.guardFrom, undefined, 'not waiting');
        assert.equal(session.resume().ok, true);
        assert.notEqual(s.store.state.guardFrom, undefined, 'released');
        await waitFor(() => session.status().waitingForTurn, 'waiting again');
        assert.equal(teammate(fake, thread)?.status, 'running', 'taken over');
        assert.deepEqual(dispositions(fake, 'answered offline'), []);
        simpleRun(session, host, 'later prompt', 'later answer');
        await allSent(session);
        const at = (text: string) => recordedAt(fake, text);
        assert.ok(at('answered offline') >= 0, 'the rest recorded');
        assert.ok(at('answered offline') < at('next answer'));
        assert.ok(at('next answer') < at('later answer'));
      } finally {
        fake.script({});
      }
    }));
});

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

describe('a refusal from the append a pause is stopping', () => {
  it('notes nothing about a run made while paused (S6.5, S6.6, S9.1)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, host, thread, answered} = await firstRunPaused(
          fake,
          sessions,
          SLOW_STOP,
        );
        const s = inside(session);
        const append = s.sender.pid as number;
        // A teammate takes over pi's first turn, which Delta still runs.
        fake.teammateTurn(thread, 'running');
        await waitFor(() => s.sender === undefined, 'the append stopping');
        startRun(session, host);
        runHeld(session);
        // The reply comes back refused, and the `idle` after it is held
        // until the append is killed.
        fake.script({receiptsHeldAfter: answered + 1});
        await waitFor(
          () => s.store.fencedRecords().length > 0,
          'the reply refused',
        );
        assert.deepEqual(dispositions(fake, 'first answer'), ['fenced']);
        process.kill(append, 'SIGKILL');
        await waitFor(() => session.status().connection === 'paused', 'paused');
        assert.equal(s.settleFrom, undefined, 'waiting for receipts');
        assert.equal(s.heldWhileSettling, false, 'the run noted');
        endRun(session, host);
        assert.equal(session.resume().ok, true);
        fake.script({});
        await receiptsIn(session);
        assert.ok(session.status().waitingForTurn, 'released');
        assert.equal(teammate(fake, thread)?.status, 'running', 'taken over');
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
