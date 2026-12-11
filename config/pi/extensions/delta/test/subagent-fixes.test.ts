// Subagents: the fixes made after the review of subagent recording (fix
// list 4, R4-1 to R4-14), against the fake `delta`, with the fake subagent
// of `subagent-harness.ts`.

import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';
import type {ExtensionFactory} from '@earendil-works/pi-coding-agent';
import {createDeltaCli} from '../cli.ts';
import {formatStatus} from '../slash.ts';
import {removeStaleJournals} from '../store.ts';
import {startSubagentRecorder} from '../subagents.ts';
import {
  contiguous,
  type FakeDelta,
  newSession,
  REPO_CHECKOUT,
  simpleRun,
  sleep,
  stateFile,
  testConfig,
  waitFor,
  withFake,
} from './helpers.ts';
import {
  childDone,
  childRecords,
  childThreads,
  crash,
  kinds,
  livePids,
  type Parent,
  parentReady,
  root,
  Subagent,
  shutdown,
  startParent,
  stateFiles,
} from './subagent-harness.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('a subagent’s session opened on its own (R4-1)', () => {
  it('is not recorded when the subagent never was, found by where its file is', () =>
    withFake(async (fake, sessions) => {
      const dir = path.join(fake.root, 'pi-subagents', 'sessions');
      mkdirSync(dir, {recursive: true});
      const opened = newSession(fake, {
        sessionId: 'child-unrecorded',
        sessionFile: path.join(dir, 'child-unrecorded.jsonl'),
        checkout: REPO_CHECKOUT(root(fake)),
        subagentSessionsDir: dir,
      });
      sessions.push(opened.session);
      simpleRun(opened.session, opened.host, 'directly', 'answer');
      await sleep(300);
      assert.equal(opened.session.status().connection, 'inactive');
      assert.deepEqual(fake.calls(), [], 'no delta command');
      assert.deepEqual(stateFiles(fake, 'child-unrecorded'), []);
      const text = formatStatus(opened.session.status());
      assert.match(text, /subagent's session/);
      assert.match(text, /isn't recorded on its own/);
      assert.doesNotMatch(text, /subagents package/);
    }));

  it('leaves a recorded subagent’s state as it was, and says what it is', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.run('A task', 'Done');
      await childDone(parent);
      await shutdown(parent);
      const file = path.join(fake.stateDir, 'child-1.json');
      const before = readFileSync(file, 'utf8');
      const mtime = statSync(file).mtimeMs;
      await sleep(20);
      // Opened from wherever the file was copied to: the state says it is a
      // subagent's.
      const opened = newSession(fake, {
        sessionId: 'child-1',
        sessionFile: '/tmp/elsewhere/child-1.jsonl',
        checkout: REPO_CHECKOUT(root(fake)),
      });
      sessions.push(opened.session);
      simpleRun(opened.session, opened.host, 'directly', 'answer');
      await sleep(200);
      assert.equal(opened.session.status().connection, 'inactive');
      assert.equal(readFileSync(file, 'utf8'), before);
      assert.equal(statSync(file).mtimeMs, mtime);
      assert.deepEqual(
        stateFiles(fake, 'child-1').sort(),
        ['child-1.journal.jsonl', 'child-1.json'].sort(),
        'no lock taken',
      );
      const text = formatStatus(opened.session.status());
      assert.match(text, /subagent's session/);
      assert.doesNotMatch(text, /subagents package/);
    }));

  it('still records a session outside the subagents’ directory', () =>
    withFake(async (fake, sessions) => {
      const dir = path.join(fake.root, 'pi-subagents', 'sessions');
      const opened = newSession(fake, {
        sessionFile: path.join(fake.root, 'pi-subagents', 'other.jsonl'),
        checkout: REPO_CHECKOUT(root(fake)),
        subagentSessionsDir: dir,
      });
      sessions.push(opened.session);
      simpleRun(opened.session, opened.host, 'a prompt', 'an answer');
      await sleep(50);
      assert.notEqual(opened.session.status().connection, 'inactive');
    }));
});

/** The recorder's entry for a subagent (its controller, whether closing). */
function entryOf(parent: Parent, sessionId: string) {
  // biome-ignore lint/suspicious/noExplicitAny: watching the recorder's state
  return (parent.recorder as any).entries.get(sessionId) as
    | {session: unknown; closing: Promise<void> | undefined}
    | undefined;
}

const kindOf = (r: {update: unknown}) =>
  (r.update as {sessionUpdate: string}).sessionUpdate;

/** The texts a producer got recorded, in order. */
function recordedTexts(fake: FakeDelta, externalId: string): string[] {
  return (fake.producer(externalId)?.records ?? [])
    .filter((r) => r.disposition === 'recorded' && 'content' in r.update)
    .map(
      (r) =>
        (r.update as {content: {type?: string; text?: string}[]}).content[0]
          ?.text ?? '',
    );
}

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

  it('never starts a capture for a tool call that ended while the recorder decided (R4-12)', () =>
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

  it('keeps a recorded subagent’s files with unsent records from retention (R4-3)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      fake.script({failFirst: {create: 100}});
      const child = new Subagent('child-unsent', parent.root).load(
        parent.registry,
      );
      child.run('Unsent subagent task', 'Unsent subagent answer');
      await sleep(300);
      await shutdown(parent);
      const files = ['child-unsent.json', 'child-unsent.journal.jsonl'].map(
        (f) => path.join(fake.stateDir, f),
      );
      const old = new Date(Date.now() - 31 * DAY_MS);
      for (const f of files) utimesSync(f, old, old);
      const removed = removeStaleJournals(
        fake.stateDir,
        'other-session',
        Date.now(),
        30 * DAY_MS,
      );
      assert.deepEqual(removed, []);
      for (const f of files) assert.ok(existsSync(f), f);
      // Once nothing is left to send, the rule applies as to any session.
      writeFileSync(files[1] as string, '');
      utimesSync(files[1] as string, old, old);
      assert.deepEqual(
        removeStaleJournals(
          fake.stateDir,
          'other-session',
          Date.now(),
          30 * DAY_MS,
        ),
        ['child-unsent'],
      );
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

  it('does not promise to send what Delta refuses for good (R4-5)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      // The subagent's identity already belongs to another thread.
      fake.seedProducer('child-taken', 1);
      const child = new Subagent('child-taken', parent.root).load(
        parent.registry,
      );
      child.run('A task', 'An answer');
      await waitFor(() => parent.notes.length > 0, 'the refusal');
      await shutdown(parent);
      const lines = parent.stderr.join('\n');
      assert.doesNotMatch(lines, /Opening this session again sends/);
      assert.match(lines, /won't be/);
    }));

  it('records each session’s subagents when two sessions share a process (R4-6)', () =>
    withFake(async (fake, sessions) => {
      const registry = new Map<string, ExtensionFactory>();
      const a = startParent(fake, sessions, {
        sessionId: 'session-A',
        sessionFile: '/tmp/session-A.jsonl',
        registry,
      });
      const b = startParent(fake, sessions, {
        sessionId: 'session-B',
        sessionFile: '/tmp/session-B.jsonl',
        registry,
      });
      await parentReady(a);
      await parentReady(b);
      const childA = new Subagent(
        'child-of-A',
        a.root,
        '/tmp/session-A.jsonl',
      ).load(registry);
      const childB = new Subagent(
        'child-of-B',
        b.root,
        '/tmp/session-B.jsonl',
      ).load(registry);
      childA.run('Task for A', 'Answer for A');
      childB.run('Task for B', 'Answer for B');
      await childDone(a);
      await childDone(b);
      assert.equal(
        fake.state().threads[fake.threadOf('child-of-A') as string]?.parent,
        a.session.status().threadId,
      );
      assert.equal(
        fake.state().threads[fake.threadOf('child-of-B') as string]?.parent,
        b.session.status().threadId,
      );
      await shutdown(a);
      assert.equal(registry.size, 1, 'only its own factory removed');
      await shutdown(b);
      assert.equal(registry.size, 0);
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

describe('a subagent’s tool calls wait only as long as they may (R4-7, R4-12, R4-14)', () => {
  for (const [what, config, tool] of [
    ['a read-only tool', {}, 'read'],
    ['a tool with attributeEdits off', {attributeEdits: false}, 'write'],
  ] as const) {
    it(`does not wait for ${what}`, () =>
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

  it('waits for the setup and the capture together at most childConnectWaitMs', () =>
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

  it('waits for the session’s worktree to reach the subagent’s thread (R4-12)', () =>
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

  it('stops waiting when the session pauses (R4-14)', () =>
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

  it('releases a waiting tool call when the session shuts down', () =>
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

  it('gives up waiting at exit when the session can’t send (R4-13)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions, {
        timing: {shutdownFlushMs: 3000},
      });
      await parentReady(parent);
      fake.script({delays: {'thread create': 6000}});
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.run('A task', 'An answer');
      await sleep(100);
      // The session went offline after it got its thread.
      // biome-ignore lint/suspicious/noExplicitAny: putting the session offline
      (parent.session as any).setConn('offline', {message: 'offline'});
      const started = Date.now();
      await shutdown(parent);
      const took = Date.now() - started;
      assert.ok(took < 1500, `shutdown took ${took} ms`);
    }));
});

describe('what a killed pi left of a subagent (R4-9, R4-11, R4-14)', () => {
  it('closes a subagent whose turn Delta ended once nothing of it is left to send (R4-9)', () =>
    withFake(async (fake, sessions) => {
      const a = startParent(fake, sessions, {pid: 3_999_970});
      await parentReady(a);
      const child = new Subagent('child-1', a.root).load(a.registry);
      child.start('Task before the crash');
      child.answer('Answer that reached Delta');
      await waitFor(
        () => (fake.producer('child-1')?.records.length ?? 0) >= 3,
        'the content recorded',
      );
      await sleep(150);
      crash(fake, a);
      assert.equal(fake.producer('child-1')?.turn?.status, 'superseded');

      const b = startParent(fake, sessions, {pid: 3_999_971});
      await waitFor(
        () => b.session.status().connection === 'connected',
        'the session connected',
      );
      await childDone(b, 'the leftover closed');
      // Its `delta` processes are gone; the session's own run on.
      await waitFor(
        () =>
          livePids(fake, 'watch').length === 1 &&
          livePids(fake, 'append').length === 1,
        'only the session’s delta processes',
      );
      assert.ok(!existsSync(path.join(fake.stateDir, 'child-1.lock')));
      await shutdown(b);
    }));

  it('closes a subagent whose journal holds only what Delta has (R4-9)', () =>
    withFake(async (fake, sessions) => {
      const a = startParent(fake, sessions, {pid: 3_999_972});
      await parentReady(a);
      const child = new Subagent('child-1', a.root).load(a.registry);
      child.start('Done task');
      child.answer('Done answer');
      await waitFor(
        () => (fake.producer('child-1')?.records.length ?? 0) >= 3,
        'the content recorded',
      );
      await sleep(150);
      // Killed with the turn closed on disk and the journal not yet
      // compacted.
      // biome-ignore lint/suspicious/noExplicitAny: shaping what the crash leaves
      const session = entryOf(a, 'child-1')?.session as any;
      session.store.state.openTurn = undefined;
      session.store.saveState();
      crash(fake, a);

      const b = startParent(fake, sessions, {pid: 3_999_973});
      await waitFor(
        () => b.session.status().connection === 'connected',
        'the session connected',
      );
      await childDone(b, 'the leftover closed');
      // Its `delta` processes are gone; the session's own run on.
      await waitFor(
        () =>
          livePids(fake, 'watch').length === 1 &&
          livePids(fake, 'append').length === 1,
        'only the session’s delta processes',
      );
      assert.ok(!existsSync(path.join(fake.stateDir, 'child-1.lock')));
      await shutdown(b);
    }));

  it('records no subagent and reports nothing at exit where delta isn’t installed (R4-11)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions, {
        config: {deltaBinary: path.join(fake.root, 'no-such-delta')},
      });
      simpleRun(parent.session, parent.host, 'a prompt', 'an answer');
      await waitFor(
        () => parent.session.status().connection === 'not_installed',
        'delta found missing',
      );
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.run('A task', 'An answer');
      await sleep(200);
      await shutdown(parent);
      assert.deepEqual(stateFiles(fake, 'child-1'), []);
      assert.deepEqual(parent.stderr, []);
      assert.deepEqual(parent.host.stderr, [], 'nothing for the session');
      assert.deepEqual(parent.host.notes, []);
      // The session's own records are journalled all the same (S6.1).
      assert.ok(
        stateFiles(fake, 'session-1').includes('session-1.journal.jsonl'),
      );
    }));

  it('says nothing at exit about a session’s records where delta isn’t installed (R4-11)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = newSession(fake, {
        sessionFile: '/tmp/session.jsonl',
        checkout: REPO_CHECKOUT(root(fake)),
        config: {deltaBinary: path.join(fake.root, 'no-such-delta')},
      });
      sessions.push(session);
      simpleRun(session, host, 'a prompt', 'an answer');
      await waitFor(
        () => session.status().connection === 'not_installed',
        'delta found missing',
      );
      assert.ok(session.queued > 0, 'records were journalled (S6.1)');
      await session.shutdown();
      assert.deepEqual(host.stderr, []);
      assert.deepEqual(host.notes, []);
    }));

  it('reports nothing at exit for a subagent that started before delta was found missing (R4-11)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions, {
        config: {deltaBinary: path.join(fake.root, 'no-such-delta')},
      });
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      simpleRun(parent.session, parent.host, 'a prompt', 'an answer');
      child.run('A task', 'An answer');
      await waitFor(
        () => parent.session.status().connection === 'not_installed',
        'delta found missing',
      );
      await sleep(200);
      await shutdown(parent);
      assert.deepEqual(parent.stderr, []);
      assert.deepEqual(parent.host.stderr, []);
    }));

  it('starts no recorder for a session that couldn’t take its lock (R4-14)', () =>
    withFake(async (fake, sessions) => {
      const notDir = path.join(fake.root, 'not-a-directory');
      writeFileSync(notDir, '');
      const {session} = newSession(fake, {
        sessionFile: '/tmp/session.jsonl',
        config: {stateDir: path.join(notDir, 'state')},
      });
      sessions.push(session);
      assert.equal(session.status().connection, 'error');
      const registry = new Map<string, ExtensionFactory>();
      const recorder = startSubagentRecorder({
        parent: session,
        config: testConfig(fake, {stateDir: path.join(notDir, 'state')}),
        sessionId: 'session-1',
        sessionFile: '/tmp/session.jsonl',
        cwd: fake.root,
        notify: () => {},
        registry,
      });
      assert.equal(recorder, undefined);
      assert.equal(registry.size, 0);
    }));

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

describe('a subagent’s session, like a top-level one', () => {
  it('records again, as a new turn, what Delta refused after pi was killed', () =>
    withFake(async (fake, sessions) => {
      // Delta takes a while over each record, so what is sent just before
      // the crash isn't recorded.
      fake.script({receiptDelayMs: 150});
      const a = startParent(fake, sessions, {pid: 3_999_980});
      await parentReady(a);
      const child = new Subagent('child-1', a.root).load(a.registry);
      child.start('Task before the crash');
      await waitFor(
        () => recordedTexts(fake, 'child-1').includes('Task before the crash'),
        'the prompt recorded',
      );
      // Journalled, and killed before any of it was sent.
      child.answer('Answer never sent');
      crash(fake, a);
      assert.equal(fake.producer('child-1')?.turn?.status, 'superseded');
      assert.ok(!recordedTexts(fake, 'child-1').includes('Answer never sent'));

      fake.script({});
      const b = startParent(fake, sessions, {pid: 3_999_981});
      await childDone(b, 'the leftover closed');
      const records = childRecords(fake, 'child-1');
      // Delta refused it once, in the turn it ended.
      assert.deepEqual(
        records.filter((r) => r.disposition === 'fenced').map(kindOf),
        ['agent_message'],
      );
      assert.ok(contiguous(records.map((r) => r.sequence)));
      assert.deepEqual(
        recordedTexts(fake, 'child-1').filter((t) => t === 'Answer never sent'),
        ['Answer never sent'],
      );
      // In a turn of its own, which ended.
      const turn = fake.producer('child-1')?.turn;
      assert.equal(turn?.status, 'finished', JSON.stringify(turn));
      const shown = fake
        .shown(childThreads(fake, b.session.status().threadId as string)[0]?.id)
        .map((i) => i.text);
      assert.deepEqual(
        shown.filter((t) => t === 'Answer never sent'),
        ['Answer never sent'],
      );
      await shutdown(b);
    }));

  it('clears a streamed block the finished message leaves empty', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions, {
        config: {streamIntervalMs: 1},
      });
      const parentThread = await parentReady(parent);
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('A question');
      await waitFor(
        () => recordedTexts(fake, 'child-1').includes('A question'),
        'the prompt recorded',
      );
      const thread = () =>
        fake
          .shown(childThreads(fake, parentThread)[0]?.id)
          .map((i) => [i.kind, i.text]);
      child.emit('message_start', {message: {role: 'assistant', content: []}});
      await sleep(20);
      child.emit('message_update', {
        message: {
          role: 'assistant',
          content: [{type: 'text', text: 'partial later removed'}],
        },
      });
      await waitFor(
        () => thread().some(([, t]) => t === 'partial later removed'),
        'the partial streamed',
      );
      child.emit('message_end', {
        message: {
          role: 'assistant',
          content: [{type: 'text', text: ''}],
          stopReason: 'stop',
        },
      });
      child.settle();
      await childDone(parent);
      assert.deepEqual(thread(), [['user_message', 'A question']]);
      await shutdown(parent);
    }));

  it('tells Delta again that a tool call ended, with the time it ended', () =>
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
