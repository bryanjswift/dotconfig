// A fake subagent and a parent session with a subagent recorder, for the
// tests of `subagents.ts`. A subagent is a fake pi with the handlers the
// registered factory adds, and a fake `ctx` whose session header names the
// parent's file.

import assert from 'node:assert/strict';
import {readdirSync, realpathSync} from 'node:fs';
import type {
  ExtensionAPI,
  ExtensionFactory,
} from '@earendil-works/pi-coding-agent';
import type {DeltaRecord} from '../records.ts';
import type {DeltaSession, SessionOptions} from '../session.ts';
import {type SubagentRecorder, startSubagentRecorder} from '../subagents.ts';
import {
  alive,
  CAPTURE_TIMING,
  FAST_TIMING,
  type FakeDelta,
  newSession,
  REPO_CHECKOUT,
  type RecordingHost,
  repoSettings,
  simpleRun,
  testConfig,
  waitFor,
} from './helpers.ts';

export const PARENT_FILE = '/tmp/session.jsonl';

// ---------------------------------------------------------------------------
// A fake subagent

type Handler = (event: unknown, ctx: unknown) => unknown;

export class Subagent {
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
    const factories = [...registry.values()];
    assert.ok(factories.length > 0, 'a factory is registered');
    const pi = {
      on: (name: string, handler: Handler) => {
        const list = this.handlers.get(name) ?? [];
        list.push(handler);
        this.handlers.set(name, list);
        return () => {};
      },
    };
    // As pi-shared does: every registered factory, in order.
    for (const factory of factories) factory(pi as unknown as ExtensionAPI);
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
    await this.callTool(id, name, args);
  }

  /**
   * A tool call as `tool` makes it, returning what pi is given to wait for
   * before it runs the tool: undefined when it isn't asked to wait.
   */
  callTool(id: string, name: string, args: unknown): unknown {
    const message = {
      role: 'assistant',
      content: [{type: 'toolCall', id, name, arguments: args}],
      stopReason: 'toolUse',
    };
    this.emit('message_start', {message});
    this.emit('message_end', {message});
    this.emit('tool_execution_start', {toolCallId: id, toolName: name, args});
    return this.emit('tool_call', {
      toolCallId: id,
      toolName: name,
      input: args,
    });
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

export interface Parent {
  session: DeltaSession;
  host: RecordingHost;
  recorder: SubagentRecorder;
  registry: Map<string, ExtensionFactory>;
  notes: string[];
  stderr: string[];
  root: string;
}

/** The parent's checkout root, as `detectCheckout` gives it: a real path. */
export function root(fake: FakeDelta): string {
  return realpathSync(fake.root);
}

export function startParent(
  fake: FakeDelta,
  sessions: DeltaSession[],
  options: {
    pid?: number;
    config?: Parameters<typeof testConfig>[1];
    manual?: boolean;
    timing?: Partial<typeof FAST_TIMING> & Record<string, number>;
    sessionId?: string;
    sessionFile?: string;
    /** Shared with another parent, as two sessions in one process share it. */
    registry?: Map<string, ExtensionFactory>;
    /** Examines the checkout; a test holds it to hold the mode unknown. */
    detectCheckout?: SessionOptions['detectCheckout'];
  } = {},
): Parent {
  if (options.manual) repoSettings(fake, {mode: 'manual'});
  const checkoutRoot = root(fake);
  const sessionId = options.sessionId ?? 'session-1';
  const sessionFile = options.sessionFile ?? PARENT_FILE;
  // A subagent's tool call waits for `thread capture start` at most
  // `captureStartTimeoutMs`: as long here as `CAPTURE_TIMING` makes it, so
  // that this limit isn't the one a slow start of the fake reaches. The
  // call still waits no longer than `childConnectWaitMs`, five seconds
  // here as by default, for its thread's setup and the capture's start
  // together: when those haven't both finished by then, the call goes
  // ahead, and the capture may not be running yet. A test can set either
  // limit itself.
  const timing = {
    ...FAST_TIMING,
    captureStartTimeoutMs: CAPTURE_TIMING.captureStartTimeoutMs,
    ...options.timing,
  };
  const {session, host} = newSession(fake, {
    sessionId,
    checkout: REPO_CHECKOUT(checkoutRoot),
    sessionFile,
    pid: options.pid,
    config: options.config,
    timing,
    ...(options.detectCheckout && {detectCheckout: options.detectCheckout}),
  });
  sessions.push(session);
  const registry = options.registry ?? new Map<string, ExtensionFactory>();
  const notes: string[] = [];
  const stderr: string[] = [];
  const recorder = startSubagentRecorder({
    parent: session,
    config: testConfig(fake, options.config),
    sessionId,
    sessionFile,
    cwd: checkoutRoot,
    notify: (m) => notes.push(m),
    stderr: (l) => stderr.push(l),
    childOptions: {timing, pid: options.pid},
    registry,
    pid: options.pid,
  });
  assert.ok(recorder, 'the recorder started');
  return {session, host, recorder, registry, notes, stderr, root: checkoutRoot};
}

/** Shuts the parent down the way `index.ts` does. */
export async function shutdown(parent: Parent): Promise<void> {
  await Promise.all([parent.session.shutdown(), parent.recorder.shutdown()]);
}

/** The parent connected, with a thread and a mounted checkout. */
export async function parentReady(parent: Parent): Promise<string> {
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

export function childThreads(fake: FakeDelta, parentThread: string) {
  return Object.values(fake.state().threads).filter(
    (t) => t.parent === parentThread,
  );
}

export function childRecords(fake: FakeDelta, sessionId: string) {
  return fake.producer(sessionId)?.records ?? [];
}

export function kinds(records: DeltaRecord[]): string[] {
  return records.map((r) => {
    const u = r.update as {sessionUpdate: string; state?: string};
    return u.sessionUpdate === 'state_update'
      ? `${u.state}`
      : u.sessionUpdate === 'tool_call_update'
        ? 'tool'
        : u.sessionUpdate;
  });
}

export function livePids(fake: FakeDelta, kind: 'watch' | 'append' | 'mount') {
  return fake.state().pids[kind].filter(alive);
}

export function stateFiles(fake: FakeDelta, sessionId: string): string[] {
  try {
    return readdirSync(fake.stateDir).filter((n) => n.startsWith(sessionId));
  } catch {
    return [];
  }
}

/** Waits until the subagent's controller has shut down after its run. */
export async function childDone(
  parent: Parent,
  what = 'the subagent finished',
) {
  await waitFor(() => {
    const s = parent.recorder.status();
    return s.state === 'on' && s.recording === 0;
  }, what);
}

/**
 * Simulates pi being killed: nothing more is written or sent by the session
 * or its subagents, and every `delta` child dies at once.
 */
export function crash(fake: FakeDelta, parent: Parent): void {
  // biome-ignore lint/suspicious/noExplicitAny: reaching into controllers to simulate a crash
  const r = parent.recorder as any;
  r.closed = true;
  process.off('exit', r.backstop);
  const all: DeltaSession[] = [parent.session];
  for (const entry of r.entries.values()) {
    if (entry.session) all.push(entry.session);
  }
  for (const session of all) {
    // biome-ignore lint/suspicious/noExplicitAny: as `crash` in helpers.ts
    const s = session as any;
    s.store.freeze();
    s.journalBroken = true;
    s.markStopped();
    void s.sender?.stop(0);
    void s.watch?.stop(0);
    void s.mount?.stop();
    process.off('exit', s.exitBackstop);
  }
  // pi and every watch gone: Delta ends the subagents' running turns.
  fake.crash();
}

/** The recorder's entry for a subagent (its controller, whether closing). */
export function entryOf(parent: Parent, sessionId: string) {
  // biome-ignore lint/suspicious/noExplicitAny: watching the recorder's state
  return (parent.recorder as any).entries.get(sessionId) as
    | {session: unknown; closing: Promise<void> | undefined}
    | undefined;
}

/** The texts a producer got recorded, in order. */
export function recordedTexts(fake: FakeDelta, externalId: string): string[] {
  return (fake.producer(externalId)?.records ?? [])
    .filter((r) => r.disposition === 'recorded' && 'content' in r.update)
    .map(
      (r) =>
        (r.update as {content: {type?: string; text?: string}[]}).content[0]
          ?.text ?? '',
    );
}
