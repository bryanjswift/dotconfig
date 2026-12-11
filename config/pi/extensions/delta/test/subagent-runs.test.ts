// A subagent's run from start to end: later prompts, shutdown, a new thread,
// and a failure to record never harming the subagent (SPEC.md section 11),
// against the fake `delta`, with the fake subagent of `subagent-harness.ts`.

import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {createDeltaCli} from '../cli.ts';
import {registryKey} from '../subagents.ts';
import {
  contiguous,
  simpleRun,
  sleep,
  stateFile,
  waitFor,
  withFake,
} from './helpers.ts';
import {
  childDone,
  childRecords,
  childThreads,
  entryOf,
  kinds,
  livePids,
  parentReady,
  recordedTexts,
  Subagent,
  shutdown,
  startParent,
  stateFiles,
} from './subagent-harness.ts';

describe('subagents', () => {
  it('records a later prompt to the same subagent in the same thread, also one that comes while it shuts down', async () => {
    await withFake(async (fake, sessions) => {
      // A watch that ignores SIGTERM keeps a controller shutting down for
      // `killGraceMs`, long enough to send a prompt meanwhile.
      fake.script({watchIgnoreTerm: true});
      const parent = startParent(fake, sessions);
      const parentThread = await parentReady(parent);
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.run('First prompt', 'First answer');
      await childDone(parent);
      // A retry right after the run settles, as pi-shared's schema retry does.
      child.run('Second prompt', 'Second answer');
      await waitFor(
        () =>
          (parent.recorder.status() as {recording?: number}).recording === 0 &&
          fake
            .producer('child-1')
            ?.records.some(
              (r) =>
                (r.update as {content?: {text: string}[]}).content?.[0]
                  ?.text === 'Second answer',
            ) === true,
        'the second run recorded',
      );
      child.run('Third prompt', 'Third answer');
      await waitFor(
        // biome-ignore lint/suspicious/noExplicitAny: watching the recorder's state
        () => (parent.recorder as any).entries.get('child-1')?.closing,
        'the controller shutting down',
      );
      child.run('Fourth prompt', 'Fourth answer');
      await waitFor(
        () =>
          fake
            .producer('child-1')
            ?.records.some(
              (r) =>
                (r.update as {content?: {text: string}[]}).content?.[0]
                  ?.text === 'Fourth answer',
            ) === true,
        'the fourth run recorded',
      );
      await childDone(parent);
      assert.equal(childThreads(fake, parentThread).length, 1);
      const records = childRecords(fake, 'child-1');
      assert.ok(contiguous(records.map((r) => r.sequence)));
      assert.ok(records.every((r) => r.disposition === 'recorded'));
      assert.equal(
        kinds(records).filter((k) => k === 'running').length,
        4,
        'four turns',
      );
      assert.equal(fake.producer('child-1')?.turn?.status, 'finished');
      await shutdown(parent);
    });
  });

  it('closes a running subagent’s turn when the session shuts down', async () => {
    await withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('A long task');
      await child.tool('call-1', 'bash', {command: 'sleep 100'});
      await waitFor(
        () => fake.producer('child-1')?.turn?.status === 'running',
        'the subagent turn started',
      );
      await shutdown(parent);
      // The subagents package aborts it afterwards: ignored.
      child.toolEnd('call-1', 'bash', 'aborted');
      child.settle(true);
      assert.equal(fake.producer('child-1')?.turn?.status, 'finished');
      const last = childRecords(fake, 'child-1').at(-1);
      assert.deepEqual(last?.update, {
        sessionUpdate: 'state_update',
        state: 'idle',
        stopReason: 'cancelled',
      });
      assert.deepEqual(parent.stderr, []);
      for (const kind of ['watch', 'append', 'mount'] as const) {
        assert.deepEqual(livePids(fake, kind), [], `no ${kind} left`);
      }
      assert.ok(!existsSync(path.join(fake.stateDir, 'child-1.lock')));
    });
  });

  it('never lets a failure reach the subagent, and says so once', async () => {
    await withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      const broken = new Subagent('child-x', parent.root).load(parent.registry);
      broken.throwFrom = 'header';
      assert.doesNotThrow(() => broken.run('anything', 'anything'));
      const other = new Subagent('child-y', parent.root).load(parent.registry);
      other.throwFrom = 'header';
      assert.doesNotThrow(() => other.run('anything', 'anything'));
      // A factory call that fails can't stop a subagent from loading.
      const factory = parent.registry.get(registryKey('session-1'));
      assert.doesNotThrow(() =>
        factory?.({
          on: () => {
            throw new Error('no such event');
          },
        } as unknown as ExtensionAPI),
      );
      assert.equal(parent.notes.length, 1, parent.notes.join('\n'));
      assert.match(
        parent.notes[0] ?? '',
        /subagent's thread ran into a problem/,
      );
      // A subagent of another session is ignored.
      const stranger = new Subagent(
        'child-z',
        parent.root,
        '/tmp/other.jsonl',
      ).load(parent.registry);
      stranger.run('not ours', 'not ours');
      await sleep(200);
      assert.equal(fake.producer('child-z'), undefined);
      assert.deepEqual(stateFiles(fake, 'child-z'), []);
      await shutdown(parent);
    });
  });
});

describe('a subagent’s records are not lost', () => {
  it('records a prompt that comes while the subagent’s controller shuts down, in the same thread (R4-2, R4-12)', () =>
    withFake(async (fake, sessions) => {
      // A watch that ignores SIGTERM keeps the controller shutting down for
      // `killGraceMs`.
      fake.script({watchIgnoreTerm: true});
      const parent = startParent(fake, sessions);
      const parentThread = await parentReady(parent);
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.run('First prompt', 'First answer');
      await waitFor(
        () => entryOf(parent, 'child-1')?.closing !== undefined,
        'the controller shutting down',
      );
      // A schema retry: the next prompt, with a tool call, at once.
      child.start('Second prompt');
      await child.tool('c-1', 'write', {path: 'a.txt', content: 'x'});
      const toolEnded = Date.now();
      child.toolEnd('c-1', 'write', 'written');
      child.answer('Second answer');
      child.settle();
      await waitFor(
        () => recordedTexts(fake, 'child-1').includes('Second answer'),
        'the second run recorded',
      );
      await childDone(parent);
      const texts = recordedTexts(fake, 'child-1');
      for (const text of [
        'First prompt',
        'First answer',
        'Second prompt',
        'Second answer',
      ]) {
        assert.equal(texts.filter((t) => t === text).length, 1, text);
      }
      const records = childRecords(fake, 'child-1');
      assert.ok(contiguous(records.map((r) => r.sequence)));
      assert.equal(
        kinds(records).filter((k) => k === 'running').length,
        2,
        'two turns',
      );
      assert.equal(fake.producer('child-1')?.turn?.status, 'finished');
      assert.equal(childThreads(fake, parentThread).length, 1);
      const capture = (fake.state().captures ?? []).find(
        (c) => c.toolCallId === 'c-1',
      );
      assert.ok(
        !capture?.startedAt || capture.startedAt <= toolEnded,
        'no capture started after the call ended',
      );
      assert.deepEqual(parent.notes, []);
      await shutdown(parent);
    }));

  it('sends a cancelled subagent’s records after pi removed its worktree (R4-4)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      const parentThread = await parentReady(parent);
      const worktree = mkdtempSync(path.join(os.tmpdir(), 'pi-delta-wt-'));
      // The first create fails, so the retry comes after the removal.
      fake.script({failFirst: {create: 1}});
      const child = new Subagent('child-wt', worktree).load(parent.registry);
      child.start('Work in a worktree');
      child.settle(true);
      rmSync(worktree, {recursive: true, force: true});
      await childDone(parent);
      assert.equal(fake.producer('child-wt')?.turn?.status, 'finished');
      assert.ok(recordedTexts(fake, 'child-wt').includes('Work in a worktree'));
      assert.equal(childThreads(fake, parentThread).length, 1);
      assert.deepEqual(parent.notes, []);
      await shutdown(parent);
    }));

  it('says that a missing working directory, not delta, is the problem (R4-4)', async () => {
    const gone = mkdtempSync(path.join(os.tmpdir(), 'pi-delta-gone-'));
    rmSync(gone, {recursive: true, force: true});
    const cli = createDeltaCli({
      binary: process.execPath,
      source: 'pi',
      acknowledge: 'server',
      participateName: 'pi',
      cwd: gone,
    });
    try {
      const result = await cli.authStatus();
      assert.equal(result.ok, false);
      assert.equal(result.ok ? undefined : result.error.code, 'cwd_missing');
    } finally {
      cli.close();
    }
  });

  it('keeps a subagent in its thread when the session moves to a new one, and puts later subagents under the new one (R4-5)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      const firstThread = await parentReady(parent);
      const child = new Subagent('child-gen', parent.root).load(
        parent.registry,
      );
      child.run('First run', 'First answer');
      await childDone(parent);
      const childThread = fake.threadOf('child-gen');
      // biome-ignore lint/suspicious/noExplicitAny: forcing a new generation
      (parent.session as any).restartInNewGeneration('a test asks for it');
      await waitFor(() => {
        const st = parent.session.status();
        return (
          st.generation === 1 &&
          st.threadId !== undefined &&
          st.threadId !== firstThread &&
          st.connection === 'connected'
        );
      }, 'the session in a new thread');
      const secondThread = parent.session.status().threadId as string;
      child.run('Second run', 'Second answer');
      const later = new Subagent('child-later', parent.root).load(
        parent.registry,
      );
      later.run('Later task', 'Later answer');
      await waitFor(
        () =>
          recordedTexts(fake, 'child-gen').includes('Second answer') &&
          recordedTexts(fake, 'child-later').includes('Later answer'),
        'both recorded',
      );
      await childDone(parent);
      assert.equal(fake.threadOf('child-gen'), childThread, 'the same thread');
      assert.equal(
        fake.state().threads[childThread as string]?.parent,
        firstThread,
      );
      assert.equal(
        fake.state().threads[fake.threadOf('child-later') as string]?.parent,
        secondThread,
      );
      assert.deepEqual(parent.notes, []);
      await shutdown(parent);
      assert.deepEqual(parent.stderr, []);
    }));

  it('forgets the old child thread in the same save that starts a new generation (R4-14)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      fake.script({receiptDelayMs: 5000});
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('A task');
      await waitFor(() => {
        const info = (
          stateFile(fake, 'child-1') as {child?: {id?: string}} | undefined
        )?.child;
        return info?.id !== undefined;
      }, 'the subagent’s thread');
      // biome-ignore lint/suspicious/noExplicitAny: a crash right after the generation starts
      const session = entryOf(parent, 'child-1')?.session as any;
      await session.teardownNow();
      session.startGenerationNow('a test asks for it');
      const saved = stateFile(fake, 'child-1') as {
        generation: number;
        child: {id?: string; worktree?: string; parentThread?: string};
      };
      assert.equal(saved.generation, 1);
      assert.equal(saved.child.id, undefined);
      assert.equal(saved.child.worktree, undefined);
      assert.equal(saved.child.parentThread, undefined);
      fake.script({});
      child.settle(true);
      await shutdown(parent);
    }));
});

describe('a subagent is not harmed (R4-8, R4-10, R4-13)', () => {
  it('never throws into pi on an input event it doesn’t expect', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      const handlers = child.handlers.get('input') ?? [];
      for (const event of [undefined, {}, {text: 123}, {text: null}]) {
        for (const handler of handlers) {
          assert.doesNotThrow(() => handler(event, child.ctx));
        }
      }
      await shutdown(parent);
    }));

  it('lets nothing escape when what waited for a controller fails', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('A task');
      await waitFor(
        () => (fake.producer('child-1')?.records.length ?? 0) >= 2,
        'started',
      );
      // biome-ignore lint/suspicious/noExplicitAny: a replayed event that throws
      const recorder = parent.recorder as any;
      const entry = recorder.entries.get('child-1');
      entry.waiting.push(() => {
        throw new Error('boom from a replayed event');
      });
      await assert.doesNotReject(recorder.close(entry));
      assert.equal(parent.notes.length, 1);
      await shutdown(parent);
    }));

  it('leaves nothing behind for a prompt pi refuses before the run (R4-10)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      const child = new Subagent('child-refused', parent.root).load(
        parent.registry,
      );
      child.emit('input', {text: 'A prompt with no model', source: 'x'});
      await sleep(300);
      assert.deepEqual(stateFiles(fake, 'child-refused'), []);
      assert.deepEqual(parent.recorder.status(), {
        state: 'on',
        recorded: 0,
        recording: 0,
        failed: 0,
        waiting: 0,
      });
      // The prompt still names the thread once the run starts.
      child.start('A prompt with no model');
      child.answer('Ran after all');
      child.settle();
      await childDone(parent);
      assert.equal(
        fake.state().threads[fake.threadOf('child-refused') as string]?.title,
        'A prompt with no model',
      );
      await shutdown(parent);
    }));
});

describe('what a killed pi left of a subagent (R4-9, R4-11, R4-14)', () => {
  it('shows one notice in all about subagents, also for a finished one’s worktree (R4-14)', () =>
    withFake(async (fake, sessions) => {
      // The session's `worktree attach` is slow, so a subagent finishes
      // before the session's worktree exists, and the session attaches it
      // to the subagent's thread later, which fails.
      fake.script({
        delays: {'worktree attach': 800},
        childAttachError: {code: 'failed', message: 'no', retryable: false},
      });
      const parent = startParent(fake, sessions);
      simpleRun(parent.session, parent.host, 'parent', 'answer');
      // A problem with another subagent first: the one notice.
      const broken = new Subagent('child-x', parent.root).load(parent.registry);
      broken.throwFrom = 'header';
      broken.run('anything', 'anything');
      assert.equal(parent.notes.length, 1);
      await waitFor(
        () => parent.session.status().threadId !== undefined,
        'the session’s thread',
      );
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.run('A quick task', 'Done');
      await childDone(parent);
      await waitFor(
        () => parent.session.status().mount.state === 'mounted',
        'the session mounted',
      );
      await waitFor(
        () =>
          fake
            .calls()
            .some(
              (c) => c.includes('attach') && c.some((a) => a.includes('#s=')),
            ),
        'the attach to the subagent’s thread',
      );
      await sleep(1000);
      assert.equal(parent.notes.length, 1, parent.notes.join('\n'));
      assert.deepEqual(
        parent.host.notes.filter((n) => /subagent/.test(n.message)),
        [],
      );
      await shutdown(parent);
    }));
});
