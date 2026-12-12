// A subagent that starts, and makes a tool call, before its parent session
// knows whether it syncs (SPEC.md L15.18, S11.2 and S11.7), against the fake
// `delta`, with the fake subagent of `subagent-harness.ts`.
//
// The session learns its mode by examining the checkout (`detectCheckout`).
// These tests hold that examination until the test lets it go, so the mode
// stays unknown for as long as the subagent needs, with nothing to race.

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {
  contiguous,
  type FakeDelta,
  REPO_CHECKOUT,
  simpleRun,
  waitFor,
  withFake,
} from './helpers.ts';
import {
  childDone,
  childRecords,
  childThreads,
  entryOf,
  kinds,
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

/** What the subagent said and was asked, in the order Delta recorded it. */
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

/** The parent has begun a run of its own, so it has a thread to get. */
function parentWithRun(parent: Parent): void {
  simpleRun(parent.session, parent.host, 'parent prompt', 'parent answer');
}

/** The statuses Delta recorded for one of the subagent's tool calls. */
function toolStatuses(fake: FakeDelta, toolCallId: string): string[] {
  return childRecords(fake, 'child-1')
    .filter(
      (r) =>
        r.disposition === 'recorded' &&
        (r.update as {toolCallId?: string}).toolCallId === toolCallId,
    )
    .map((r) => (r.update as {status: string}).status);
}

/** The tool calls Delta was told to attribute edits to. */
function capturedCalls(fake: FakeDelta): string[] {
  return (fake.state().captures ?? []).map((c) => c.toolCallId);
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

describe('a subagent that starts before its session knows its mode', () => {
  it('records it once the session turns out to sync, with what it said meanwhile in order and once (L15.18, S11.1, S11.2)', async () => {
    await withFake(async (fake, sessions) => {
      const held = heldMode(fake);
      const parent = startParent(fake, sessions, {
        detectCheckout: held.detectCheckout,
      });
      parentWithRun(parent);
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('Look into the parser');
      child.answer('First finding');
      await child.tool('c-1', 'read', {path: 'parser.ts'});
      child.toolEnd('c-1', 'read', 'the parser');
      child.answer('Second finding');

      // Nothing of it exists while the mode is unknown: what it said waits.
      assert.equal(parent.session.status().mode, undefined, 'mode unknown');
      assertNothingOf(fake, 'child-1');
      assert.equal(parent.recorder.status().state, 'on');
      assert.equal(
        (parent.recorder.status() as {recorded: number}).recorded,
        0,
      );

      held.release();
      // The mode is known; it syncs, so its recording starts and the rest of
      // what it says goes straight to its controller.
      await waitFor(
        () => entryOf(parent, 'child-1')?.session !== undefined,
        'the subagent’s recording started',
      );
      child.answer('Third finding');
      child.settle();
      await waitFor(
        () => fake.producer('child-1')?.turn?.status === 'finished',
        'the subagent’s turn finished',
      );
      await childDone(parent);

      const parentThread = parent.session.status().threadId as string;
      assert.ok(parentThread, 'the session got its thread');
      const [thread, ...more] = childThreads(fake, parentThread);
      assert.ok(thread, 'a child thread of the session’s thread');
      assert.equal(more.length, 0);
      assert.equal(thread.title, 'Look into the parser');
      const create = fake
        .calls()
        .find((c) => c.includes('create') && c.includes('child-1'));
      assert.ok(create?.includes('--parent'));
      assert.ok(create?.includes(parentThread));

      // Every line once and in the order it was said, whether it was said
      // before or after the mode was known.
      assert.deepEqual(said(fake, 'child-1'), [
        'Look into the parser',
        'First finding',
        'Second finding',
        'Third finding',
      ]);
      const records = childRecords(fake, 'child-1');
      assert.ok(contiguous(records.map((r) => r.sequence)));
      assert.ok(records.every((r) => r.disposition === 'recorded'));
      assert.deepEqual(
        kinds(records).filter((k) => k !== 'session_info_update'),
        [
          'running',
          'user_message',
          'agent_message',
          'tool',
          'tool',
          'tool',
          'agent_message',
          'agent_message',
          'idle',
        ],
      );
      assert.deepEqual(parent.notes, []);
      assert.deepEqual(parent.host.notes, []);
      await shutdown(parent);
    });
  });

  it('does not make its first tool call wait, and its edits are attributed to no call, though a later call is (L15.18, S11.7, S11.4, L15.13)', async () => {
    await withFake(async (fake, sessions) => {
      const held = heldMode(fake);
      const parent = startParent(fake, sessions, {
        detectCheckout: held.detectCheckout,
      });
      parentWithRun(parent);
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('Edit two files');
      // A call that could write files: with the mode known it would wait for
      // the subagent's thread (S11.7). pi is given nothing to wait for.
      const early = child.callTool('c-1', 'write', {
        path: 'a.txt',
        content: 'x',
      });
      assert.equal(early, undefined, 'pi runs the tool at once');
      assert.equal(parent.session.status().mode, undefined, 'mode unknown');

      // The tool is still running when the mode becomes known, and keeps
      // running until the subagent's thread has what it needs.
      held.release();
      const parentThread = await parentReady(parent);
      await waitFor(
        () =>
          childThreads(fake, parentThread)[0]?.worktrees?.[0] !== undefined &&
          toolStatuses(fake, 'c-1').includes('in_progress'),
        'the subagent’s thread has the session’s worktree and its first call',
      );
      child.toolEnd('c-1', 'write', 'written');
      // The same kind of call once the mode is known is handed to Delta, so
      // that its edits are attributed to it.
      const late = child.callTool('c-2', 'write', {
        path: 'b.txt',
        content: 'y',
      });
      assert.ok(late, 'pi waits for the call to be told to Delta');
      await late;
      child.toolEnd('c-2', 'write', 'written');
      child.answer('done');
      child.settle();
      await childDone(parent);

      assert.deepEqual(capturedCalls(fake), ['c-2'], 'only the later call');
      const [thread] = childThreads(fake, parentThread);
      const mine = (fake.state().captures ?? []).find(
        (c) => c.toolCallId === 'c-2',
      );
      assert.equal(mine?.externalId, 'child-1');
      assert.equal(mine?.threadId, thread?.id);
      // The first call itself was recorded all the same, once, in full.
      assert.deepEqual(toolStatuses(fake, 'c-1'), [
        'pending',
        'in_progress',
        'completed',
      ]);
      await shutdown(parent);
    });
  });

  it('records nothing of it when the session turns out not to sync (L15.18, S11.2)', async () => {
    await withFake(async (fake, sessions) => {
      const held = heldMode(fake);
      const parent = startParent(fake, sessions, {
        manual: true,
        detectCheckout: held.detectCheckout,
      });
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('A task in a session that turns out manual');
      child.answer('Said while the mode was unknown');
      const early = child.callTool('c-1', 'write', {
        path: 'a.txt',
        content: 'x',
      });
      assert.equal(early, undefined, 'pi runs the tool at once');
      child.toolEnd('c-1', 'write', 'written');

      held.release();
      await parent.session.whenModeReady();
      assert.equal(parent.session.status().mode, 'manual');
      // Said afterwards, it is not kept either.
      child.answer('Said once the mode was known');
      child.settle();
      await shutdown(parent);

      assertNothingOf(fake, 'child-1');
      assert.deepEqual(capturedCalls(fake), []);
      assert.deepEqual(parent.recorder.status(), {
        state: 'on',
        recorded: 0,
        recording: 0,
        failed: 0,
        waiting: 0,
      });
    });
  });

  it('records nothing of it when the session is paused, and keeps nothing for later (L15.18, S11.2)', async () => {
    await withFake(async (fake, sessions) => {
      // The pause is kept across restarts (S9.2): the session opens paused.
      const before = startParent(fake, sessions, {pid: 3_999_970});
      await parentReady(before);
      assert.equal(before.session.pause().ok, true);
      await waitFor(
        () => before.session.status().connection === 'paused',
        'the session paused',
      );
      await shutdown(before);

      const held = heldMode(fake);
      const parent = startParent(fake, sessions, {
        pid: 3_999_971,
        detectCheckout: held.detectCheckout,
      });
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('A task in a session that turns out paused');
      const early = child.callTool('c-1', 'write', {
        path: 'a.txt',
        content: 'x',
      });
      assert.equal(early, undefined, 'pi runs the tool at once');
      child.toolEnd('c-1', 'write', 'written');

      held.release();
      await parent.session.whenModeReady();
      assert.equal(parent.session.status().connection, 'paused');
      // Resuming afterwards doesn't record what it already said, or the rest.
      assert.equal(parent.session.resume().ok, true);
      child.answer('Said once the session was paused');
      child.settle();
      await shutdown(parent);

      assertNothingOf(fake, 'child-1');
      assert.deepEqual(capturedCalls(fake), []);
      assert.deepEqual(parent.recorder.status(), {
        state: 'on',
        recorded: 0,
        recording: 0,
        failed: 0,
        waiting: 0,
      });
    });
  });

  it('continues a recorded subagent resumed in that moment in its thread at once, with its first tool call unattributed (L15.18, S11.5, S11.7)', async () => {
    await withFake(async (fake, sessions) => {
      const before = startParent(fake, sessions, {pid: 3_999_972});
      await parentReady(before);
      const run = new Subagent('child-1', before.root).load(before.registry);
      run.start('Before pi exited');
      run.answer('Said before pi exited');
      await waitFor(
        () => said(fake, 'child-1').includes('Said before pi exited'),
        'what it said reached Delta',
      );
      // pi exits: the run is cut off, and its turn ended in Delta (S11.5).
      await shutdown(before);

      // pi opens the session again, and resumes the run from its session
      // file before the new session has examined its checkout.
      const held = heldMode(fake);
      const parent = startParent(fake, sessions, {
        pid: 3_999_973,
        detectCheckout: held.detectCheckout,
      });
      const resumed = new Subagent('child-1', parent.root).load(
        parent.registry,
      );
      resumed.entries = [{type: 'message'}, {type: 'message'}];
      resumed.start('Continue where you left off');
      assert.equal(parent.session.status().mode, undefined, 'mode unknown');
      // Recorded because it was, whatever the session's mode turns out to
      // be: its controller is there, and its prompt reaches its thread.
      assert.ok(entryOf(parent, 'child-1')?.session, 'recording continues');
      await waitFor(
        () => said(fake, 'child-1').includes('Continue where you left off'),
        'the resumed run reached its thread before the mode was known',
      );
      assert.equal(
        parent.session.status().mode,
        undefined,
        'mode still unknown',
      );
      const early = resumed.callTool('c-1', 'write', {
        path: 'a.txt',
        content: 'x',
      });
      assert.equal(early, undefined, 'pi runs the tool at once');
      resumed.toolEnd('c-1', 'write', 'written');

      held.release();
      resumed.answer('Finished after pi opened it again');
      resumed.settle();
      await waitFor(
        () => fake.producer('child-1')?.turn?.status === 'finished',
        'the resumed run finished',
      );
      await childDone(parent);

      assert.deepEqual(said(fake, 'child-1'), [
        'Before pi exited',
        'Said before pi exited',
        'Continue where you left off',
        'Finished after pi opened it again',
      ]);
      assert.ok(
        contiguous(childRecords(fake, 'child-1').map((r) => r.sequence)),
      );
      const parentThread = parent.session.status().threadId as string;
      assert.equal(childThreads(fake, parentThread).length, 1);
      assert.deepEqual(capturedCalls(fake), []);
      await shutdown(parent);
    });
  });

  it('records a subagent that started unpaused although the session was paused before its mode was known, and keeps recording while it stays paused (L15.18, S11.2)', async () => {
    await withFake(async (fake, sessions) => {
      const held = heldMode(fake);
      const parent = startParent(fake, sessions, {
        detectCheckout: held.detectCheckout,
      });
      parentWithRun(parent);
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('Started before the pause');
      child.answer('Said before the pause');
      assert.equal(parent.session.pause().message, 'Delta paused.');

      held.release();
      await parent.session.whenModeReady();
      assert.equal(parent.session.status().connection, 'paused');
      // The session sent what it had before the pause, and so has a thread
      // for the subagent's, which records although the session stays paused.
      await waitFor(
        () => said(fake, 'child-1').includes('Said before the pause'),
        'the subagent’s thread has what it said before the pause',
      );
      child.answer('Said while paused');
      child.settle();
      await waitFor(
        () => fake.producer('child-1')?.turn?.status === 'finished',
        'the subagent’s turn finished',
      );
      await childDone(parent);

      assert.deepEqual(said(fake, 'child-1'), [
        'Started before the pause',
        'Said before the pause',
        'Said while paused',
      ]);
      const parentThread = parent.session.status().threadId as string;
      assert.equal(childThreads(fake, parentThread).length, 1);
      assert.equal(parent.session.status().connection, 'paused');
      await shutdown(parent);
    });
  });

  it('keeps what a subagent started before a pause says in its journal while the session has no thread, and sends it once the session is resumed (L15.18, S11.2)', async () => {
    await withFake(async (fake, sessions) => {
      const held = heldMode(fake);
      // Nothing of the session's own is waiting to be sent, so a pause
      // leaves it without a thread to put the subagent's under.
      const parent = startParent(fake, sessions, {
        detectCheckout: held.detectCheckout,
      });
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('Started before the pause');
      assert.equal(parent.session.pause().message, 'Delta paused.');

      held.release();
      await parent.session.whenModeReady();
      child.answer('Said while paused');
      child.settle();
      // Journalled, not lost; nothing of it reaches Delta while paused.
      await waitFor(
        () => stateFiles(fake, 'child-1').length > 0,
        'the subagent’s journal',
      );
      assert.equal(parent.session.status().threadId, undefined);
      assert.equal(fake.producer('child-1'), undefined);

      assert.equal(parent.session.resume().ok, true);
      await waitFor(
        () => fake.producer('child-1')?.turn?.status === 'finished',
        'the subagent’s turn sent after the resume',
      );
      await childDone(parent);
      assert.deepEqual(said(fake, 'child-1'), [
        'Started before the pause',
        'Said while paused',
      ]);
      assert.ok(
        contiguous(childRecords(fake, 'child-1').map((r) => r.sequence)),
      );
      await shutdown(parent);
    });
  });

  it('records nothing of a subagent that started while the session was paused, though the session is resumed before its mode is known (L15.18, S11.2)', async () => {
    await withFake(async (fake, sessions) => {
      const held = heldMode(fake);
      const parent = startParent(fake, sessions, {
        detectCheckout: held.detectCheckout,
      });
      parentWithRun(parent);
      assert.equal(parent.session.pause().message, 'Delta paused.');
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('Started while paused');
      assert.equal(parent.session.resume().ok, true);
      child.answer('Said after the resume');

      held.release();
      await parent.session.whenModeReady();
      assert.notEqual(parent.session.status().connection, 'paused');
      child.answer('Said once the mode was known');
      child.settle();
      await waitFor(
        () => parent.session.status().connection === 'connected',
        'the session connected',
      );
      await shutdown(parent);

      assertNothingOf(fake, 'child-1');
      assert.deepEqual(parent.recorder.status(), {
        state: 'on',
        recorded: 0,
        recording: 0,
        failed: 0,
        waiting: 0,
      });
    });
  });

  it('records nothing of a subagent that started while a pause was waiting for the session’s run to end (L15.18, S11.2)', async () => {
    await withFake(async (fake, sessions) => {
      const held = heldMode(fake);
      const parent = startParent(fake, sessions, {
        detectCheckout: held.detectCheckout,
      });
      parent.host.idle = false;
      parent.session.onAgentStart();
      assert.equal(
        parent.session.pause().message,
        'Delta will pause when the current turn finishes.',
      );
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('Started while the pause was pending');

      held.release();
      await parent.session.whenModeReady();
      child.answer('Said once the mode was known');
      child.settle();
      parent.host.idle = true;
      parent.session.onAgentSettled({aborted: false});
      await shutdown(parent);

      assertNothingOf(fake, 'child-1');
    });
  });
});
