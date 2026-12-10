// Subagents recorded as child threads (`subagents.ts`), against the fake
// `delta`. A subagent is a fake pi with the handlers the registered factory
// adds, and a fake `ctx` whose session header names the parent's file.

import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, describe, it} from 'node:test';
import type {
  ExtensionAPI,
  ExtensionFactory,
} from '@earendil-works/pi-coding-agent';
import type {DeltaRecord} from '../records.ts';
import type {DeltaSession} from '../session.ts';
import {
  REGISTRY_KEY,
  type SubagentRecorder,
  startSubagentRecorder,
} from '../subagents.ts';
import {
  contiguous,
  FAST_TIMING,
  type FakeDelta,
  newSession,
  REPO_CHECKOUT,
  type RecordingHost,
  repoSettings,
  simpleRun,
  sleep,
  testConfig,
  waitFor,
  withFake,
} from './helpers.ts';

const PARENT_FILE = '/tmp/session.jsonl';

// ---------------------------------------------------------------------------
// A fake subagent

type Handler = (event: unknown, ctx: unknown) => unknown;

class Subagent {
  readonly handlers = new Map<string, Handler[]>();
  readonly sessionId: string;
  cwd: string;
  /** What `getEntries()` returns: a resumed run has earlier messages. */
  entries: {type: string}[] = [];
  idle = true;
  aborts = 0;
  parentFile: string | undefined;
  throwFrom: 'header' | undefined;

  constructor(sessionId: string, cwd: string, parentFile = PARENT_FILE) {
    this.sessionId = sessionId;
    this.cwd = cwd;
    this.parentFile = parentFile;
  }

  /** Loads the registered factory, as pi-shared does for every subagent. */
  load(registry: Map<string, ExtensionFactory>): this {
    const factory = registry.get(REGISTRY_KEY);
    assert.ok(factory, 'the factory is registered');
    const pi = {
      on: (name: string, handler: Handler) => {
        const list = this.handlers.get(name) ?? [];
        list.push(handler);
        this.handlers.set(name, list);
        return () => {};
      },
    };
    factory(pi as unknown as ExtensionAPI);
    return this;
  }

  get ctx() {
    const self = this;
    return {
      cwd: this.cwd,
      sessionManager: {
        getHeader() {
          if (self.throwFrom === 'header') throw new Error('stale ctx');
          return {
            type: 'session',
            id: self.sessionId,
            parentSession: self.parentFile,
          };
        },
        getSessionId: () => this.sessionId,
        getSessionFile: () => `/tmp/subagents/${this.sessionId}.jsonl`,
        getEntries: () => this.entries,
      },
      isIdle: () => this.idle,
      abort: () => {
        this.aborts++;
      },
    };
  }

  /** Every handler for `name`, as pi runs them; returns the last result. */
  emit(name: string, event: Record<string, unknown> = {}): unknown {
    let result: unknown;
    for (const h of this.handlers.get(name) ?? []) {
      result = h({type: name, ...event}, this.ctx);
    }
    return result;
  }

  start(prompt: string): void {
    this.emit('input', {text: prompt, source: 'extension'});
    this.idle = false;
    this.emit('agent_start');
    const user = {role: 'user', content: prompt};
    this.emit('message_start', {message: user});
    this.emit('message_end', {message: user});
  }

  answer(text: string): void {
    const message = {
      role: 'assistant',
      content: [{type: 'text', text}],
      stopReason: 'stop',
    };
    this.emit('message_start', {message});
    this.emit('message_end', {message});
  }

  async tool(id: string, name: string, args: unknown): Promise<void> {
    const message = {
      role: 'assistant',
      content: [{type: 'toolCall', id, name, arguments: args}],
      stopReason: 'toolUse',
    };
    this.emit('message_start', {message});
    this.emit('message_end', {message});
    this.emit('tool_execution_start', {toolCallId: id, toolName: name, args});
    await this.emit('tool_call', {toolCallId: id, toolName: name, input: args});
  }

  toolEnd(id: string, name: string, text: string): void {
    this.emit('tool_execution_end', {
      toolCallId: id,
      toolName: name,
      result: {content: [{type: 'text', text}]},
      isError: false,
    });
  }

  settle(aborted = false): void {
    this.idle = true;
    this.emit('agent_settled', {aborted});
  }

  /** One whole run: prompt, answer, settled. */
  run(prompt: string, answer: string): void {
    this.start(prompt);
    this.answer(answer);
    this.settle();
  }
}

// ---------------------------------------------------------------------------
// Harness

interface Parent {
  session: DeltaSession;
  host: RecordingHost;
  recorder: SubagentRecorder;
  registry: Map<string, ExtensionFactory>;
  notes: string[];
  stderr: string[];
  root: string;
}

/** The parent's checkout root, as `detectCheckout` gives it: a real path. */
function root(fake: FakeDelta): string {
  return realpathSync(fake.root);
}

function startParent(
  fake: FakeDelta,
  sessions: DeltaSession[],
  options: {
    pid?: number;
    config?: Parameters<typeof testConfig>[1];
    manual?: boolean;
  } = {},
): Parent {
  if (options.manual) repoSettings(fake, {mode: 'manual'});
  const checkoutRoot = root(fake);
  const {session, host} = newSession(fake, {
    checkout: REPO_CHECKOUT(checkoutRoot),
    sessionFile: PARENT_FILE,
    pid: options.pid,
    config: options.config,
  });
  sessions.push(session);
  const registry = new Map<string, ExtensionFactory>();
  const notes: string[] = [];
  const stderr: string[] = [];
  const recorder = startSubagentRecorder({
    parent: session,
    config: testConfig(fake, options.config),
    sessionId: 'session-1',
    sessionFile: PARENT_FILE,
    cwd: checkoutRoot,
    notify: (m) => notes.push(m),
    stderr: (l) => stderr.push(l),
    childOptions: {timing: FAST_TIMING, pid: options.pid},
    registry,
    pid: options.pid,
  });
  assert.ok(recorder, 'the recorder started');
  return {session, host, recorder, registry, notes, stderr, root: checkoutRoot};
}

/** Shuts the parent down the way `index.ts` does. */
async function shutdown(parent: Parent): Promise<void> {
  await Promise.all([parent.session.shutdown(), parent.recorder.shutdown()]);
}

/** The parent connected, with a thread and a mounted checkout. */
async function parentReady(parent: Parent): Promise<string> {
  simpleRun(parent.session, parent.host, 'parent prompt', 'parent answer');
  await waitFor(
    () =>
      parent.session.status().connection === 'connected' &&
      parent.session.status().mount.state === 'mounted' &&
      parent.session.status().queued === 0,
    'the parent connected and mounted',
  );
  return parent.session.status().threadId as string;
}

function childThreads(fake: FakeDelta, parentThread: string) {
  return Object.values(fake.state().threads).filter(
    (t) => t.parent === parentThread,
  );
}

function childRecords(fake: FakeDelta, sessionId: string) {
  return fake.producer(sessionId)?.records ?? [];
}

function kinds(records: DeltaRecord[]): string[] {
  return records.map((r) => {
    const u = r.update as {sessionUpdate: string; state?: string};
    return u.sessionUpdate === 'state_update'
      ? `${u.state}`
      : u.sessionUpdate === 'tool_call_update'
        ? 'tool'
        : u.sessionUpdate;
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function livePids(fake: FakeDelta, kind: 'watch' | 'append' | 'mount') {
  return fake.state().pids[kind].filter(alive);
}

function stateFiles(fake: FakeDelta, sessionId: string): string[] {
  try {
    return readdirSync(fake.stateDir).filter((n) => n.startsWith(sessionId));
  } catch {
    return [];
  }
}

/** Waits until the subagent's controller has shut down after its run. */
async function childDone(parent: Parent, what = 'the subagent finished') {
  await waitFor(() => {
    const s = parent.recorder.status();
    return s.state === 'on' && s.recording === 0;
  }, what);
}

// ---------------------------------------------------------------------------

describe('subagents', () => {
  it('records a subagent as a child thread of the session, end to end', async () => {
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
      });
      assert.deepEqual(parent.notes, []);
      assert.deepEqual(parent.host.notes, []);

      await shutdown(parent);
      for (const kind of ['watch', 'append', 'mount'] as const) {
        assert.deepEqual(livePids(fake, kind), [], `no ${kind} left`);
      }
    });
  });

  it('records a later prompt to the same subagent in the same thread, also one that comes while it shuts down', async () => {
    await withFake(async (fake, sessions) => {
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

  it('records four subagents at once, each in its own thread, and leaves nothing behind', async () => {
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
      });
      await shutdown(parent);
      for (const kind of ['watch', 'append', 'mount'] as const) {
        assert.deepEqual(livePids(fake, kind), [], `no ${kind} left`);
      }
    });
  });

  it('records nothing for a subagent started while paused, nor in an unshared manual session', async () => {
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

  it('keeps recording a subagent when the session is paused after it started', async () => {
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

  it('waits for the session’s thread, then attaches the session’s worktree to a subagent created before it', async () => {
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
      const [thread] = childThreads(fake, parentThread);
      assert.ok(thread);
      const worktree = fake.state().worktrees[0]?.id;
      assert.ok(worktree);
      assert.deepEqual(thread.worktrees, [worktree]);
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

  it('continues a subagent run that crashed with pi, in the same thread, without loss or duplicates', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({receiptDelayMs: 150});
      const a = startParent(fake, sessions, {pid: 3_999_960});
      await parentReady(a);
      const child = new Subagent('child-1', a.root).load(a.registry);
      child.start('Before the crash');
      child.answer('Part of it reached Delta');
      await waitFor(
        () => (fake.producer('child-1')?.records.length ?? 0) >= 1,
        'something recorded',
      );
      crash(fake, a);
      assert.ok(stateFiles(fake, 'child-1').length > 0);

      // pi starts again and resumes the run from its session file.
      fake.script({});
      const b = startParent(fake, sessions, {pid: 3_999_961});
      const resumed = new Subagent('child-1', b.root).load(b.registry);
      resumed.entries = [{type: 'message'}, {type: 'message'}];
      resumed.run('Continue where you left off', 'Finished after the crash');
      await childDone(b);
      await waitFor(
        () => b.session.status().queued === 0,
        'the parent caught up',
      );

      const records = childRecords(fake, 'child-1');
      assert.ok(contiguous(records.map((r) => r.sequence)));
      assert.deepEqual(fake.state().conflicts ?? [], []);
      const recorded = records.filter((r) => r.disposition === 'recorded');
      const texts = recorded
        .filter((r) => 'content' in r.update)
        .map(
          (r) =>
            (r.update as {content: {text: string}[]}).content[0]?.text ?? '',
        );
      for (const text of [
        'Before the crash',
        'Part of it reached Delta',
        'Continue where you left off',
        'Finished after the crash',
      ]) {
        assert.equal(
          texts.filter((t) => t === text).length,
          1,
          `${text}: ${JSON.stringify(texts)}`,
        );
      }
      assert.equal(
        childThreads(fake, b.session.status().threadId as string).length,
        1,
      );
      assert.equal(fake.producer('child-1')?.turn?.status, 'finished');
      await shutdown(b);
      for (const kind of ['watch', 'append', 'mount'] as const) {
        assert.deepEqual(livePids(fake, kind), [], `no ${kind} left`);
      }
    });
  });

  it('sends what a subagent left unsent the next time the session starts', async () => {
    await withFake(async (fake, sessions) => {
      const a = startParent(fake, sessions, {pid: 3_999_962});
      await parentReady(a);
      // Delta stops answering appends for a while.
      fake.script({receiptDelayMs: 5000});
      const child = new Subagent('child-1', a.root).load(a.registry);
      child.run('Offline task', 'Answer that waits');
      await sleep(200);
      await shutdown(a);
      assert.match(
        a.stderr.join('\n'),
        /records? of this session's subagents (was|were) not sent/,
      );
      fake.killLiveChildren();
      fake.script({});
      const b = startParent(fake, sessions, {pid: 3_999_963});
      await waitFor(
        () => fake.producer('child-1')?.turn?.status === 'finished',
        'the subagent’s records sent',
      );
      await childDone(b);
      assert.deepEqual(b.recorder.status(), {
        state: 'on',
        recorded: 1,
        recording: 0,
      });
      await shutdown(b);
    });
  });

  it('does nothing without the subagents package’s registry', async () => {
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

  it('registers in the shared registry and removes only its own factory', async () => {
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
      assert.equal(registry.get(REGISTRY_KEY), recorder.factory);
      const other: ExtensionFactory = () => {};
      registry.set(REGISTRY_KEY, other); // a reloaded copy
      await recorder.shutdown();
      assert.equal(registry.get(REGISTRY_KEY), other);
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
      const factory = parent.registry.get(REGISTRY_KEY);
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

  it('captures a subagent’s tool calls against its own thread, and not the session’s dispatch call', async () => {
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

  it('captures a subagent’s first tool call although it comes before the subagent’s thread is connected', async () => {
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

  it('does not capture a subagent outside the session’s checkout, and gives it no worktree', async () => {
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

  it('aborts a subagent whose turn a teammate takes over, and ignores teammates’ messages', async () => {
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

  it('does not record a resumed run that was not recorded when it started', async () => {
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

  it('keeps a subagent’s session from syncing when it is opened on its own', async () => {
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

  it('with recordSubagents off, registers nothing and captures dispatch like any call', async () => {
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

/**
 * Simulates pi being killed: nothing more is written or sent by the session
 * or its subagents, and every `delta` child dies at once.
 */
function crash(fake: FakeDelta, parent: Parent): void {
  // biome-ignore lint/suspicious/noExplicitAny: reaching into controllers to simulate a crash
  const r = parent.recorder as any;
  r.closed = true;
  process.off('exit', r.backstop);
  const all: DeltaSession[] = [parent.session];
  for (const entry of r.entries.values()) {
    if (entry.session) all.push(entry.session);
  }
  for (const session of all) {
    // biome-ignore lint/suspicious/noExplicitAny: as in rerecord.test.ts
    const s = session as any;
    s.store.freeze();
    s.journalBroken = true;
    s.markStopped();
    void s.sender?.stop(0);
    void s.watch?.stop(0);
    void s.mount?.stop();
    process.off('exit', s.exitBackstop);
  }
  fake.killLiveChildren();
}
