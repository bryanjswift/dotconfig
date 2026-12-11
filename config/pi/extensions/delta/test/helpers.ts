// Test helpers: a fake `delta` in a temp directory, a recording Host, and a
// session factory with short timings.

import {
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
   * leaves the fake running (live report, S13.3). The fake's PIDs in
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
