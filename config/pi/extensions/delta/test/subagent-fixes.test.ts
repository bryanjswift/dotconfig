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
import {
  contiguous,
  type FakeDelta,
  newSession,
  REPO_CHECKOUT,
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
  kinds,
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
