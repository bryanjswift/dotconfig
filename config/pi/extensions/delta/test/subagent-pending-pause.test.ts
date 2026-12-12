// A subagent that starts while `/delta pause` waits for the session's run to
// end (SPEC.md S9.3, S11.2), in a session that already knows its mode, against
// the fake `delta`, with the fake subagent of `subagent-harness.ts`.
//
// `subagent-before-mode.test.ts` covers the same pause for a session that
// doesn't know its mode yet.

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {type FakeDelta, sleep, waitFor, withFake} from './helpers.ts';
import {
  childThreads,
  type Parent,
  parentReady,
  recordedTexts,
  Subagent,
  shutdown,
  startParent,
  stateFiles,
} from './subagent-harness.ts';

/**
 * Two of the extension's own time limits, made long so that neither runs out
 * on a loaded machine and only a wrong decision shows:
 * `captureStartTimeoutMs`, which a recorded subagent's tool call waits for
 * `delta` within, and `pauseDrainMs`, which a pause that takes effect sends
 * the rest of the run within.
 */
const TIMING = {captureStartTimeoutMs: 15_000, pauseDrainMs: 15_000};

/** The session's own run is under way: it has an open turn to pause in. */
function beginRun(parent: Parent, prompt: string): void {
  parent.host.idle = false;
  parent.session.onAgentStart();
  parent.session.onMessageEnd({role: 'user', content: prompt});
}

/**
 * The session's model says something and calls the tool that starts
 * subagents, which leaves the run open: a reply sent during the run.
 */
function replyAndDispatch(parent: Parent, text: string): void {
  parent.session.onMessageEnd({
    role: 'assistant',
    content: [
      {type: 'text', text},
      {type: 'toolCall', id: 'd-1', name: 'dispatch', arguments: {}},
    ],
    stopReason: 'toolUse',
  });
  parent.session.onToolStart({
    toolCallId: 'd-1',
    toolName: 'dispatch',
    args: {},
  });
}

/** The tool that starts subagents returns, and the run ends with `answer`. */
function endRun(parent: Parent, answer: string): void {
  parent.session.onToolEnd({
    toolCallId: 'd-1',
    toolName: 'dispatch',
    result: {content: [{type: 'text', text: 'dispatched'}]},
    isError: false,
  });
  parent.session.onMessageEnd({
    role: 'toolResult',
    content: [{type: 'text', text: 'dispatched'}],
  });
  parent.session.onMessageEnd({
    role: 'assistant',
    content: [{type: 'text', text: answer}],
    stopReason: 'stop',
  });
  parent.host.idle = true;
  parent.session.onAgentSettled({aborted: false});
}

/** Nothing of the subagent exists in Delta or on this computer. */
function assertNothingOf(fake: FakeDelta, sessionId: string): void {
  assert.deepEqual(stateFiles(fake, sessionId), [], 'no state or journal');
  assert.equal(fake.producer(sessionId), undefined, 'no thread');
  assert.deepEqual(
    fake.calls().filter((c) => c.some((a) => a.includes(sessionId))),
    [],
    'no command about it',
  );
}

const NOT_RECORDING = {
  state: 'on',
  recorded: 0,
  recording: 0,
  failed: 0,
  waiting: 0,
};

/** The subagent makes a tool call that could write, then answers. */
function subagentWorks(child: Subagent, answer: string): void {
  // A call that could write files waits for a recorded subagent's thread
  // (S11.7); pi is given nothing to wait for when it isn't recorded.
  const call = child.callTool('c-1', 'write', {path: 'a.txt', content: 'x'});
  assert.equal(call, undefined, 'pi runs the tool at once');
  child.toolEnd('c-1', 'write', 'written');
  child.answer(answer);
}

/** Shuts the parent down also when `body` throws. */
async function guarded(parent: Parent, body: () => Promise<void>) {
  try {
    await body();
  } finally {
    await shutdown(parent);
  }
}

describe('a subagent that starts while a pause waits for the session’s run to end', () => {
  it('records nothing, and none of it later, though the session’s own run goes on being sent until the pause takes effect and the session is resumed (S11.2, S9.3)', async () => {
    await withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions, {timing: TIMING});
      await guarded(parent, async () => {
        await parentReady(parent);
        await parent.session.whenModeReady();
        const parentThread = parent.session.status().threadId as string;

        beginRun(parent, 'second prompt');
        assert.equal(
          parent.session.pause().message,
          'Delta will pause when the current turn finishes.',
        );
        assert.equal(parent.session.status().pausePending, true);

        // The session's own run is still being sent: the pause has not taken
        // effect (S9.3). Reading that from Delta, not from the session's
        // state, shows both things side by side.
        replyAndDispatch(parent, 'said while the pause was pending');
        const child = new Subagent('child-1', parent.root).load(
          parent.registry,
        );
        child.start('Started while the pause was pending');
        await waitFor(
          () =>
            recordedTexts(fake, 'session-1').includes(
              'said while the pause was pending',
            ),
          'the session’s own reply reached Delta during the run',
        );
        assert.equal(parent.session.status().connection, 'connected');

        subagentWorks(child, 'Said before the pause took effect');
        child.settle();

        // The run ends, and the pause takes effect.
        endRun(parent, 'the end of the run');
        await waitFor(
          () => parent.session.status().connection === 'paused',
          'the pause took effect',
        );
        await waitFor(
          () => fake.producer('session-1')?.turn?.status === 'finished',
          'the session’s turn finished before the pause',
        );
        assert.ok(
          recordedTexts(fake, 'session-1').includes('the end of the run'),
        );

        // Resumed later, the session sends again; the subagent is still
        // nobody's business, and a further run of it, made once the session
        // is connected and not paused, isn't recorded either.
        assert.equal(parent.session.resume().ok, true);
        await waitFor(
          () =>
            parent.session.status().connection === 'connected' &&
            parent.session.status().queued === 0,
          'the session connected again with nothing left to send',
        );
        child.run(
          'Asked after the session was resumed',
          'Said after the session was resumed',
        );
        // A wrong recording writes its files as the run starts; the wait
        // gives a wrong send the time to reach Delta as well.
        await sleep(300);
        await shutdown(parent);

        assertNothingOf(fake, 'child-1');
        assert.deepEqual(childThreads(fake, parentThread), []);
        assert.deepEqual(parent.recorder.status(), NOT_RECORDING);
        assert.deepEqual(parent.notes, []);
      });
    });
  });

  it('records nothing of it though the pause is cancelled before the run ends, and records one that starts after the cancel (S11.2, S9.3)', async () => {
    await withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions, {timing: TIMING});
      await guarded(parent, async () => {
        await parentReady(parent);
        await parent.session.whenModeReady();
        const parentThread = parent.session.status().threadId as string;

        beginRun(parent, 'second prompt');
        assert.equal(
          parent.session.pause().message,
          'Delta will pause when the current turn finishes.',
        );
        // The session's own run is still sent while the pause is waiting.
        replyAndDispatch(parent, 'said while the pause was pending');
        const first = new Subagent('child-1', parent.root).load(
          parent.registry,
        );
        first.start('Started while the pause was pending');
        await waitFor(
          () =>
            recordedTexts(fake, 'session-1').includes(
              'said while the pause was pending',
            ),
          'the session’s own reply reached Delta during the run',
        );

        // The user changes their mind before the run ends.
        assert.equal(parent.session.resume().ok, true);
        assert.equal(parent.session.status().paused, false);
        assert.equal(parent.session.status().pausePending, false);

        // The first subagent goes on, and is run again; neither is recorded
        // now that the session isn't paused.
        subagentWorks(first, 'Said after the pause was cancelled');
        first.settle();
        first.run('Asked again after the cancel', 'Said again after it');

        // One that starts after the cancel is recorded, as any is.
        const second = new Subagent('child-2', parent.root).load(
          parent.registry,
        );
        second.start('Started after the pause was cancelled');
        second.answer('Said by the second subagent');
        second.settle();
        await waitFor(
          () => fake.producer('child-2')?.turn?.status === 'finished',
          'the second subagent’s turn finished',
        );

        endRun(parent, 'the end of the run');
        await waitFor(
          () =>
            parent.session.status().queued === 0 &&
            recordedTexts(fake, 'session-1').includes('the end of the run'),
          'the session’s own run was sent to its end',
        );
        await waitFor(
          () => fake.producer('session-1')?.turn?.status === 'finished',
          'the session’s turn finished',
        );
        assert.equal(parent.session.status().connection, 'connected');
        await sleep(300);
        await shutdown(parent);

        assertNothingOf(fake, 'child-1');
        const [thread, ...more] = childThreads(fake, parentThread);
        assert.ok(thread, 'the second subagent has a child thread');
        assert.equal(more.length, 0, 'and it is the only one');
        assert.equal(thread.title, 'Started after the pause was cancelled');
        assert.deepEqual(recordedTexts(fake, 'child-2'), [
          'Started after the pause was cancelled',
          'Said by the second subagent',
        ]);
        assert.deepEqual(parent.recorder.status(), {
          ...NOT_RECORDING,
          recorded: 1,
        });
        assert.deepEqual(parent.notes, []);
      });
    });
  });
});
