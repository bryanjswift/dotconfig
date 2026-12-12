// A subagent whose prompt pi refuses and that is prompted again in the same
// subagent session, with `/delta pause` or `/delta resume` in between
// (SPEC.md S11.2, L15.18), against the fake `delta`, with the fake subagent
// of `subagent-harness.ts`. Whether the session is paused counts as it is
// when the subagent's run starts, not when its prompt is submitted.
//
// What a refused prompt looks like to an extension is known from pi's own
// code (`AgentSession.prompt()` in
// `@earendil-works/pi-coding-agent/dist/core/agent-session.js`, pi 1.9.1):
// `_preparePrompt()` runs the `input` handlers first, then
// `_validateModelAndAuth()` throws when there is no model or no auth for it,
// before `_startRun()`, which emits `agent_start` and everything after it.
// So a refused prompt is an `input` event and nothing else, and the prompt
// submitted again is an `input` event followed by its run.
//
// As in `subagent-before-mode.test.ts`, the session learns its mode by
// examining the checkout (`detectCheckout`), and these tests hold that
// examination until the test lets it go.

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {
  type FakeDelta,
  REPO_CHECKOUT,
  simpleRun,
  waitFor,
  withFake,
} from './helpers.ts';
import {
  childRecords,
  childThreads,
  entryOf,
  type Parent,
  parentReady,
  root,
  Subagent,
  shutdown,
  startParent,
  stateFiles,
} from './subagent-harness.ts';

/** An examination of the checkout that ends when `release` is called. */
function heldMode(fake: FakeDelta) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    release,
    detectCheckout: async () => {
      await held;
      return REPO_CHECKOUT(root(fake));
    },
  };
}

/**
 * Runs `body`, then lets the mode go and shuts the parent down, also when
 * `body` throws: a failing assertion must not leave the examination held,
 * which would make the session's shutdown wait out its whole flush time.
 */
async function guarded(
  parent: Parent,
  held: {release: () => void} | undefined,
  body: () => Promise<void>,
): Promise<void> {
  try {
    await body();
  } finally {
    held?.release();
    await shutdown(parent);
  }
}

const PROMPT = 'Look into the parser';

/** pi refuses the prompt (no model, no auth): only `input` reaches us. */
function refused(child: Subagent): void {
  child.emit('input', {text: PROMPT, source: 'extension'});
}

/** The prompt is submitted again, and this time its run starts and ends. */
function retried(child: Subagent, answer: string): void {
  child.start(PROMPT);
  child.answer(answer);
  child.settle();
}

/**
 * The prompt is submitted again and pi hasn't started its run yet: between
 * the `input` handlers and `agent_start` pi checks the model and its auth
 * and runs the `before_agent_start` handlers, all of which it awaits, so a
 * `/delta pause` or `/delta resume` can come in between.
 */
function submittedAgain(child: Subagent): void {
  child.emit('input', {text: PROMPT, source: 'extension'});
}

/** The run of a prompt already submitted (`submittedAgain`) starts. */
function runStarts(child: Subagent): void {
  child.idle = false;
  child.emit('agent_start');
}

/** The run that has started (`runStarts`) goes on and ends. */
function runEnds(child: Subagent, answer: string): void {
  const user = {role: 'user', content: PROMPT};
  child.emit('message_start', {message: user});
  child.emit('message_end', {message: user});
  child.answer(answer);
  child.settle();
}

/** What the subagent was asked and said, in the order Delta recorded it. */
function said(fake: FakeDelta, sessionId: string): string[] {
  return childRecords(fake, sessionId)
    .filter(
      (r) =>
        r.disposition === 'recorded' &&
        ['user_message', 'agent_message'].includes(
          r.update.sessionUpdate as string,
        ),
    )
    .map(
      (r) => (r.update as {content: {text?: string}[]}).content[0]?.text ?? '',
    );
}

/** The recorder's decision for the subagent. */
function decision(parent: Parent, sessionId: string): unknown {
  return (entryOf(parent, sessionId) as {decision?: unknown} | undefined)
    ?.decision;
}

/**
 * Nothing of the subagent exists in Delta or on this computer. Called once
 * the parent has shut down. A subagent that was wrongly recorded has had its
 * controller made as its run's events reached it, or as they were replayed
 * when the mode became known. The controller saves its state file as it is
 * made and journals the run's start when `agent_start` reaches it, neither
 * waiting on Delta: the first check fails then however slow the machine or
 * `delta` is. The other two show a thread or a `delta` command for it, where
 * it got that far before shutdown gave up.
 */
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

/** Opens a session that an earlier run left paused, with a thread (S9.2). */
async function leftPaused(
  fake: FakeDelta,
  sessions: Parameters<typeof startParent>[1],
): Promise<void> {
  const before = startParent(fake, sessions, {pid: 3_999_960});
  await guarded(before, undefined, async () => {
    await parentReady(before);
    assert.equal(before.session.pause().ok, true);
    await waitFor(
      () => before.session.status().connection === 'paused',
      'the earlier run paused',
    );
  });
}

/** The subagent was recorded once, from its run, under the session's thread. */
async function assertRecorded(fake: FakeDelta, parent: Parent, answer: string) {
  // Decided as the run started, the mode being known by now.
  assert.equal(decision(parent, 'child-1'), 'record');
  await waitFor(
    () => fake.producer('child-1')?.turn?.status === 'finished',
    'the subagent’s turn finished in Delta',
    15_000,
  );
  const parentThread = parent.session.status().threadId as string;
  const [thread, ...more] = childThreads(fake, parentThread);
  assert.ok(thread, 'a child thread of the session’s thread');
  assert.equal(more.length, 0, 'and only one');
  assert.equal(thread.title, PROMPT);
  // The refused prompt left nothing (S11.6): the prompt is there once.
  assert.deepEqual(said(fake, 'child-1'), [PROMPT, answer]);
}

describe('a subagent whose prompt pi refuses before the session knows its mode, prompted again after a pause or resume', () => {
  it('records nothing of one whose run starts after `/delta pause`, when the mode turns out to sync after the retry (S11.2, L15.18)', async () => {
    await withFake(async (fake, sessions) => {
      const held = heldMode(fake);
      const parent = startParent(fake, sessions, {
        detectCheckout: held.detectCheckout,
      });
      await guarded(parent, held, async () => {
        simpleRun(parent.session, parent.host, 'parent prompt', 'answer');
        const child = new Subagent('child-1', parent.root).load(
          parent.registry,
        );
        refused(child);
        assert.equal(parent.session.pause().message, 'Delta paused.');
        assert.equal(parent.session.status().mode, undefined, 'mode unknown');

        retried(child, 'Said after the pause');
        held.release();
        await parent.session.whenModeReady();
        assert.equal(parent.session.status().connection, 'paused');
        // Decided as the session stood when the run started: paused.
        assert.equal(decision(parent, 'child-1'), 'skip');
        await shutdown(parent);

        assertNothingOf(fake, 'child-1');
        assert.deepEqual(parent.recorder.status(), NOT_RECORDING);
        assert.deepEqual(parent.notes, []);
      });
    });
  });

  it('records nothing of one whose run starts while a pause waits for the session’s run to end, though the pause is cancelled before the mode is known (S11.2, L15.18)', async () => {
    await withFake(async (fake, sessions) => {
      const held = heldMode(fake);
      const parent = startParent(fake, sessions, {
        detectCheckout: held.detectCheckout,
      });
      await guarded(parent, held, async () => {
        const child = new Subagent('child-1', parent.root).load(
          parent.registry,
        );
        refused(child);
        parent.host.idle = false;
        parent.session.onAgentStart();
        assert.equal(
          parent.session.pause().message,
          'Delta will pause when the current turn finishes.',
        );
        child.start(PROMPT);
        // The user changes their mind before the session's run ends.
        assert.equal(parent.session.resume().ok, true);
        assert.equal(parent.session.status().paused, false);
        // The subagent's run goes on, the session no longer paused and its
        // mode still unknown: the pause isn't read again at a later event.
        // Its tool call isn't held up (L15.18).
        assert.equal(
          child.callTool('call-1', 'read', {path: 'README.md'}),
          undefined,
          'Delta adds no wait',
        );
        child.toolEnd('call-1', 'read', 'contents');

        held.release();
        await parent.session.whenModeReady();
        child.answer('Said once the mode was known');
        child.settle();
        parent.host.idle = true;
        parent.session.onAgentSettled({aborted: false});
        assert.equal(decision(parent, 'child-1'), 'skip');
        await shutdown(parent);

        assertNothingOf(fake, 'child-1');
        assert.deepEqual(parent.recorder.status(), NOT_RECORDING);
        assert.deepEqual(parent.notes, []);
      });
    });
  });

  it('records one whose run starts after `/delta resume`, in a session that opened paused, when the mode turns out to sync after the retry (S11.2, L15.18)', async () => {
    await withFake(async (fake, sessions) => {
      await leftPaused(fake, sessions);
      const held = heldMode(fake);
      const parent = startParent(fake, sessions, {
        pid: 3_999_961,
        detectCheckout: held.detectCheckout,
      });
      await guarded(parent, held, async () => {
        const child = new Subagent('child-1', parent.root).load(
          parent.registry,
        );
        refused(child);
        assert.equal(parent.session.resume().ok, true);
        assert.equal(parent.session.status().mode, undefined, 'mode unknown');

        retried(child, 'Said after the resume');
        held.release();
        await parent.session.whenModeReady();
        await assertRecorded(fake, parent, 'Said after the resume');
        assert.deepEqual(parent.notes, []);
      });
    });
  });
});

describe('a subagent whose prompt pi refuses before the session knows its mode, prompted again once it knows', () => {
  it('records nothing of one whose run starts after `/delta pause` (S11.2, L15.18)', async () => {
    await withFake(async (fake, sessions) => {
      const held = heldMode(fake);
      const parent = startParent(fake, sessions, {
        detectCheckout: held.detectCheckout,
      });
      await guarded(parent, held, async () => {
        simpleRun(parent.session, parent.host, 'parent prompt', 'answer');
        const child = new Subagent('child-1', parent.root).load(
          parent.registry,
        );
        refused(child);
        held.release();
        await parent.session.whenModeReady();
        // The session syncs, and the subagent, having run nothing, isn't
        // decided yet.
        assert.equal(parent.session.status().mode, 'private');
        assert.equal(decision(parent, 'child-1'), undefined);
        await waitFor(
          () => parent.session.status().connection === 'connected',
          'the session connected',
        );

        assert.equal(parent.session.pause().message, 'Delta paused.');
        retried(child, 'Said after the pause');
        assert.equal(decision(parent, 'child-1'), 'skip');
        await shutdown(parent);

        assertNothingOf(fake, 'child-1');
        assert.deepEqual(parent.recorder.status(), NOT_RECORDING);
        assert.deepEqual(parent.notes, []);
      });
    });
  });

  it('records one whose run starts after `/delta resume`, in a session that opened paused (S11.2, L15.18)', async () => {
    await withFake(async (fake, sessions) => {
      await leftPaused(fake, sessions);
      const held = heldMode(fake);
      const parent = startParent(fake, sessions, {
        pid: 3_999_961,
        detectCheckout: held.detectCheckout,
      });
      await guarded(parent, held, async () => {
        const child = new Subagent('child-1', parent.root).load(
          parent.registry,
        );
        refused(child);
        held.release();
        await parent.session.whenModeReady();
        assert.equal(parent.session.status().connection, 'paused');
        assert.equal(decision(parent, 'child-1'), undefined);

        assert.equal(parent.session.resume().ok, true);
        retried(child, 'Said after the resume');
        await assertRecorded(fake, parent, 'Said after the resume');
        assert.deepEqual(parent.notes, []);
      });
    });
  });
});

describe('a subagent whose prompt pi refuses, prompted again with a pause or resume between that prompt and its run', () => {
  it('records nothing of one whose prompt is submitted again before `/delta pause` and whose run starts after it (S11.2)', async () => {
    await withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await guarded(parent, undefined, async () => {
        await parentReady(parent);
        await parent.session.whenModeReady();
        const child = new Subagent('child-1', parent.root).load(
          parent.registry,
        );
        refused(child);
        submittedAgain(child);
        assert.equal(decision(parent, 'child-1'), undefined);
        assert.equal(parent.session.pause().message, 'Delta paused.');
        runStarts(child);
        // Decided as the run starts, not at a later event of it.
        assert.equal(decision(parent, 'child-1'), 'skip');
        runEnds(child, 'Said after the pause');
        assert.equal(decision(parent, 'child-1'), 'skip');
        await shutdown(parent);

        assertNothingOf(fake, 'child-1');
        assert.deepEqual(parent.recorder.status(), NOT_RECORDING);
        assert.deepEqual(parent.notes, []);
      });
    });
  });

  it('records one whose prompt is submitted again before `/delta resume` and whose run starts after it, in a session that opened paused (S11.2)', async () => {
    await withFake(async (fake, sessions) => {
      await leftPaused(fake, sessions);
      const parent = startParent(fake, sessions, {pid: 3_999_961});
      await guarded(parent, undefined, async () => {
        await parent.session.whenModeReady();
        assert.equal(parent.session.status().connection, 'paused');
        const child = new Subagent('child-1', parent.root).load(
          parent.registry,
        );
        refused(child);
        submittedAgain(child);
        assert.equal(decision(parent, 'child-1'), undefined);
        assert.equal(parent.session.resume().ok, true);
        runStarts(child);
        // Decided as the run starts, not at a later event of it.
        assert.equal(decision(parent, 'child-1'), 'record');
        runEnds(child, 'Said after the resume');
        await assertRecorded(fake, parent, 'Said after the resume');
        assert.deepEqual(parent.notes, []);
      });
    });
  });
});

describe('a subagent whose prompt pi refuses in a session that knows its mode, prompted again after a pause', () => {
  it('records nothing of it, as when the mode was not yet known (S11.2)', async () => {
    await withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await guarded(parent, undefined, async () => {
        await parentReady(parent);
        await parent.session.whenModeReady();
        const child = new Subagent('child-1', parent.root).load(
          parent.registry,
        );
        refused(child);
        assert.equal(decision(parent, 'child-1'), undefined);
        assert.equal(parent.session.pause().message, 'Delta paused.');
        retried(child, 'Said after the pause');
        assert.equal(decision(parent, 'child-1'), 'skip');
        await shutdown(parent);

        assertNothingOf(fake, 'child-1');
        assert.deepEqual(parent.recorder.status(), NOT_RECORDING);
        assert.deepEqual(parent.notes, []);
      });
    });
  });
});
