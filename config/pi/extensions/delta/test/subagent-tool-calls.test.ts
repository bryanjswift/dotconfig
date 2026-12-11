// A subagent's tool calls: attributing their edits, and how long they wait
// for the subagent's thread (SPEC.md sections 11.4 and 11.7), against the fake
// `delta`, with the fake subagent of `subagent-harness.ts`.

import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, describe, it} from 'node:test';
import {simpleRun, sleep, waitFor, withFake} from './helpers.ts';
import {
  childDone,
  childRecords,
  childThreads,
  entryOf,
  parentReady,
  recordedTexts,
  Subagent,
  shutdown,
  startParent,
} from './subagent-harness.ts';

describe('attributing a subagent’s edits', () => {
  it('captures a subagent’s tool calls against its own thread, and not the session’s dispatch call (S11.4, L15.13)', async () => {
    await withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      const parentThread = await parentReady(parent);
      parent.host.idle = false;
      parent.session.onAgentStart();
      assert.equal(
        parent.session.onToolCall({toolCallId: 'p-1', toolName: 'dispatch'}),
        undefined,
        'dispatch is not captured',
      );
      const write = parent.session.onToolCall({
        toolCallId: 'p-2',
        toolName: 'write',
      });
      assert.ok(write, 'other parent calls are');
      await write;
      parent.session.onToolEnd({toolCallId: 'p-2', result: {}, isError: false});

      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('Edit a file');
      await waitFor(
        () =>
          parent.recorder.status().state === 'on' && !!fake.producer('child-1'),
        'the subagent thread',
      );
      await waitFor(
        () => (fake.producer('child-1')?.records.length ?? 0) >= 2,
        'the subagent connected',
      );
      await child.tool('c-1', 'write', {path: 'a.txt', content: 'x'});
      child.toolEnd('c-1', 'write', 'written');
      child.answer('done');
      child.settle();
      await childDone(parent);
      const captures = fake.state().captures ?? [];
      const [thread] = childThreads(fake, parentThread);
      const mine = captures.find((c) => c.toolCallId === 'c-1');
      assert.ok(mine, JSON.stringify(captures));
      assert.equal(mine.externalId, 'child-1');
      assert.equal(mine.threadId, thread?.id);
      assert.ok(mine.startedAt && mine.endedAt);
      assert.equal(
        captures.find((c) => c.toolCallId === 'p-1'),
        undefined,
      );
      assert.equal(
        captures.find((c) => c.toolCallId === 'p-2')?.externalId,
        'session-1',
      );
      parent.host.idle = true;
      parent.session.onAgentSettled({aborted: false});
      await shutdown(parent);
    });
  });

  it('captures a subagent’s first tool call although it comes before the subagent’s thread is connected (S11.7)', async () => {
    await withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      const parentThread = await parentReady(parent);
      // The live run's order: the subagent's first call came about a second
      // after its prompt, before its thread was created and watched.
      fake.script({watchReadyDelayMs: 300});
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('Edit a file');
      const started = Date.now();
      await child.tool('c-1', 'write', {path: 'a.txt', content: 'x'});
      const waited = Date.now() - started;
      child.toolEnd('c-1', 'write', 'written');
      child.answer('done');
      child.settle();
      await childDone(parent);
      const [thread] = childThreads(fake, parentThread);
      const mine = (fake.state().captures ?? []).find(
        (c) => c.toolCallId === 'c-1',
      );
      assert.ok(mine, JSON.stringify(fake.state().captures));
      assert.equal(mine.threadId, thread?.id);
      assert.ok(waited < 5000, `the call waited ${waited} ms`);
      await shutdown(parent);
    });
  });

  it('does not capture a subagent outside the session’s checkout, and gives it no worktree (L15.10)', async () => {
    await withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      const parentThread = await parentReady(parent);
      // As `worktree: true` subagents do: a worktree outside the checkout.
      const elsewhere = mkdtempSync(path.join(os.tmpdir(), 'pi-delta-wt-'));
      after(() => rmSync(elsewhere, {recursive: true, force: true}));
      const child = new Subagent('child-wt', elsewhere).load(parent.registry);
      child.start('Work in a worktree');
      await waitFor(
        () => (fake.producer('child-wt')?.records.length ?? 0) >= 2,
        'the subagent connected',
      );
      await child.tool('c-1', 'write', {path: 'a.txt', content: 'x'});
      child.toolEnd('c-1', 'write', 'written');
      child.settle();
      await childDone(parent);
      const [thread] = childThreads(fake, parentThread);
      assert.equal(thread?.worktreeMode, 'none');
      assert.deepEqual(fake.state().captures ?? [], []);
      await shutdown(parent);
    });
  });

  it('does not attribute a running subagent’s edits once the session is paused (L15.11)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('Edit two files');
      await waitFor(
        () => (fake.producer('child-1')?.records.length ?? 0) >= 2,
        'the subagent connected',
      );
      const captured = (id: string) =>
        (fake.state().captures ?? []).some((c) => c.toolCallId === id);
      await child.tool('c-1', 'write', {path: 'a.txt', content: 'x'});
      child.toolEnd('c-1', 'write', 'written');
      assert.ok(captured('c-1'), 'captured while the session syncs');
      assert.equal(parent.session.pause().ok, true);
      await waitFor(
        () => parent.session.status().connection === 'paused',
        'the session paused',
      );
      // File sync is the session's: its subagent keeps recording what it
      // says and does (S11.2), but its edits are no longer attributed.
      await child.tool('c-2', 'write', {path: 'b.txt', content: 'y'});
      child.toolEnd('c-2', 'write', 'written');
      child.settle();
      await childDone(parent);
      assert.equal(captured('c-2'), false);
      assert.ok(
        childRecords(fake, 'child-1').some(
          (r) =>
            (r.update as {toolCallId?: string}).toolCallId === 'c-2' &&
            r.disposition === 'recorded',
        ),
        'the tool call itself is recorded',
      );
      await shutdown(parent);
    }));
});

describe('a subagent’s tool call that has ended', () => {
  it('never starts a capture for a tool call that ended while the recorder decided (S11.7)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      // Before the session's mode is known: the subagent's events wait.
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('An early task');
      const wait = child.tool('c-early', 'write', {path: 'a.txt'});
      const toolEnded = Date.now();
      child.toolEnd('c-early', 'write', 'written');
      await wait;
      child.answer('Done early');
      child.settle();
      simpleRun(parent.session, parent.host, 'parent', 'answer');
      await waitFor(
        () => recordedTexts(fake, 'child-1').includes('Done early'),
        'the subagent recorded',
      );
      await childDone(parent);
      const capture = (fake.state().captures ?? []).find(
        (c) => c.toolCallId === 'c-early',
      );
      assert.ok(
        !capture?.startedAt || capture.startedAt <= toolEnded,
        `capture ${JSON.stringify(capture)} after ${toolEnded}`,
      );
      await shutdown(parent);
    }));
});

/** How long a subagent's tool call made pi wait, in ms. */
async function timedTool(
  child: Subagent,
  id: string,
  name: string,
): Promise<number> {
  const started = Date.now();
  await child.emit('tool_call', {
    toolCallId: id,
    toolName: name,
    input: {path: 'a.txt'},
  });
  return Date.now() - started;
}

describe('a subagent’s tool calls wait only as long as they may', () => {
  for (const [what, config, tool] of [
    ['a read-only tool', {}, 'read'],
    ['a tool with attributeEdits off', {attributeEdits: false}, 'write'],
  ] as const) {
    it(`does not wait for ${what} (S11.7)`, () =>
      withFake(async (fake, sessions) => {
        const parent = startParent(fake, sessions, {
          config,
          timing: {childConnectWaitMs: 1500},
        });
        await parentReady(parent);
        fake.script({watchReadyDelayMs: 800});
        const child = new Subagent('child-1', parent.root).load(
          parent.registry,
        );
        child.start('A task');
        const waited = await timedTool(child, 'c-1', tool);
        assert.ok(waited < 200, `${tool} waited ${waited} ms`);
        assert.deepEqual(fake.state().captures ?? [], []);
        child.settle();
        await shutdown(parent);
      }));
  }

  it('waits for the setup and the capture together at most childConnectWaitMs (S11.7)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions, {
        timing: {childConnectWaitMs: 800, captureStartTimeoutMs: 900},
      });
      await parentReady(parent);
      fake.script({watchReadyDelayMs: 500, capture: {startDelayMs: 1000}});
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('A task');
      const waited = await timedTool(child, 'c-1', 'write');
      assert.ok(waited < 1100, `waited ${waited} ms`);
      child.settle();
      await shutdown(parent);
    }));

  it('waits for the session’s worktree to reach the subagent’s thread (S11.7)', () =>
    withFake(async (fake, sessions) => {
      // `worktree attach` is slow: the subagent's thread is created and
      // connected before the session's worktree is attached, and then gets
      // it by an attach of its own, which is still running when the session
      // has mounted and the subagent's tool call comes.
      fake.script({delays: {'worktree attach': 600}});
      const parent = startParent(fake, sessions);
      simpleRun(parent.session, parent.host, 'parent', 'answer');
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('A task');
      await waitFor(
        // biome-ignore lint/suspicious/noExplicitAny: watching the subagent's setup
        () => (entryOf(parent, 'child-1')?.session as any)?.attaching === true,
        'the subagent’s thread getting the worktree',
      );
      await waitFor(
        () => parent.session.status().mount.state === 'mounted',
        'the session mounted',
      );
      await child.tool('c-1', 'write', {path: 'a.txt', content: 'x'});
      child.toolEnd('c-1', 'write', 'written');
      child.settle();
      await childDone(parent);
      const capture = (fake.state().captures ?? []).find(
        (c) => c.toolCallId === 'c-1',
      );
      assert.ok(capture?.startedAt, JSON.stringify(fake.state().captures));
      assert.equal(capture.externalId, 'child-1');
      await shutdown(parent);
    }));

  it('stops waiting when the session pauses (S11.7)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions, {
        timing: {childConnectWaitMs: 3000},
      });
      await parentReady(parent);
      fake.script({watchReadyDelayMs: 5000});
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('A task');
      const wait = timedTool(child, 'c-1', 'write');
      await sleep(100);
      assert.equal(parent.session.pause().ok, true);
      const waited = await wait;
      assert.ok(waited < 600, `waited ${waited} ms`);
      child.settle();
      await shutdown(parent);
    }));
});

describe('a waiting tool call when the session shuts down', () => {
  it('releases a waiting tool call when the session shuts down (S11.7)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions, {
        timing: {childConnectWaitMs: 4000, shutdownFlushMs: 100},
      });
      await parentReady(parent);
      fake.script({watchReadyDelayMs: 6000});
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('A task');
      let released = false;
      const wait = timedTool(child, 'c-1', 'write').then(() => {
        released = true;
      });
      await sleep(100);
      await shutdown(parent);
      await sleep(50);
      assert.equal(released, true, 'the tool call runs');
      await wait;
    }));
});

describe('a subagent’s session, like a top-level one', () => {
  it('tells Delta again that a tool call ended, with the time it ended (S10.6)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      await waitFor(
        () => parent.session.status().mount.state === 'mounted',
        'the session mounted',
      );
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('Edit a file');
      await waitFor(
        () => (fake.producer('child-1')?.records.length ?? 0) >= 2,
        'the subagent connected',
      );
      fake.script({
        capture: {
          stopError: {code: 'disconnected', message: 'x', retryable: true},
          stopErrorTimes: 1,
        },
      });
      await child.tool('c-1', 'write', {path: 'a.txt', content: 'x'});
      const capture = () =>
        (fake.state().captures ?? []).find((c) => c.toolCallId === 'c-1');
      assert.ok(capture()?.startedAt, 'captured');
      child.toolEnd('c-1', 'write', 'written');
      const stops = () =>
        fake
          .calls()
          .filter((c) => c.includes('capture') && c.includes('stop'))
          .map((c) => c[c.indexOf('--ended-at') + 1]);
      await waitFor(() => stops().length === 1, 'the stop that fails');
      assert.equal(capture()?.endedAt, undefined, 'still open in Delta');
      child.answer('done');
      child.settle();
      await childDone(parent);
      assert.equal(stops().length, 2);
      assert.equal(stops()[1], stops()[0]);
      assert.equal(String(capture()?.endedAt), stops()[0]);
      // Said once, under the one notice about subagents.
      assert.equal(parent.notes.length, 1, parent.notes.join('\n'));
      assert.match(parent.notes[0] ?? '', /tool call ended/);
      await shutdown(parent);
    }));
});
