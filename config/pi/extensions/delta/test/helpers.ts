// Test helpers: a fake `delta` in a temp directory, a recording Host, and a
// session factory with short timings.

import assert from 'node:assert/strict';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {type DeltaConfig, defaultConfig} from '../config.ts';
import type {CheckoutInfo} from '../git.ts';
import type {ContextBatch} from '../inbox.ts';
import type {DeltaRecord} from '../records.ts';
import {
  type DeltaSession,
  type Host,
  type SessionOptions,
  startDeltaSession,
} from '../session.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeScript = path.join(here, 'fake-delta.mjs');

export interface FakeProducer {
  source: string;
  externalId: string;
  threadId: string;
  nextSequence: number;
  records: (DeltaRecord & {disposition: string})[];
  turn: {sequence: number; status: string} | null;
  turns: number[];
}

export interface FakeState {
  threads: Record<
    string,
    {
      id: string;
      visibility?: string;
      url?: string | null;
      items: Record<string, unknown>[];
      title?: string | null;
      invited?: string[];
      worktrees?: string[];
      /** Set for a child thread: its parent's ID. */
      parent?: string;
      /** A child's reference, `<root>#s=<shareKey>`. */
      reference?: string;
      worktreeMode?: 'shared' | 'isolated' | 'none';
      /** What the thread shows; see `FakeDelta.shown`. */
      shown?: (ShownItem & {key: string; removed: boolean})[];
    }
  >;
  producers: Record<string, FakeProducer>;
  /** `producer`: only that producer's watch sees the event. */
  events: {thread: string; producer?: string; event: Record<string, unknown>}[];
  worktrees: {id: string; directories: string[]; attached: string[]}[];
  pids: {watch: number[]; mount: number[]; append: number[]};
  /** Each watch's producer (`source|externalId`). */
  watchers?: {pid: number; producer: string}[];
  consumed: Record<string, unknown>;
  counter: number;
  /** Directory -> the worktree first mounted on it. */
  bindings?: Record<string, string>;
  /** Resends whose content differed from what Delta had at that sequence. */
  conflicts?: {sequence: number; stored: unknown; sent: unknown}[];
  /** `thread capture`: running while it has `startedAt` and no `endedAt`. */
  captures?: FakeCapture[];
}

/**
 * A message or tool call as the thread shows it: a message's last text, a
 * tool call's fields as its updates left them. In the order each first
 * appeared.
 */
export interface ShownItem {
  kind: 'user_message' | 'agent_message' | 'agent_thought' | 'tool_call';
  /** The `messageId` or `toolCallId`. */
  id: string;
  text?: string;
  status?: string;
  title?: string;
  /** A tool call's output text. */
  output?: string;
}

export interface FakeCapture {
  threadId: string;
  externalId: string;
  toolCallId: string;
  ownerPid?: number;
  startedAt?: number;
  endedAt?: number;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export class FakeDelta {
  readonly dir: string;
  readonly binary: string;
  readonly stateDir: string;
  readonly root: string;

  constructor() {
    this.root = mkdtempSync(path.join(os.tmpdir(), 'pi-delta-test-'));
    this.dir = path.join(this.root, 'fake');
    this.stateDir = path.join(this.root, 'state');
    mkdirSync(this.dir);
    mkdirSync(path.join(this.root, 'bin'));
    this.binary = path.join(this.root, 'bin', 'delta');
    writeFileSync(
      this.binary,
      `#!/bin/sh\nFAKE_DELTA_DIR='${this.dir}' exec '${process.execPath}' '${fakeScript}' "$@"\n`,
    );
    chmodSync(this.binary, 0o755);
  }

  /**
   * A `deltaBinary` that is a wrapper script: `/bin/sh` runs the fake as its
   * child instead of replacing itself with it, so killing the script alone
   * leaves the fake running (S13.3). The fake's PIDs in
   * `state().pids` are the children's.
   */
  wrapper(): string {
    const file = path.join(this.root, 'bin', 'delta-wrapper');
    writeFileSync(
      file,
      `#!/bin/sh\nFAKE_DELTA_DIR='${this.dir}' '${process.execPath}' '${fakeScript}' "$@"\n`,
    );
    chmodSync(file, 0o755);
    return file;
  }

  script(value: Record<string, unknown>): void {
    writeFileSync(path.join(this.dir, 'script.json'), JSON.stringify(value));
  }

  state(): FakeState {
    try {
      return JSON.parse(
        readFileSync(path.join(this.dir, 'state.json'), 'utf8'),
      ) as FakeState;
    } catch {
      return {
        threads: {},
        producers: {},
        events: [],
        worktrees: [],
        pids: {watch: [], mount: [], append: []},
        consumed: {},
        counter: 0,
      };
    }
  }

  /**
   * Takes the fake's lock, breaking one left by a fake `delta` killed while
   * holding it, as the fake does (`withLock` in `fake-delta.mjs`).
   */
  private lock(): string {
    const lock = path.join(this.dir, 'lock.d');
    for (let i = 0; ; i++) {
      try {
        mkdirSync(lock);
        return lock;
      } catch {
        if (i > 2000) throw new Error('lock timeout');
        try {
          if (Date.now() - statSync(lock).mtimeMs > 2000) rmdirSync(lock);
        } catch {
          // gone already
        }
        sleepSync(2);
      }
    }
  }

  /** Read-modify-write under the fake's lock. */
  update(fn: (state: FakeState) => void): void {
    const lock = this.lock();
    try {
      const s = this.state();
      s.threads ??= {};
      s.producers ??= {};
      s.events ??= [];
      s.worktrees ??= [];
      s.consumed ??= {};
      s.pids ??= {watch: [], mount: [], append: []};
      s.counter ??= 0;
      fn(s);
      const file = path.join(this.dir, 'state.json');
      writeFileSync(`${file}.t`, JSON.stringify(s));
      renameSync(`${file}.t`, file);
    } finally {
      rmdirSync(lock);
    }
  }

  producer(externalId: string, source = 'pi'): FakeProducer | undefined {
    return this.state().producers[`${source}|${externalId}`];
  }

  threadOf(externalId: string): string | undefined {
    return this.producer(externalId)?.threadId;
  }

  /**
   * What the thread shows, as the fake models Delta: each message and tool
   * call once, where it first appeared, as later records left it; removed
   * messages left out. Session 1's thread unless another is named.
   */
  shown(threadId = this.threadOf('session-1')): ShownItem[] {
    if (!threadId) return [];
    return (this.state().threads[threadId]?.shown ?? [])
      .filter((e) => !e.removed)
      .map(({key: _key, removed: _removed, ...item}) => item);
  }

  /** One-shot commands slowed down by the `delays` script key. */
  oneshotPids(): {command: string; pid: number}[] {
    try {
      return readFileSync(path.join(this.dir, 'oneshot-pids.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as {command: string; pid: number});
    } catch {
      return [];
    }
  }

  calls(): string[][] {
    try {
      return readFileSync(path.join(this.dir, 'calls.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as string[]);
    } catch {
      return [];
    }
  }

  /** A remote participant's item, as a watch `item` event and in snapshots. */
  putItem(threadId: string, item: Record<string, unknown>): void {
    this.update((s) => {
      const t = s.threads[threadId];
      if (!t) throw new Error(`no thread ${threadId}`);
      const i = t.items.findIndex((x) => x.id === item.id);
      if (i >= 0) t.items[i] = item;
      else t.items.push(item);
      s.events.push({thread: threadId, event: {type: 'item', item}});
    });
  }

  appendItem(threadId: string, id: string, text: string): void {
    this.update((s) => {
      const t = s.threads[threadId];
      const item = t?.items.find((x) => x.id === id);
      if (!t || !item) throw new Error(`no item ${id}`);
      const content = (item.content ?? {}) as {text?: string};
      item.content = {...content, text: `${content.text ?? ''}${text}`};
      s.events.push({thread: threadId, event: {type: 'item.append', id, text}});
    });
  }

  event(threadId: string, event: Record<string, unknown>): void {
    this.update((s) => {
      s.events.push({thread: threadId, event});
    });
  }

  /** Someone else takes the turn: the producer's turn becomes superseded. */
  supersede(externalId: string, sequence: number): void {
    this.update((s) => {
      const p = s.producers[`pi|${externalId}`];
      if (!p) throw new Error('no producer');
      if (p.turn?.sequence === sequence) p.turn.status = 'superseded';
      s.events.push({
        thread: p.threadId,
        event: {type: 'producer.turn', sequence, status: 'superseded'},
      });
    });
  }

  /**
   * A teammate starts (`running`) or ends (`idle`) a turn in the thread.
   * Starting one takes over any producer's running turn, as Delta does.
   */
  teammateTurn(threadId: string, state: 'running' | 'idle'): void {
    this.update((s) => {
      const k = `teammate|${threadId}`;
      s.producers[k] ??= {
        source: 'teammate',
        externalId: threadId,
        threadId,
        nextSequence: 1,
        records: [],
        turn: null,
        turns: [],
      };
      const t = s.producers[k];
      if (state === 'running') {
        for (const [other, p] of Object.entries(s.producers)) {
          if (p.threadId !== threadId || p.turn?.status !== 'running') continue;
          p.turn.status = 'superseded';
          s.events.push({
            thread: threadId,
            producer: other,
            event: {
              type: 'producer.turn',
              sequence: p.turn.sequence,
              status: 'superseded',
            },
          });
        }
        const sequence = t.nextSequence++;
        t.turns.push(sequence);
        t.turn = {sequence, status: 'running'};
      } else if (t.turn?.status === 'running') {
        t.turn.status = 'finished';
      }
      s.events.push({
        thread: threadId,
        event: {type: 'turn', state, turn_id: null, user: null},
      });
    });
  }

  /** A producer that already has records the local state doesn't know about. */
  seedProducer(externalId: string, nextSequence: number): string {
    let id = '';
    this.update((s) => {
      s.counter++;
      id = `thread-${s.counter}`;
      s.threads[id] = {id, items: [], url: null, visibility: 'private'};
      s.producers[`pi|${externalId}`] = {
        source: 'pi',
        externalId,
        threadId: id,
        nextSequence,
        records: [],
        turn: null,
        turns: [],
      };
    });
    return id;
  }

  /**
   * Kills every long-lived fake `delta` at once, as a crash of pi would.
   * Done holding the fake's lock, so that none dies holding it.
   */
  killLiveChildren(): void {
    const lock = this.lock();
    try {
      const s = this.state();
      for (const pid of [...s.pids.watch, ...s.pids.mount, ...s.pids.append]) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // gone
        }
      }
    } finally {
      rmdirSync(lock);
    }
  }

  /**
   * pi killed: every long-lived fake `delta` dies at once, and, as Delta
   * does once a producer's watch and its owner have both exited, each
   * producer whose watch died has its running turn ended as superseded.
   * (`killLiveChildren` alone leaves the turns running, as an orphaned
   * watch that lives on does.)
   */
  crash(): void {
    const lock = this.lock();
    let killed: {pid: number; producer: string}[] = [];
    try {
      const s = this.state();
      for (const pid of [...s.pids.watch, ...s.pids.mount, ...s.pids.append]) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // gone
        }
      }
      killed = s.watchers ?? [];
    } finally {
      rmdirSync(lock);
    }
    this.update((s) => {
      for (const producer of new Set(killed.map((w) => w.producer))) {
        const p = s.producers[producer];
        if (p?.turn?.status !== 'running') continue;
        p.turn.status = 'superseded';
        s.events.push({
          thread: p.threadId,
          producer,
          event: {
            type: 'producer.turn',
            sequence: p.turn.sequence,
            status: 'superseded',
          },
        });
      }
      s.watchers = [];
    });
  }

  cleanup(): void {
    this.killLiveChildren();
    // A child killed just now may still be writing its last file.
    rmSync(this.root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
}

export interface RecordingHost extends Host {
  notes: {message: string; level: string}[];
  /** Lines the session wrote to stderr. */
  stderr: string[];
  statuses: (string | undefined)[];
  aborts: number;
  idle: boolean;
  contexts: {batch: ContextBatch; delivery: 'append' | 'steer'}[];
}

export function recordingHost(): RecordingHost {
  const host: RecordingHost = {
    notes: [],
    stderr: [],
    statuses: [],
    aborts: 0,
    idle: true,
    contexts: [],
    notify(message, level) {
      host.notes.push({message, level});
    },
    setStatus(text) {
      host.statuses.push(text);
    },
    isIdle: () => host.idle,
    abort() {
      host.aborts++;
    },
    sendContext(batch, delivery) {
      host.contexts.push({batch, delivery});
    },
  };
  return host;
}

export const FAST_TIMING = {
  retryBaseMs: 20,
  retryMaxMs: 200,
  maxConsecutiveFailures: 4,
  killGraceMs: 300,
  watchReadyTimeoutMs: 5000,
  mountReadyTimeoutMs: 5000,
  quietMs: 80,
  shutdownFlushMs: 2000,
  pauseDrainMs: 2000,
  reconnectDelayMs: 200,
  reconnectMaxMs: 400,
  oneShotAttempts: 3,
  saveDelayMs: 20,
  stableMs: 30_000,
  shareLinkWaitMs: 3000,
};

export function testConfig(
  fake: FakeDelta,
  overrides: Partial<DeltaConfig> = {},
): DeltaConfig {
  return {
    ...defaultConfig(fake.root),
    enabled: true,
    // Most tests are about a session that syncs.
    defaultMode: 'private',
    deltaBinary: fake.binary,
    stateDir: fake.stateDir,
    ...overrides,
  };
}

export const REPO_CHECKOUT = (root: string): CheckoutInfo => ({
  root,
  hasRemote: true,
  mountable: true,
});

export const NO_CHECKOUT: CheckoutInfo = {
  hasRemote: false,
  mountable: false,
  reason: 'not a Git checkout',
};

export function newSession(
  fake: FakeDelta,
  options: Omit<Partial<SessionOptions>, 'config'> & {
    sessionId?: string;
    checkout?: CheckoutInfo;
    config?: Partial<DeltaConfig>;
  } = {},
): {session: DeltaSession; host: RecordingHost} {
  const {checkout: given, config, host: givenHost, ...rest} = options;
  const host = (givenHost as RecordingHost | undefined) ?? recordingHost();
  const checkout = given ?? NO_CHECKOUT;
  const session = startDeltaSession({
    config: testConfig(fake, config),
    sessionId: 'session-1',
    sessionFile: '/tmp/session.jsonl',
    cwd: checkout.root ?? fake.root,
    host,
    timing: FAST_TIMING,
    detectCheckout: async () => checkout,
    stderr: (line) => host.stderr.push(line),
    ...rest,
  });
  if (!session) throw new Error('session did not start');
  return {session, host};
}

/** Runs `fn` with a fresh fake, then shuts down every session and cleans up. */
export async function withFake(
  fn: (fake: FakeDelta, sessions: DeltaSession[]) => Promise<void>,
): Promise<void> {
  const fake = new FakeDelta();
  const sessions: DeltaSession[] = [];
  try {
    await fn(fake, sessions);
  } finally {
    for (const s of sessions) await s.shutdown();
    fake.cleanup();
  }
}

/** A session in a Git checkout with a remote (private mode by default). */
export function privateSession(
  fake: FakeDelta,
  sessions: DeltaSession[],
  extra: Parameters<typeof newSession>[1] = {},
): {session: DeltaSession; host: RecordingHost} {
  const result = newSession(fake, {
    checkout: REPO_CHECKOUT(fake.root),
    ...extra,
  });
  sessions.push(result.session);
  return result;
}

export function contiguous(seqs: number[]): boolean {
  return seqs.every((s, i) => s === i + 1);
}

/** Writes `.delta/settings.json` in the fake's checkout. */
export function repoSettings(fake: FakeDelta, threads: unknown): void {
  mkdirSync(path.join(fake.root, '.delta'), {recursive: true});
  writeFileSync(
    path.join(fake.root, '.delta', 'settings.json'),
    typeof threads === 'string' ? threads : JSON.stringify({threads}),
  );
}

export async function waitFor(
  condition: () => boolean,
  what: string,
  timeoutMs = 8000,
): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** One agent run: start, a user message, an answer, settled. */
export function simpleRun(
  session: DeltaSession,
  host: RecordingHost,
  prompt: string,
  answer: string,
): void {
  host.idle = false;
  session.onAgentStart();
  session.onMessageEnd({role: 'user', content: prompt});
  session.onMessageEnd({
    role: 'assistant',
    content: [{type: 'text', text: answer}],
    stopReason: 'stop',
  });
  host.idle = true;
  session.onAgentSettled({aborted: false});
}

export function journalLines(
  fake: FakeDelta,
  sessionId = 'session-1',
  generation = 0,
): DeltaRecord[] {
  const name =
    generation === 0
      ? `${sessionId}.journal.jsonl`
      : `${sessionId}.g${generation}.journal.jsonl`;
  try {
    return readFileSync(path.join(fake.stateDir, name), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as DeltaRecord);
  } catch {
    return [];
  }
}

export function stateFile(
  fake: FakeDelta,
  sessionId = 'session-1',
): Record<string, unknown> {
  return JSON.parse(
    readFileSync(path.join(fake.stateDir, `${sessionId}.json`), 'utf8'),
  ) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Reading what happened

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function isIdle(r: {update: unknown} | undefined): boolean {
  const u = r?.update as {sessionUpdate?: string; state?: string} | undefined;
  return u?.sessionUpdate === 'state_update' && u.state === 'idle';
}

/** Anything as one string, to search it or to show it in a failure. */
export const text = (r: unknown) => JSON.stringify(r);

/** The footer as pi last drew it, not as the session would draw it now. */
export function footer(host: RecordingHost): string | undefined {
  return host.statuses.at(-1);
}

// ---------------------------------------------------------------------------
// Session 1 as the fake sees it

export function turn(fake: FakeDelta) {
  return fake.producer('session-1')?.turn;
}

export function records(fake: FakeDelta) {
  return fake.producer('session-1')?.records ?? [];
}

export function dispositions(fake: FakeDelta, text: string): string[] {
  return records(fake)
    .filter(
      (r) =>
        (r.update as {content?: {text?: string}[]}).content?.[0]?.text === text,
    )
    .map((r) => r.disposition);
}

export function runnings(fake: FakeDelta): number {
  return records(fake).filter(
    (r) =>
      r.update.sessionUpdate === 'state_update' && r.update.state === 'running',
  ).length;
}

export function teammate(fake: FakeDelta, thread: string) {
  return fake.state().producers[`teammate|${thread}`]?.turn;
}

/** What the thread shows: message text, or a tool call's ID and status. */
export function shown(fake: FakeDelta): string[] {
  return fake
    .shown()
    .map((i) =>
      i.kind === 'tool_call' ? `${i.id}:${i.status}` : (i.text ?? ''),
    );
}

// ---------------------------------------------------------------------------
// Reaching into a session

// biome-ignore lint/suspicious/noExplicitAny: reaching into the controller
type Internals = any;

export const inside = (session: DeltaSession): Internals => session;

export const answer = (text: string) => ({
  role: 'assistant',
  stopReason: 'stop',
  content: [{type: 'text', text}],
});

export async function connected(session: DeltaSession): Promise<void> {
  assert.equal(await session.connect(), true);
  await waitFor(() => inside(session).threadIdle, 'the thread seen idle');
}

/** Waits until the session is connected and its store has nothing to send. */
export async function drained(session: DeltaSession, what = 'drained') {
  await waitFor(
    () =>
      session.status().connection === 'connected' &&
      inside(session).store.drained,
    what,
  );
}

/** Waits until the session is connected and its status counts nothing queued. */
export async function allSent(session: DeltaSession, what = 'drained') {
  await waitFor(
    () =>
      session.status().connection === 'connected' &&
      session.status().queued === 0,
    what,
  );
}

/** pi is killed: nothing more is written or sent, and its children die. */
export function crash(fake: FakeDelta, session: DeltaSession): void {
  const s = inside(session);
  s.store.freeze();
  s.journalBroken = true;
  s.markStopped();
  void s.sender?.stop(0);
  void s.watch?.stop(0);
  void s.mount?.stop();
  fake.killLiveChildren();
}

// ---------------------------------------------------------------------------
// A reply cut off by pi exiting

/** What a record shows in the thread: a message ID or a tool call's state. */
export function key(r: DeltaRecord): string | undefined {
  const u = r.update as {
    sessionUpdate: string;
    messageId?: string;
    toolCallId?: string;
    status?: string;
  };
  if (u.messageId) return u.messageId;
  if (u.sessionUpdate === 'tool_call_update') {
    return `${u.toolCallId}:${u.status}`;
  }
  return undefined;
}

/** Message and tool-call records Delta wrote, in the order it wrote them. */
export function written(fake: FakeDelta): string[] {
  return (fake.producer('session-1')?.records ?? [])
    .filter((r) => r.disposition === 'recorded')
    .map(key)
    .filter((k): k is string => k !== undefined);
}

const REPLY: Omit<DeltaRecord, 'sequence'>[] = [
  {
    schemaVersion: 1,
    turnSequence: 1,
    update: {
      sessionUpdate: 'user_message',
      messageId: 'pi-m90',
      content: [{type: 'text', text: 'a question'}],
    },
  },
  {
    schemaVersion: 1,
    turnSequence: 1,
    update: {
      sessionUpdate: 'agent_message',
      messageId: 'pi-m91',
      content: [{type: 'text', text: 'the reply'}],
    },
  },
  {
    schemaVersion: 1,
    turnSequence: 1,
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      name: 'read',
      title: 'Read a.txt',
      kind: 'read',
      status: 'pending',
      rawInput: {path: 'a.txt'},
    },
  },
  {
    schemaVersion: 1,
    turnSequence: 1,
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'completed',
      content: [{type: 'content', content: {type: 'text', text: 'ok'}}],
    },
  },
  {
    schemaVersion: 1,
    turnSequence: 1,
    update: {
      sessionUpdate: 'state_update',
      state: 'idle',
      stopReason: 'end_turn',
    },
  },
];

/** The thread should end up holding this, in this order, once each. */
export const EXPECTED = [
  'pi-m90',
  'pi-m91',
  'call-1:pending',
  'call-1:completed',
];

/**
 * A session whose turn's `running` reached Delta, and whose user message,
 * reply, tool call and `idle` were then written to `thread append` (handed)
 * but never acknowledged before pi exited. With pi and its watch gone, Delta
 * ends the turn. `handed: false` leaves them never handed instead.
 */
export async function cutShort(fake: FakeDelta, handed = true): Promise<void> {
  const a = newSession(fake, {
    checkout: REPO_CHECKOUT(fake.root),
    pid: 3_999_950,
  });
  a.host.idle = false;
  a.session.onAgentStart();
  await waitFor(
    () =>
      a.session.status().queued === 0 &&
      fake.producer('session-1')?.turn?.status === 'running',
    'turn started in Delta',
  );
  await a.session.shutdown();
  const journal = path.join(fake.stateDir, 'session-1.journal.jsonl');
  const statePath = path.join(fake.stateDir, 'session-1.json');
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  const next = state.nextSequence as number;
  appendFileSync(
    journal,
    REPLY.map((r, i) => `${JSON.stringify({...r, sequence: next + i})}\n`).join(
      '',
    ),
  );
  if (handed) {
    state.sentThrough = next + REPLY.length - 1;
    writeFileSync(statePath, JSON.stringify(state));
  }
  fake.supersede('session-1', 1);
}

/** The thread holds `EXPECTED` once, in order, in a turn that finished. */
export function assertComplete(fake: FakeDelta): void {
  assert.deepEqual(written(fake), EXPECTED, JSON.stringify(records(fake)));
  const all = records(fake);
  assert.ok(contiguous(all.map((r) => r.sequence)));
  const reply = all.find(
    (r) => r.disposition === 'recorded' && key(r) === 'pi-m91',
  );
  assert.ok(reply?.turnSequence && reply.turnSequence !== 1);
  const start = all.find((r) => r.sequence === reply.turnSequence);
  assert.equal(
    (start?.update as {state?: string} | undefined)?.state,
    'running',
  );
  assert.equal(fake.producer('session-1')?.turn?.status, 'finished');
}

// ---------------------------------------------------------------------------
// Edit attribution (`thread capture`)

/**
 * Generous caps, so that a slow machine starting the fake doesn't count as a
 * timeout. Tests of the caps set their own.
 */
export const CAPTURE_TIMING = {
  ...FAST_TIMING,
  captureStartTimeoutMs: 15_000,
  captureStopTimeoutMs: 15_000,
  captureMaxFailures: 3,
};

/** A connected session with its checkout mounted, in a run. */
export async function mounted(
  fake: FakeDelta,
  sessions: DeltaSession[],
  extra: Parameters<typeof privateSession>[2] = {},
) {
  const result = privateSession(fake, sessions, {
    timing: CAPTURE_TIMING,
    ...extra,
  });
  const {session, host} = result;
  host.idle = false;
  session.onAgentStart();
  await waitFor(
    () =>
      session.status().connection === 'connected' &&
      session.status().mount.state === 'mounted',
    'the mount',
  );
  return result;
}

export const call = (toolCallId: string, toolName = 'bash') => ({
  toolCallId,
  toolName,
});

export const ended = (toolCallId: string, isError = false) => ({
  toolCallId,
  result: {content: [{type: 'text', text: 'done'}]},
  isError,
});

export const captureCalls = (fake: FakeDelta) =>
  fake.calls().filter((c) => c.includes('capture'));

/** `start c1`, `stop c1`, ... in the order the commands were run. */
export const commands = (fake: FakeDelta) =>
  captureCalls(fake).map(
    (c) => `${c[3]} ${c[c.indexOf('--tool-call-id') + 1]}`,
  );

export const captured = (fake: FakeDelta, toolCallId: string) =>
  fake.state().captures?.find((c) => c.toolCallId === toolCallId);

export const running = (fake: FakeDelta) =>
  (fake.state().captures ?? [])
    .filter((c) => c.startedAt !== undefined && c.endedAt === undefined)
    .map((c) => c.toolCallId)
    .sort();

/** `thread capture` processes still running. */
export const leftover = (fake: FakeDelta) =>
  fake
    .oneshotPids()
    .filter((p) => p.command.startsWith('thread capture') && alive(p.pid));

/** The calls `holdCli` saw, and the way to let held answers through. */
export interface Held {
  calls: unknown[][];
  /** Whether a call is being held now. */
  holding: boolean;
  release(): void;
}

/**
 * Replaces the session's `delta` command `name`: the calls `when` picks get
 * their answer (the real one, or `answer`'s) only after `release()`.
 */
export function holdCli(
  session: DeltaSession,
  name: string,
  when: (args: unknown[], n: number) => boolean,
  answer?: (real: () => Promise<unknown>) => Promise<unknown>,
): Held {
  const cli = inside(session).cli;
  const real = cli[name].bind(cli);
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held: Held = {calls: [], holding: false, release: () => release()};
  cli[name] = async (...args: unknown[]) => {
    held.calls.push(args);
    const pick = when(args, held.calls.length);
    const result = await (answer ? answer(() => real(...args)) : real(...args));
    if (pick) {
      held.holding = true;
      await released;
    }
    return result;
  };
  return held;
}

/**
 * Moves the session to a new thread (S6.7), as when its state and Delta
 * can't be made to agree, and waits until it records into that thread.
 */
export async function moveToNewThread(session: DeltaSession): Promise<string> {
  const before = session.status();
  inside(session).restartInNewGeneration('a test moved it');
  await waitFor(() => {
    const now = session.status();
    return (
      now.generation === before.generation + 1 &&
      now.connection === 'connected' &&
      !!now.threadId
    );
  }, 'the new thread');
  return session.status().threadId ?? '';
}
