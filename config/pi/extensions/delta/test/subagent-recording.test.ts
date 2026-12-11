// Which subagents are recorded as child threads, what their threads get, and
// how `/delta status` counts them (SPEC.md sections 11 and 12.2), against the
// fake `delta`, with the fake subagent of `subagent-harness.ts`.

import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import type {ExtensionFactory} from '@earendil-works/pi-coding-agent';
import {formatStatus} from '../slash.ts';
import {
  registryKey,
  type SubagentRecorder,
  startSubagentRecorder,
} from '../subagents.ts';
import {
  contiguous,
  FAST_TIMING,
  newSession,
  REPO_CHECKOUT,
  simpleRun,
  sleep,
  testConfig,
  waitFor,
  withFake,
} from './helpers.ts';
import {
  childDone,
  childRecords,
  childThreads,
  kinds,
  livePids,
  PARENT_FILE,
  parentReady,
  recordedTexts,
  root,
  Subagent,
  shutdown,
  startParent,
  stateFiles,
} from './subagent-harness.ts';

describe('which subagents are recorded', () => {
  it('records a subagent as a child thread of the session, end to end (S11.1, S11.3)', async () => {
    await withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      const parentThread = await parentReady(parent);
      const parentRecords = fake.producer('session-1')?.records.length;
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.run('Look into the parser\nand say what it does', 'It parses.');
      await childDone(parent);

      const [thread, ...more] = childThreads(fake, parentThread);
      assert.ok(thread, 'a child thread exists');
      assert.equal(more.length, 0);
      assert.equal(thread.title, 'Look into the parser');
      assert.equal(thread.worktreeMode, 'shared');
      const create = fake
        .calls()
        .find((c) => c.includes('create') && c.includes('child-1'));
      assert.ok(create);
      assert.ok(create.includes('--parent'));
      assert.ok(create.includes(parentThread));
      assert.ok(!create.includes('--organization'));
      assert.ok(!create.includes('--visibility'));

      const records = childRecords(fake, 'child-1');
      assert.ok(contiguous(records.map((r) => r.sequence)));
      assert.deepEqual(
        kinds(records).filter((k) => k !== 'session_info_update'),
        ['running', 'user_message', 'agent_message', 'idle'],
      );
      assert.ok(records.every((r) => r.disposition === 'recorded'));
      const user = records.find(
        (r) => r.update.sessionUpdate === 'user_message',
      );
      assert.deepEqual(
        (user?.update as {_meta?: unknown} | undefined)?._meta,
        {delta: {sender: {external_id: 'session-1'}}},
        'the prompt is from the parent',
      );
      assert.equal(fake.producer('child-1')?.turn?.status, 'finished');
      // The child's records went to its reference; the parent's are its own.
      const append = fake
        .calls()
        .find((c) => c.includes('append') && c.includes('child-1'));
      assert.ok(append?.some((a) => a.includes('#s=')));
      assert.equal(
        fake.producer('session-1')?.records.length,
        parentRecords,
        'nothing of the subagent in the session’s thread',
      );

      // Done: its watch and append are gone, its lock released.
      assert.equal(
        livePids(fake, 'watch').length,
        1,
        'only the parent watches',
      );
      assert.equal(livePids(fake, 'append').length, 1);
      assert.ok(!existsSync(path.join(fake.stateDir, 'child-1.lock')));
      assert.deepEqual(parent.recorder.status(), {
        state: 'on',
        recorded: 1,
        recording: 0,
        failed: 0,
        waiting: 0,
      });
      assert.deepEqual(parent.notes, []);
      assert.deepEqual(parent.host.notes, []);

      await shutdown(parent);
      for (const kind of ['watch', 'append', 'mount'] as const) {
        assert.deepEqual(livePids(fake, kind), [], `no ${kind} left`);
      }
    });
  });

  it('records four subagents at once, each in its own thread, and leaves nothing behind (S11.1, S13.3)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({receiptDelayMs: 20});
      const parent = startParent(fake, sessions);
      const parentThread = await parentReady(parent);
      const children = [1, 2, 3, 4].map((i) =>
        new Subagent(`child-${i}`, parent.root).load(parent.registry),
      );
      for (const [i, c] of children.entries()) c.start(`Task ${i + 1}`);
      await waitFor(
        () => livePids(fake, 'watch').length === 5,
        'a watch per subagent',
      );
      assert.equal(parent.recorder.status().state, 'on');
      for (const [i, c] of children.entries()) {
        c.answer(`Answer ${i + 1}`);
        c.settle();
      }
      await childDone(parent, 'all four finished');
      assert.equal(childThreads(fake, parentThread).length, 4);
      for (const [i] of children.entries()) {
        const records = childRecords(fake, `child-${i + 1}`);
        assert.deepEqual(
          kinds(records).filter((k) => k !== 'session_info_update'),
          ['running', 'user_message', 'agent_message', 'idle'],
        );
        assert.equal(fake.producer(`child-${i + 1}`)?.turn?.status, 'finished');
      }
      assert.equal(livePids(fake, 'watch').length, 1);
      assert.equal(livePids(fake, 'append').length, 1);
      assert.deepEqual(parent.recorder.status(), {
        state: 'on',
        recorded: 4,
        recording: 0,
        failed: 0,
        waiting: 0,
      });
      await shutdown(parent);
      for (const kind of ['watch', 'append', 'mount'] as const) {
        assert.deepEqual(livePids(fake, kind), [], `no ${kind} left`);
      }
    });
  });

  it('records nothing for a subagent started while paused, nor in an unshared manual session (S11.2)', async () => {
    await withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      parent.session.pause();
      const child = new Subagent('child-paused', parent.root).load(
        parent.registry,
      );
      child.run('While paused', 'Nothing recorded');
      // Resuming afterwards changes nothing for it.
      parent.session.resume();
      child.run('Again', 'Still nothing');
      await sleep(300);
      assert.deepEqual(stateFiles(fake, 'child-paused'), []);
      assert.equal(fake.producer('child-paused'), undefined);
      assert.deepEqual(parent.recorder.status(), {
        state: 'on',
        recorded: 0,
        recording: 0,
        failed: 0,
        waiting: 0,
      });
      await shutdown(parent);
    });
    await withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions, {manual: true});
      const child = new Subagent('child-manual', parent.root).load(
        parent.registry,
      );
      child.run('In a manual session', 'Nothing recorded');
      await sleep(300);
      assert.deepEqual(stateFiles(fake, 'child-manual'), []);
      assert.equal(fake.producer('child-manual'), undefined);
      assert.equal(fake.calls().filter((c) => c.includes('create')).length, 0);
      await shutdown(parent);
    });
  });

  it('keeps recording a subagent when the session is paused after it started (S11.2)', async () => {
    await withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('Started while syncing');
      await waitFor(
        () => fake.producer('child-1')?.turn?.status === 'running',
        'the subagent turn started',
      );
      assert.equal(parent.session.pause().ok, true);
      await waitFor(
        () => parent.session.status().connection === 'paused',
        'the parent paused',
      );
      child.answer('Recorded although the session paused');
      child.settle();
      await childDone(parent);
      const records = childRecords(fake, 'child-1');
      assert.ok(
        records.some(
          (r) =>
            r.update.sessionUpdate === 'agent_message' &&
            r.disposition === 'recorded',
        ),
      );
      assert.equal(fake.producer('child-1')?.turn?.status, 'finished');
      await shutdown(parent);
    });
  });

  it('waits for the session’s thread, then attaches the session’s worktree to a subagent created before it (S11.1)', async () => {
    await withFake(async (fake, sessions) => {
      // The parent's connection is slow: the subagent starts before the
      // parent has a thread, and its thread is created before the parent's
      // worktree is attached.
      fake.script({delays: {'auth status': 600}});
      const parent = startParent(fake, sessions);
      simpleRun(parent.session, parent.host, 'parent', 'answer');
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('An early task');
      child.answer('Done early');
      await sleep(200);
      assert.equal(parent.session.status().threadId, undefined);
      assert.equal(fake.producer('child-1'), undefined, 'no thread yet');
      assert.ok(stateFiles(fake, 'child-1').length > 0, 'journalled meanwhile');
      child.settle();
      await waitFor(
        () => parent.session.status().mount.state === 'mounted',
        'the parent mounted',
      );
      await childDone(parent);
      const parentThread = parent.session.status().threadId as string;
      const worktree = fake.state().worktrees[0]?.id;
      assert.ok(worktree);
      // A subagent that finished before the session's worktree was attached
      // gets it from the session, in the background: neither the mount
      // being ready nor the subagent being done waits for that.
      await waitFor(
        () => childThreads(fake, parentThread)[0]?.worktrees?.[0] === worktree,
        'the subagent’s thread has the session’s worktree',
      );
      const [thread] = childThreads(fake, parentThread);
      assert.deepEqual(thread?.worktrees, [worktree]);
      const attach = fake
        .calls()
        .filter(
          (c) => c.includes('attach') && c.some((a) => a.includes('#s=')),
        );
      assert.equal(attach.length, 1, 'attached to the subagent once');
      assert.deepEqual(
        kinds(childRecords(fake, 'child-1')).filter(
          (k) => k !== 'session_info_update',
        ),
        ['running', 'user_message', 'agent_message', 'idle'],
      );
      await shutdown(parent);
    });
  });

  it('does nothing without the subagents package’s registry (S11.6)', async () => {
    await withFake(async (fake, sessions) => {
      const {session} = newSession(fake, {sessionFile: PARENT_FILE});
      sessions.push(session);
      const g = globalThis as Record<symbol, unknown>;
      const symbol = Symbol.for('@nicknisi/pi-shared/child-extensions');
      const saved = g[symbol];
      delete g[symbol];
      try {
        const recorder = startSubagentRecorder({
          parent: session,
          config: testConfig(fake),
          sessionId: 'session-1',
          sessionFile: PARENT_FILE,
          cwd: fake.root,
          notify: () => {},
        });
        assert.equal(recorder, undefined);
        assert.equal(g[symbol], undefined, 'no registry created');
        assert.deepEqual(session.status().subagents, {state: 'unavailable'});
      } finally {
        if (saved !== undefined) g[symbol] = saved;
      }
    });
  });

  it('records a subagent started after the session when nothing had made the registry yet (S11.1)', async () => {
    await withFake(async (fake, sessions) => {
      const g = globalThis as Record<symbol, unknown>;
      const symbol = Symbol.for('@nicknisi/pi-shared/child-extensions');
      const saved = g[symbol];
      delete g[symbol];
      let recorder: SubagentRecorder | undefined;
      try {
        const checkout = root(fake);
        const {session, host} = newSession(fake, {
          sessionFile: PARENT_FILE,
          checkout: REPO_CHECKOUT(checkout),
        });
        sessions.push(session);
        // No `registry`: the real lookup, with the subagents package loaded.
        recorder = startSubagentRecorder({
          parent: session,
          config: testConfig(fake),
          sessionId: 'session-1',
          sessionFile: PARENT_FILE,
          cwd: checkout,
          notify: () => {},
          childOptions: {timing: FAST_TIMING},
          commands: () => [
            {name: 'fleet', source: 'extension'},
            {name: 'patches', source: 'extension'},
          ],
        });
        assert.ok(recorder, 'the recorder started');
        // As pi-shared does when a subagent starts: it makes the map only if
        // there is none, and loads what is in it.
        g[symbol] ??= new Map();
        const registry = g[symbol] as Map<string, ExtensionFactory>;
        const parent = {
          session,
          host,
          recorder,
          registry,
          notes: [],
          stderr: [],
          root: checkout,
        };
        const parentThread = await parentReady(parent);
        const child = new Subagent('child-1', checkout).load(registry);
        child.run('A task', 'Done');
        await childDone(parent);
        assert.equal(childThreads(fake, parentThread).length, 1);
        assert.deepEqual(recordedTexts(fake, 'child-1'), ['A task', 'Done']);
      } finally {
        await recorder?.shutdown();
        if (saved === undefined) delete g[symbol];
        else g[symbol] = saved;
      }
    });
  });

  it('registers in the shared registry and removes only its own factory (S11.1)', async () => {
    await withFake(async (fake, sessions) => {
      const {session} = newSession(fake, {sessionFile: PARENT_FILE});
      sessions.push(session);
      const registry = new Map<string, ExtensionFactory>();
      const recorder = startSubagentRecorder({
        parent: session,
        config: testConfig(fake),
        sessionId: 'session-1',
        sessionFile: PARENT_FILE,
        cwd: fake.root,
        notify: () => {},
        registry,
      });
      assert.ok(recorder);
      const key = registryKey('session-1');
      assert.equal(registry.get(key), recorder.factory);
      const other: ExtensionFactory = () => {};
      registry.set(key, other); // a reloaded copy
      await recorder.shutdown();
      assert.equal(registry.get(key), other);
    });
  });

  it('aborts a subagent whose turn a teammate takes over, and ignores teammates’ messages (S7.4, S14.7)', async () => {
    await withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.start('A task');
      await waitFor(
        () => fake.producer('child-1')?.turn?.status === 'running',
        'the subagent turn started',
      );
      const childThread = fake.threadOf('child-1') as string;
      fake.putItem(childThread, {
        id: 'remote-1',
        kind: 'user_message',
        author: {name: 'teammate'},
        content: {text: 'hello subagent'},
      });
      fake.supersede('child-1', 1);
      await waitFor(() => child.aborts === 1, 'the subagent aborted');
      child.settle(true);
      await childDone(parent);
      assert.equal(parent.host.contexts.length, 0);
      assert.equal(parent.host.aborts, 0, 'the session itself is not aborted');
      await shutdown(parent);
    });
  });

  it('does not record a resumed run that was not recorded when it started (S11.2)', async () => {
    await withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      const child = new Subagent('child-old', parent.root).load(
        parent.registry,
      );
      child.entries = [{type: 'message'}];
      child.run('Continue', 'Done');
      await sleep(200);
      assert.deepEqual(stateFiles(fake, 'child-old'), []);
      await shutdown(parent);
    });
  });

  it('keeps a subagent’s session from syncing when it is opened on its own (S11.9)', async () => {
    await withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.run('A task', 'Done');
      await childDone(parent);
      await shutdown(parent);
      const before = fake.calls().length;
      const opened = newSession(fake, {
        sessionId: 'child-1',
        checkout: REPO_CHECKOUT(root(fake)),
      });
      sessions.push(opened.session);
      simpleRun(opened.session, opened.host, 'directly', 'answer');
      await sleep(300);
      const status = opened.session.status();
      assert.equal(status.connection, 'inactive');
      assert.match(status.error?.message ?? '', /subagent's session/);
      assert.equal(fake.calls().length, before, 'no delta command');
      assert.equal(opened.session.statusLine(), undefined);
    });
  });

  it('with recordSubagents off, registers nothing and captures dispatch like any call (S11.1)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host} = newSession(fake, {
        sessionFile: PARENT_FILE,
        checkout: REPO_CHECKOUT(root(fake)),
        config: {recordSubagents: false},
      });
      sessions.push(session);
      assert.deepEqual(session.status().subagents, {state: 'off_by_setting'});
      simpleRun(session, host, 'parent', 'answer');
      await waitFor(
        () => session.status().mount.state === 'mounted',
        'mounted',
      );
      host.idle = false;
      session.onAgentStart();
      const wait = session.onToolCall({
        toolCallId: 'p-1',
        toolName: 'dispatch',
      });
      assert.ok(wait, 'dispatch is captured');
      await wait;
      session.onToolEnd({toolCallId: 'p-1', result: {}, isError: false});
      host.idle = true;
      session.onAgentSettled({aborted: false});
    });
  });
});

describe('a subagent’s session opened on its own', () => {
  it('is not recorded when the subagent never was, found by where its file is (S11.9, L15.16)', () =>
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

  it('leaves a recorded subagent’s state as it was, and says what it is (S11.9)', () =>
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

  it('still records a session outside the subagents’ directory (S11.9, L15.16)', () =>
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

describe('two sessions in one process', () => {
  it('records each session’s subagents when two sessions share a process (S11.1)', () =>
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
});

describe('a session without its lock', () => {
  it('starts no recorder for a session that couldn’t take its lock', () =>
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
});

describe('a subagent’s session, like a top-level one', () => {
  it('clears a streamed block the finished message leaves empty (S5.3)', () =>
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
});

describe('subagents in /delta status', () => {
  it("doesn't count threads that could not be created (S12.2)", () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      fake.script({
        childCreateError: {
          code: 'invalid_request',
          message: 'refused',
          retryable: false,
        },
      });
      for (const id of ['child-1', 'child-2']) {
        new Subagent(id, parent.root)
          .load(parent.registry)
          .run('Look into it', 'Done.');
      }
      await waitFor(() => {
        const s = parent.recorder.status();
        return s.state === 'on' && s.failed === 2;
      }, 'both subagents without a thread');
      await sleep(200);
      const status = parent.recorder.status();
      assert.equal(status.state, 'on');
      if (status.state !== 'on') return;
      assert.equal(status.recorded, 0);
      assert.equal(status.recording, 0);
      assert.equal(status.failed, 2);
      assert.ok(status.waiting > 0, JSON.stringify(status));
      const text = formatStatus(parent.session.status());
      assert.match(
        text,
        /Subagents: 0 threads recorded in this session, 0 recording now; 2 subagents' threads could not be created, \d+ records waiting/,
      );
      await shutdown(parent);
    }));

  it('counts a thread once it exists (S12.2)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      // Its thread is not there yet: nothing counted.
      fake.script({delays: {'thread create': 600}});
      new Subagent('child-1', parent.root)
        .load(parent.registry)
        .run('Look into it', 'Done.');
      await sleep(250);
      const before = parent.recorder.status();
      assert.deepEqual(before, {
        state: 'on',
        recorded: 0,
        recording: 1,
        failed: 0,
        waiting: 0,
      });
      await childDone(parent);
      assert.deepEqual(parent.recorder.status(), {
        state: 'on',
        recorded: 1,
        recording: 0,
        failed: 0,
        waiting: 0,
      });
      await shutdown(parent);
    }));
});
