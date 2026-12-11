// Per-session files in the state directory:
//
//   <id>.json                 state, written atomically (temp file + rename, 0600)
//   <id>.journal.jsonl        append-only outbox of generation 0: one record per
//   <id>.g<N>.journal.jsonl   line, exactly the bytes sent to `thread append`
//                             (generation N's outbox). A later line with the
//                             same sequence replaces an earlier one (tombstones).
//                             A line marked `fenced` is a record Delta refused
//                             without writing it; it stays, acknowledged or
//                             not, until it is recorded again (see `markFenced`).
//                             A line marked `partial` is a reply still
//                             streaming, superseded by its later records; it
//                             is sent without the mark.
//   <id>.lock                 the pi process that owns the session
//   <id>.rejected.jsonl       records Delta rejected, kept for debugging
//
// The journal is the source of truth for assigned sequence numbers: a record
// is appended to it before it is sent, and the next number is derived from
// both the state file and the journal on load, so a number is never handed
// out twice. Acknowledged records are compacted away at safe moments, after
// the state file (with `ackedThrough` and `nextSequence`) has been saved.
//
// Nothing is fsynced: a record is on disk as far as the operating system is
// concerned once its append returns, which survives pi crashing but not
// necessarily a power loss. Syncing every record would slow every pi event.

import {Buffer} from 'node:buffer';
import {execFile, execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import {descendants, processCommands, sleep} from './processes.ts';
import {type DeltaRecord, messageIdNumber} from './records.ts';

export interface ChildRecord {
  pid: number;
  kind: 'watch' | 'mount' | 'append';
  /**
   * The thread ID (watch, append) or worktree reference (mount) in its
   * arguments.
   */
  target: string;
}

/** What was delivered of a remote item: its length, and a hash of that text. */
export interface DeliveredMark {
  length: number;
  hash?: string;
}

export interface PersistedState {
  version: 1;
  sessionId: string;
  /** External-ID generation; see `externalIdFor`. */
  generation: number;
  threadId?: string;
  organizationId?: string;
  /** Last seen from `thread status`, for display. */
  url?: string;
  visibility?: string;
  /**
   * The audience the user chose with `/delta share` or `/delta unshare`.
   * Every thread this session creates, in every generation, uses it.
   */
  visibilityChoice?: 'private' | 'organization';
  /** Saved only once a mount with this reference has reported ready. */
  worktree?: {reference: string; attachedTo: string[]};
  /** The next sequence number to assign (also derived from the journal). */
  nextSequence: number;
  /**
   * The next message ID number (`pi-m<n>`). Never reset, not even by a new
   * generation, so a message ID is never used twice in a thread.
   */
  nextMessageId: number;
  /** Highest sequence acknowledged by Delta; all below are too. */
  ackedThrough: number;
  /** Highest sequence ever handed to `thread append` in this generation. */
  sentThrough: number;
  /** The open turn's `turnSequence`. */
  openTurn?: {sequence: number; superseded: boolean};
  /**
   * Turns someone else took over, most recent last (at most 20). Their late
   * records keep their turn and are fenced, never moved to a new turn.
   */
  supersededTurns?: number[];
  /**
   * Who may see the thread, as far as this extension knows: `private` when it
   * created the thread private and never shared it, or Delta confirmed it
   * private; `organization` when it was created or shared that way.
   * Undefined when unknown (adopted, or state from an older version).
   */
  audience?: 'private' | 'organization';
  /** The visibility this extension created the thread with, if it did. */
  createdVisibility?: 'private' | 'organization';
  /** A worktree this extension created but has not yet mounted. */
  worktreeCandidate?: string;
  /** Remote item ID -> what was delivered (a bare number in older files). */
  delivered: Record<string, DeliveredMark | number>;
  paused: boolean;
  /** The user shared the session (so sending is allowed in manual mode). */
  shared: boolean;
  /**
   * Records from this sequence on wait until nobody else is running a turn
   * in the thread: they start a turn that records again what Delta refused,
   * and starting a turn takes over whichever one is running.
   */
  guardFrom?: number;
  /** The last title recorded, if any. */
  titleSent?: string;
  /** The pi process that owns the children below. */
  owner?: {pid: number; children: ChildRecord[]};
  /** Children of earlier, dead owners, kept until each is verified gone. */
  orphans?: ChildRecord[];
  /**
   * Set when this session is a subagent's, recorded as a child thread by the
   * session that started it (`subagents.ts`): a session opened on its own
   * never syncs a state that has it.
   */
  child?: ChildThreadState;
}

/** What a subagent's state adds; `threadId` above holds its `reference`. */
export interface ChildThreadState {
  /** The session that started the subagent. */
  parentSessionId: string;
  /** The child thread's name, from the subagent's first prompt. */
  name: string;
  /** Created with `--shared-worktrees`: it works in the parent's checkout. */
  shared: boolean;
  /** The child thread's `thread_id`, for `thread show` and `thread tree`. */
  id?: string;
  /**
   * The parent's thread it was created under: it stays there when the
   * parent moves to a new thread.
   */
  parentThread?: string;
  /** The parent's worktree, once the child thread is known to have it. */
  worktree?: string;
}

export function emptyState(sessionId: string): PersistedState {
  return {
    version: 1,
    sessionId,
    generation: 0,
    nextSequence: 1,
    nextMessageId: 1,
    ackedThrough: 0,
    sentThrough: 0,
    delivered: {},
    paused: false,
    shared: false,
  };
}

/** File-name-safe form of a session ID. */
function safeId(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9._-]/g, '_');
}

export function writeFileAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, data, {mode: 0o600});
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, {force: true});
    throw err;
  }
}

export function ensureDir(dir: string): void {
  mkdirSync(dir, {recursive: true, mode: 0o700});
  try {
    chmodSync(dir, 0o700);
  } catch {
    // not ours to change
  }
}

function int(value: unknown): number | undefined {
  return Number.isInteger(value) ? Number(value) : undefined;
}

function parseState(raw: string, sessionId: string): PersistedState {
  const data = JSON.parse(raw) as Partial<PersistedState>;
  const base = emptyState(sessionId);
  const nextSequence = int(data.nextSequence) ?? 1;
  const ackedThrough = int(data.ackedThrough) ?? 0;
  return {
    ...base,
    ...data,
    version: 1,
    sessionId,
    generation: int(data.generation) ?? 0,
    nextSequence,
    nextMessageId: Math.max(1, int(data.nextMessageId) ?? 1),
    guardFrom: int(data.guardFrom),
    ackedThrough,
    // Files from before `sentThrough` existed: assume everything numbered
    // may have been sent, which is what the old check assumed.
    sentThrough: int(data.sentThrough) ?? Math.max(0, nextSequence - 1),
    delivered:
      data.delivered && typeof data.delivered === 'object'
        ? data.delivered
        : {},
    paused: data.paused === true,
    shared: data.shared === true,
    orphans: Array.isArray(data.orphans) ? data.orphans : [],
    child:
      data.child && typeof data.child.parentSessionId === 'string'
        ? {
            ...data.child,
            name: typeof data.child.name === 'string' ? data.child.name : '',
            shared: data.child.shared === true,
          }
        : undefined,
  };
}

function isIdleRecord(record: DeltaRecord): boolean {
  return (
    record.update.sessionUpdate === 'state_update' &&
    record.update.state === 'idle'
  );
}

function isRunning(record: DeltaRecord): boolean {
  return (
    record.update.sessionUpdate === 'state_update' &&
    record.update.state === 'running'
  );
}

// ---------------------------------------------------------------------------
// Locks
//
// Invariant: at most one live process holds a session's lock, and a dead
// holder never blocks a new one.
//
// The lock file holds `{pid, startTime, nonce}`. It is written complete under
// a unique name and hard-linked into place, so it never exists half-written
// and only one creator can succeed (`EEXIST` means it is held). Its holder is
// live when the PID is alive and, when both are known, started when the lock
// says. Start times come from one source for every process, this one
// included (`ps -o lstart=`, read once for this process), so a process that
// was exec'd some time after its fork is never mistaken for a reused PID.
//
// A lock whose holder is not live is taken over by replacing it atomically
// (`rename`) with this process's lock, only if the file still holds exactly
// the content judged stale, re-read immediately before the rename. Several
// processes can judge the same content stale and each replace it, so after
// a takeover the taker waits `TAKEOVER_SETTLE_MS`, far longer than the few
// synchronous file operations between another taker's re-read and its
// rename, then re-reads the lock: it holds the lock only if the file still
// names it, and otherwise starts again (and finds the winner live). A lock
// taken by `link` needs no wait: an existing lock file changes only by a
// takeover, and a takeover replaces only content whose holder is not live.
//
// Earlier versions guarded takeovers with a `<lock>.break` file. One left by
// a holder that is not live is removed at once; nothing here creates one.

export interface LockResult {
  ok: boolean;
  /** The live process that owns it, when not ok. */
  ownerPid?: number;
  /** Identifies this holder, for `releaseLockFile`. */
  token?: string;
}

export type IsAlive = (pid: number) => boolean;

/** What a lock needs to know about processes. */
export interface LockOps {
  isAlive(pid: number): boolean;
  /**
   * When the process started (ms since the epoch), or undefined when unknown.
   * Must come from the same source for every PID, this process's included.
   */
  startTime(pid: number): number | undefined;
}

/** `ps -o lstart=` has one-second resolution; allow for that. */
const START_TOLERANCE_MS = 2000;
/** How long a takeover waits before checking that it still holds the lock. */
const TAKEOVER_SETTLE_MS = 200;
/** How long `acquireLockFile` keeps trying before giving up. */
const ACQUIRE_BOUND_MS = 3000;

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const PS_ENV = {...process.env, LC_ALL: 'C'};

/** A process's start time from `ps`, or undefined (dead, or no `ps`). */
function psStartTime(pid: number): number | undefined {
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      timeout: 2000,
      env: PS_ENV,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const t = Date.parse(String(out).trim());
    return Number.isFinite(t) ? t : undefined;
  } catch {
    return undefined;
  }
}

/** This process's start time from `ps`, read once (null: not yet read). */
let selfStart: number | undefined | null = null;

/** Start times from `ps` for every PID; this process's is read once. */
export function processStartTime(pid: number): number | undefined {
  if (pid !== process.pid) return psStartTime(pid);
  if (selfStart === null) selfStart = psStartTime(pid);
  return selfStart;
}

interface LockInfo {
  pid: number;
  startTime?: number;
  nonce?: string;
}

function parseLock(raw: string | undefined): LockInfo | undefined {
  if (raw === undefined) return undefined;
  try {
    const data = JSON.parse(raw) as unknown;
    // The break guard of earlier versions held a bare PID.
    if (typeof data === 'number') return {pid: data};
    if (typeof data !== 'object' || data === null) return undefined;
    const d = data as Record<string, unknown>;
    if (typeof d.pid !== 'number') return undefined;
    return {
      pid: d.pid,
      startTime: typeof d.startTime === 'number' ? d.startTime : undefined,
      nonce: typeof d.nonce === 'string' ? d.nonce : undefined,
    };
  } catch {
    return undefined;
  }
}

function readRaw(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function readLockPid(file: string): number | undefined {
  return parseLock(readRaw(file))?.pid;
}

/**
 * Whether the recorded holder is still the process that took the lock: alive,
 * and (when both are known) started at the recorded time, so a reused PID
 * doesn't count. Without a start time, liveness is all there is.
 */
export function lockHolderLive(info: LockInfo, ops: LockOps): boolean {
  if (!ops.isAlive(info.pid)) return false;
  if (info.startTime === undefined) return true;
  const actual = ops.startTime(info.pid);
  if (actual === undefined) return true;
  return Math.abs(actual - info.startTime) <= START_TOLERANCE_MS;
}

function asLockOps(ops: LockOps | IsAlive): LockOps {
  return typeof ops === 'function'
    ? {isAlive: ops, startTime: () => undefined}
    : ops;
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Removes an earlier version's break guard if its holder is not live. */
function removeDeadGuard(file: string, ops: LockOps): void {
  const guard = `${file}.break`;
  const raw = readRaw(guard);
  if (raw === undefined) return;
  const info = parseLock(raw);
  if (info && lockHolderLive(info, ops)) return;
  try {
    if (readRaw(guard) === raw) rmSync(guard, {force: true});
  } catch {
    // gone already
  }
}

/**
 * Takes `file` for `pid`; see the invariant above. A lock held by `pid`
 * itself is taken over: it can only be left over from an earlier controller
 * in this process.
 */
export function acquireLockFile(
  file: string,
  pid: number,
  given: LockOps | IsAlive,
): LockResult {
  const ops = asLockOps(given);
  ensureDir(path.dirname(file));
  removeDeadGuard(file, ops);
  const nonce = randomUUID();
  const content = JSON.stringify({pid, startTime: ops.startTime(pid), nonce});
  const tmp = `${file}.${pid}.${nonce}.tmp`;
  const deadline = Date.now() + ACQUIRE_BOUND_MS;
  try {
    while (Date.now() < deadline) {
      writeFileSync(tmp, content, {mode: 0o600});
      try {
        linkSync(tmp, file);
        return {ok: true, token: nonce};
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      const raw = readRaw(file);
      if (raw === undefined) continue; // released meanwhile
      const info = parseLock(raw);
      if (info && info.pid !== pid && lockHolderLive(info, ops)) {
        return {ok: false, ownerPid: info.pid};
      }
      // Not live (or ours): take it over, if it is still what was judged.
      if (readRaw(file) !== raw) continue;
      renameSync(tmp, file);
      pause(TAKEOVER_SETTLE_MS);
      if (parseLock(readRaw(file))?.nonce === nonce) {
        return {ok: true, token: nonce};
      }
      // Another process took it over after us; look again.
    }
    return {ok: false};
  } finally {
    rmSync(tmp, {force: true});
  }
}

/** Removes `file` if it is still the lock identified by `token`. */
export function releaseLockFile(file: string, token: string | undefined): void {
  if (!token) return;
  try {
    if (parseLock(readRaw(file))?.nonce === token) rmSync(file);
  } catch {
    // already gone
  }
}

// ---------------------------------------------------------------------------

export interface LoadResult {
  problems: string[];
  /**
   * Records between the acknowledged mark and the newest number are missing,
   * so Delta can never accept the ones after them: the caller must start a
   * new generation.
   */
  lost: boolean;
}

export class SessionStore {
  readonly dir: string;
  readonly sessionId: string;
  readonly base: string;
  readonly stateFile: string;
  readonly lockFile: string;
  readonly rejectedFile: string;
  state: PersistedState;
  /** Unacknowledged records, by sequence: the exact line sent. */
  private readonly pending = new Map<number, string>();
  /** The pending records marked `held` (journalled while paused). */
  private readonly held = new Set<number>();
  /**
   * Records Delta refused as `fenced` without writing them, by sequence: the
   * line as sent, without its mark. Kept after they are acknowledged, until
   * `rewriteTail` records them again under new numbers.
   */
  private readonly fenced = new Map<number, string>();
  /** Pending records that are partials of a streaming reply. */
  private readonly partials = new Set<number>();
  /** Characters of partials acknowledged since the last compaction. */
  private partialCharsSinceCompact = 0;
  private nextSeq = 1;
  private ackedSinceCompact = 0;
  private lockToken: string | undefined;
  /** After shutdown nothing may write: another process may own the files. */
  private frozen = false;

  constructor(dir: string, sessionId: string) {
    this.dir = dir;
    this.sessionId = sessionId;
    this.base = safeId(sessionId);
    const base = path.join(dir, this.base);
    this.stateFile = `${base}.json`;
    this.lockFile = `${base}.lock`;
    this.rejectedFile = `${base}.rejected.jsonl`;
    this.state = emptyState(sessionId);
  }

  journalFileFor(generation: number): string {
    return path.join(
      this.dir,
      generation === 0
        ? `${this.base}.journal.jsonl`
        : `${this.base}.g${generation}.journal.jsonl`,
    );
  }

  /** The current generation's journal. */
  get journalFile(): string {
    return this.journalFileFor(this.state.generation);
  }

  acquireLock(pid: number, ops: LockOps | IsAlive = pidAlive): LockResult {
    const result = acquireLockFile(this.lockFile, pid, ops);
    if (result.ok) this.lockToken = result.token;
    return result;
  }

  releaseLock(): void {
    releaseLockFile(this.lockFile, this.lockToken);
    this.lockToken = undefined;
  }

  /** Stops every later write. */
  freeze(): void {
    this.frozen = true;
  }

  /** Loads state and journal. */
  load(): LoadResult {
    const problems: string[] = [];
    ensureDir(this.dir);
    try {
      this.state = parseState(
        readFileSync(this.stateFile, 'utf8'),
        this.sessionId,
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        problems.push(`Delta state for this session was unreadable: ${err}`);
        try {
          renameSync(this.stateFile, `${this.stateFile}.corrupt`);
        } catch {
          // ignore
        }
      }
      this.state = emptyState(this.sessionId);
    }
    this.removeOtherGenerations();

    let raw = '';
    try {
      raw = readFileSync(this.journalFile, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        problems.push(`Delta journal was unreadable: ${err}`);
      }
    }
    const lines = raw.split('\n').filter((l) => l !== '');
    let maxSeq = 0;
    let needsRewrite = raw !== '' && !raw.endsWith('\n');
    let maxMessageId = 0;
    lines.forEach((raw, i) => {
      let line = raw;
      let seq: unknown;
      let parsed: DeltaRecord;
      try {
        parsed = JSON.parse(raw) as DeltaRecord;
        seq = parsed.sequence;
      } catch {
        // A torn last line is an append that never finished: its number was
        // never sent. Anywhere else the line is damage; the hole check below
        // decides whether a record was lost with it.
        if (i !== lines.length - 1) {
          problems.push('Delta journal had a damaged line');
        }
        needsRewrite = true;
        return;
      }
      if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) {
        needsRewrite = true;
        return;
      }
      maxSeq = Math.max(maxSeq, seq);
      maxMessageId = Math.max(maxMessageId, messageIdNumber(parsed) ?? 0);
      // The marks are journal-only: what is sent is the line without them.
      const partial = parsed.partial === true;
      if (partial) {
        delete parsed.partial;
        line = JSON.stringify(parsed);
      }
      const marked = parsed.fenced === true;
      if (marked) {
        delete parsed.fenced;
        line = JSON.stringify(parsed);
        this.fenced.set(seq, line);
      } else this.fenced.delete(seq);
      if (seq <= this.state.ackedThrough) {
        if (!marked) needsRewrite = true;
        return;
      }
      if (this.pending.has(seq)) needsRewrite = true;
      this.pending.set(seq, line);
      if (partial) this.partials.add(seq);
      else this.partials.delete(seq);
      if (parsed.held === true) this.held.add(seq);
      else this.held.delete(seq);
    });
    // A counter lost with the state file must not reuse a carried ID.
    this.state.nextMessageId = Math.max(
      this.state.nextMessageId,
      maxMessageId + 1,
    );

    // Every number below `nextSequence` was handed out, and every one above
    // the acknowledged mark must still be in the journal.
    const newest = Math.max(maxSeq, this.state.nextSequence - 1);
    let lost = false;
    for (let s = this.state.ackedThrough + 1; s <= newest; s++) {
      if (!this.pending.has(s)) {
        lost = true;
        break;
      }
    }

    this.nextSeq = Math.max(
      this.state.nextSequence,
      this.state.ackedThrough + 1,
      maxSeq + 1,
    );
    this.state.nextSequence = this.nextSeq;
    this.deriveOpenTurn();
    if (needsRewrite) this.compact();
    else this.saveState();
    return {problems, lost};
  }

  /**
   * The journal is written before the state file, so after a crash between
   * the two it knows better: a `running` record with no later `idle` in the
   * unacknowledged tail is the open turn, and an `idle` there for the saved
   * open turn closed it.
   */
  private deriveOpenTurn(): void {
    let tailOpen: number | undefined;
    const closed = new Set<number>();
    for (const record of this.unacked()) {
      if (isRunning(record)) tailOpen = record.sequence;
      else if (isIdleRecord(record) && record.turnSequence !== undefined) {
        closed.add(record.turnSequence);
        if (record.turnSequence === tailOpen) tailOpen = undefined;
      }
    }
    const saved = this.state.openTurn;
    if (tailOpen !== undefined) {
      if (saved?.sequence !== tailOpen) {
        this.state.openTurn = {sequence: tailOpen, superseded: false};
      }
    } else if (saved && closed.has(saved.sequence)) {
      this.state.openTurn = undefined;
    }
  }

  /** Journals of this session's other generations: interrupted switches. */
  private removeOtherGenerations(): void {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return;
    }
    const current = path.basename(this.journalFile);
    for (const name of names) {
      if (name === current) continue;
      if (journalBase(name) === this.base) {
        rmSync(path.join(this.dir, name), {force: true});
      }
    }
  }

  saveState(): void {
    if (this.frozen) return;
    this.state.nextSequence = this.nextSeq;
    ensureDir(this.dir);
    writeFileAtomic(this.stateFile, `${JSON.stringify(this.state)}\n`);
  }

  /** Assigns the next sequence number. The caller must `append` it at once. */
  takeSequence(): number {
    return this.nextSeq++;
  }

  /** Assigns the next message ID number; saved with the state. */
  takeMessageId(): number {
    return this.state.nextMessageId++;
  }

  peekSequence(): number {
    return this.nextSeq;
  }

  /**
   * Appends a record line to the journal, then to the pending set. Throws
   * when the write fails; the record is then not pending and must not be
   * sent. A line left without its newline by an earlier failure gets one
   * first, so this record starts on a line of its own.
   */
  append(record: DeltaRecord): string {
    const {partial, ...sent} = record;
    const line = JSON.stringify(sent);
    if (this.frozen) return line;
    const fd = openSync(this.journalFile, 'a+', 0o600);
    try {
      const size = fstatSync(fd).size;
      let prefix = '';
      if (size > 0) {
        const last = Buffer.alloc(1);
        readSync(fd, last, 0, 1, size - 1);
        if (last[0] !== 0x0a) prefix = '\n';
      }
      writeSync(fd, `${prefix}${partial ? JSON.stringify(record) : line}\n`);
    } finally {
      closeSync(fd);
    }
    this.pending.set(record.sequence, line);
    if (partial) this.partials.add(record.sequence);
    else this.partials.delete(record.sequence);
    if (record.held === true) this.held.add(record.sequence);
    else this.held.delete(record.sequence);
    return line;
  }

  /** Replaces a record that Delta rejected (it never consumed its number). */
  replace(record: DeltaRecord): string {
    return this.append(record);
  }

  get(sequence: number): string | undefined {
    return this.pending.get(sequence);
  }

  getRecord(sequence: number): DeltaRecord | undefined {
    const line = this.pending.get(sequence);
    return line === undefined ? undefined : (JSON.parse(line) as DeltaRecord);
  }

  /** Unacknowledged records in order. */
  unacked(): DeltaRecord[] {
    return [...this.pending.keys()]
      .sort((a, b) => a - b)
      .map((seq) => JSON.parse(this.pending.get(seq) as string) as DeltaRecord);
  }

  /**
   * Records not yet in the thread: unacknowledged, or fenced and kept. Not
   * partials of a streaming reply: what they carry, its final record does.
   */
  get queued(): number {
    return this.pending.size - this.partials.size + this.fencedOnly().length;
  }

  /** Nothing is unacknowledged or waiting to be recorded again, partials included. */
  get drained(): boolean {
    return this.pending.size === 0 && this.fenced.size === 0;
  }

  isPartial(sequence: number): boolean {
    return this.partials.has(sequence);
  }

  /** Whether a pending record is held back until resume. */
  isHeld(sequence: number): boolean {
    return this.held.has(sequence);
  }

  /**
   * Records still to be sent that are not held: unacknowledged ones (below
   * `before`, when given) and fenced ones waiting to be recorded again.
   */
  sendableBelow(before = Number.POSITIVE_INFINITY): number {
    let n = this.fencedOnly().length;
    for (const seq of this.pending.keys()) {
      if (seq < before && !this.held.has(seq) && !this.partials.has(seq)) n++;
    }
    return n;
  }

  get sendable(): number {
    return this.sendableBelow();
  }

  /**
   * Marks a record Delta refused as `fenced` (or certainly will: its turn has
   * ended), so that it is recorded again: a copy of its line with the mark is
   * appended to the journal, and it stays there after it is acknowledged,
   * until `rewriteTail` gives it a new number. What is sent for it meanwhile
   * is still the unmarked line, unchanged. Throws when the write fails.
   */
  markFenced(sequence: number): void {
    const line = this.pending.get(sequence) ?? this.fenced.get(sequence);
    if (line === undefined || this.fenced.has(sequence)) return;
    const record = JSON.parse(line) as DeltaRecord;
    if (!this.frozen) {
      writeFileSync(
        this.journalFile,
        `${this.lineBreakNeeded() ? '\n' : ''}${JSON.stringify({...record, fenced: true})}\n`,
        {mode: 0o600, flag: 'a'},
      );
    }
    this.fenced.set(sequence, line);
  }

  isFenced(sequence: number): boolean {
    return this.fenced.has(sequence);
  }

  /** Fenced records already acknowledged: waiting to be recorded again, in order. */
  fencedRecords(): DeltaRecord[] {
    return this.fencedOnly().map(
      (seq) => JSON.parse(this.fenced.get(seq) as string) as DeltaRecord,
    );
  }

  private fencedOnly(): number[] {
    return [...this.fenced.keys()]
      .filter((seq) => !this.pending.has(seq))
      .sort((a, b) => a - b);
  }

  /** Whether the journal's last byte is not a newline (a torn append). */
  private lineBreakNeeded(): boolean {
    let fd: number;
    try {
      fd = openSync(this.journalFile, 'r');
    } catch {
      return false;
    }
    try {
      const size = fstatSync(fd).size;
      if (size === 0) return false;
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, size - 1);
      return last[0] !== 0x0a;
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Removes the `held` mark from every record (resume), in one atomic
   * rewrite of the journal. Their lines become the bytes that are sent.
   */
  releaseHeld(): void {
    if (this.held.size === 0) return;
    const lines = new Map(this.pending);
    for (const seq of this.held) {
      const record = JSON.parse(lines.get(seq) as string) as DeltaRecord;
      delete record.held;
      lines.set(seq, JSON.stringify(record));
    }
    if (!this.frozen) {
      writeFileAtomic(
        this.journalFile,
        journalText(lines, this.fenced, this.partials),
      );
    }
    for (const [seq, line] of lines) this.pending.set(seq, line);
    this.held.clear();
  }

  /**
   * Replaces every pending record from `from` on with `records` (numbered
   * from `from`, contiguous), in one atomic rewrite of the journal, and
   * continues numbering after them. For records never handed to Delta. The
   * acknowledged fenced records in `recorded` are dropped in the same
   * rewrite: `records` holds them again. `records` holds no partials.
   *
   * The journal and the state file can't be replaced together, so a crash
   * between the two must leave a pair that loads without a hole: the state
   * is saved first with the lower of the old and new next numbers, which
   * matches either journal (`load` takes the journal's highest number into
   * account), and again with the new one once the journal is replaced.
   */
  rewriteTail(
    from: number,
    records: readonly DeltaRecord[],
    recorded: readonly number[] = [],
  ): void {
    const lines = new Map([...this.pending].filter(([seq]) => seq < from));
    records.forEach((record, i) => {
      if (record.sequence !== from + i) {
        throw new Error('rewriteTail: records are not contiguous');
      }
      lines.set(record.sequence, JSON.stringify(record));
    });
    const fenced = new Map(this.fenced);
    for (const seq of fenced.keys()) {
      if (seq >= from) fenced.delete(seq);
    }
    for (const seq of recorded) {
      if (!this.pending.has(seq)) fenced.delete(seq);
    }
    const partials = new Set([...this.partials].filter((seq) => seq < from));
    const next = from + records.length;
    const before = this.nextSeq;
    this.nextSeq = Math.min(before, next);
    try {
      this.saveState();
      this.replaceJournal(journalText(lines, fenced, partials));
    } catch (err) {
      this.nextSeq = before;
      throw err;
    }
    this.fenced.clear();
    for (const [seq, line] of fenced) this.fenced.set(seq, line);
    this.partials.clear();
    for (const seq of partials) this.partials.add(seq);
    this.pending.clear();
    this.held.clear();
    for (const [seq, line] of lines) {
      this.pending.set(seq, line);
      if ((JSON.parse(line) as DeltaRecord).held === true) this.held.add(seq);
    }
    this.nextSeq = next;
    this.saveState();
  }

  /**
   * Takes the `fenced` mark off records that turned out not to need
   * recording again (Delta already had them), in one atomic rewrite of the
   * journal. Throws when the write fails; the marks then stay.
   */
  unmarkFenced(sequences: readonly number[]): void {
    const drop = sequences.filter((seq) => this.fenced.has(seq));
    if (drop.length === 0) return;
    const fenced = new Map(this.fenced);
    for (const seq of drop) fenced.delete(seq);
    this.replaceJournal(journalText(this.pending, fenced, this.partials));
    for (const seq of drop) this.fenced.delete(seq);
  }

  /** Replaces the journal file atomically; nothing once frozen. */
  replaceJournal(text: string): void {
    if (!this.frozen) writeFileAtomic(this.journalFile, text);
  }

  get ackedThrough(): number {
    return this.state.ackedThrough;
  }

  /**
   * Records that every record through `sequence` may now reach Delta. Saved
   * before the records are written, so after a crash `thread status` can
   * tell records this state sent from records it never knew about.
   */
  markSent(sequence: number): void {
    if (sequence <= this.state.sentThrough) return;
    this.state.sentThrough = sequence;
    this.saveState();
  }

  /** Marks everything up to `sequence` acknowledged. */
  ack(sequence: number): void {
    if (sequence <= this.state.ackedThrough) return;
    for (let s = this.state.ackedThrough + 1; s <= sequence; s++) {
      this.held.delete(s);
      if (this.partials.delete(s)) {
        this.partialCharsSinceCompact += this.pending.get(s)?.length ?? 0;
      }
      if (this.pending.delete(s)) this.ackedSinceCompact++;
    }
    this.state.ackedThrough = sequence;
    if (sequence > this.state.sentThrough) this.state.sentThrough = sequence;
  }

  /**
   * After 256 acknowledged records, or a megabyte of acknowledged partials
   * (each carries its whole reply so far, so a long one adds up quickly).
   */
  shouldCompact(): boolean {
    return (
      this.ackedSinceCompact >= 256 || this.partialCharsSinceCompact >= 1 << 20
    );
  }

  /** Saves state, then rewrites the journal with only unacknowledged records. */
  compact(): void {
    if (this.frozen) return;
    this.saveState();
    writeFileAtomic(this.journalFile, this.journalText());
    this.ackedSinceCompact = 0;
    this.partialCharsSinceCompact = 0;
  }

  private journalText(): string {
    return journalText(this.pending, this.fenced, this.partials);
  }

  writeRejected(line: string, error: unknown): void {
    if (this.frozen) return;
    try {
      writeFileSync(
        this.rejectedFile,
        `${JSON.stringify({at: new Date().toISOString(), error, record: line})}\n`,
        {mode: 0o600, flag: 'a'},
      );
    } catch {
      // debugging aid only
    }
  }

  /**
   * Starts a new generation: a new producer and thread. The given records
   * (already renumbered from 1) form its journal. The new journal is written
   * completely before the state that points to it, and the old one is
   * deleted last, so a crash anywhere leaves a matching pair.
   */
  startGeneration(
    generation: number,
    records: readonly DeltaRecord[],
    openTurn: number | undefined,
  ): void {
    const oldJournal = this.journalFile;
    const superseded = this.state.openTurn?.superseded ?? false;
    this.pending.clear();
    this.held.clear();
    this.fenced.clear();
    this.partials.clear();
    for (const record of records) {
      this.pending.set(record.sequence, JSON.stringify(record));
      if (record.held === true) this.held.add(record.sequence);
    }
    if (!this.frozen) {
      writeFileAtomic(this.journalFileFor(generation), this.journalText());
    }
    this.state = {
      ...this.state,
      generation,
      threadId: undefined,
      url: undefined,
      visibility: undefined,
      ackedThrough: 0,
      sentThrough: 0,
      delivered: {},
      supersededTurns: [],
      audience: undefined,
      createdVisibility: undefined,
      guardFrom: undefined,
      openTurn:
        openTurn === undefined ? undefined : {sequence: openTurn, superseded},
      worktree: this.state.worktree
        ? {reference: this.state.worktree.reference, attachedTo: []}
        : undefined,
    };
    this.nextSeq = records.length + 1;
    this.ackedSinceCompact = 0;
    this.saveState();
    if (!this.frozen && oldJournal !== this.journalFile) {
      rmSync(oldJournal, {force: true});
    }
  }
}

/**
 * Journal file text: one line per record, in sequence order, with the
 * `fenced` mark on the records in `fenced` (which may be acknowledged, and
 * so missing from `lines`) and the `partial` mark on those in `partials`.
 */
function journalText(
  lines: ReadonlyMap<number, string>,
  fenced: ReadonlyMap<number, string> = new Map(),
  partials: ReadonlySet<number> = new Set(),
): string {
  const all = new Map(lines);
  for (const seq of partials) {
    const line = all.get(seq);
    if (line === undefined) continue;
    all.set(seq, JSON.stringify({...JSON.parse(line), partial: true}));
  }
  for (const [seq, line] of fenced) {
    const record = JSON.parse(all.get(seq) ?? line) as DeltaRecord;
    all.set(seq, JSON.stringify({...record, fenced: true}));
  }
  return [...all.keys()]
    .sort((a, b) => a - b)
    .map((seq) => `${all.get(seq)}\n`)
    .join('');
}

/** The session base of a journal file name, or undefined. */
function journalBase(name: string): string | undefined {
  return /^(.+?)(?:\.g\d+)?\.journal\.jsonl$/.exec(name)?.[1];
}

// ---------------------------------------------------------------------------
// Housekeeping across sessions

export interface ProcessOps extends LockOps {
  /**
   * The process's command line, or undefined when it can't be read (`ps`
   * missing or denied): then nothing can be verified, so nothing is killed.
   */
  commandLine(pid: number): Promise<string | undefined>;
  /**
   * What the process started, directly or not, with each one's command
   * line; undefined when that can't be read.
   */
  descendants?(
    pid: number,
  ): Promise<{pid: number; command: string}[] | undefined>;
  kill(pid: number, signal: NodeJS.Signals): void;
}

/** Process operations on the real system. */
export const realProcessOps: ProcessOps = {
  isAlive: pidAlive,
  startTime: processStartTime,
  commandLine: (pid) =>
    new Promise((resolve) => {
      try {
        execFile(
          'ps',
          ['-o', 'command=', '-p', String(pid)],
          {timeout: 5000, env: PS_ENV},
          (err, stdout) =>
            resolve(err ? undefined : String(stdout).trim() || undefined),
        );
      } catch {
        resolve(undefined);
      }
    }),
  descendants: (pid) =>
    new Promise((resolve) => {
      try {
        execFile(
          'ps',
          ['-A', '-o', 'pid=,ppid=,command='],
          {timeout: 5000, env: PS_ENV, maxBuffer: 16 * 1024 * 1024},
          (err, stdout) => {
            if (err) {
              resolve(undefined);
              return;
            }
            const table = String(stdout);
            const lines = processCommands(table);
            resolve(
              descendants(pid, table).map((p) => ({
                pid: p,
                command: lines.get(p) ?? '',
              })),
            );
          },
        );
      } catch {
        resolve(undefined);
      }
    }),
  kill: (pid, signal) => {
    try {
      process.kill(pid, signal);
    } catch {
      // gone
    }
  },
};

/** Shells that run a `#!` script given as `<shell> [-flags] <script>`. */
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'mksh']);

/** The arguments after `binary` when `text` runs it directly, or undefined. */
function runsBinary(text: string, binary: string): string | undefined {
  if (path.isAbsolute(binary) && text.startsWith(`${binary} `)) {
    return text.slice(binary.length);
  }
  const space = text.search(/\s/);
  const exe = space < 0 ? text : text.slice(0, space);
  if (path.basename(exe) !== path.basename(binary)) return undefined;
  return space < 0 ? '' : text.slice(space);
}

/**
 * The arguments after `binary` when `text` is a shell running it as a
 * script, as the system starts a `deltaBinary` that is a `#!/bin/sh`
 * wrapper: `<shell> [-flags] <binary> <args>`. Not with `-c` or `-s`, where
 * what follows isn't a script. A `binary` given as an absolute path must
 * be the script's path exactly, since the system passes it on as given.
 */
function runsScript(text: string, binary: string): string | undefined {
  const space = text.search(/\s/);
  if (space < 0) return undefined;
  const shell = text.slice(0, space);
  if (!SHELLS.has(path.basename(shell))) return undefined;
  let rest = text.slice(space).trimStart();
  for (;;) {
    const flag = /^(-[A-Za-z]+|--)(\s+|$)/.exec(rest);
    if (!flag) break;
    if (flag[1] !== '--' && /[cs]/.test(flag[1] as string)) return undefined;
    rest = rest.slice(flag[0].length);
    if (flag[1] === '--') break;
  }
  if (path.isAbsolute(binary)) {
    return rest.startsWith(`${binary} `)
      ? rest.slice(binary.length)
      : undefined;
  }
  return runsBinary(rest, binary);
}

/**
 * Whether `command` (a `ps` command line) is the `delta` child recorded in
 * `child`. PIDs are reused, so only an exact match may be stopped: the
 * executable is the configured binary, or a shell running it as a script
 * (`runsScript`); the arguments hold `thread watch` (or `thread append`, or
 * `worktree mount`) as adjacent words, and they hold the thread ID (or
 * worktree reference) the child was started with.
 */
export function isDeltaChild(
  command: string,
  binary: string,
  child: ChildRecord,
): boolean {
  const text = command.trim();
  const rest = runsBinary(text, binary) ?? runsScript(text, binary);
  if (rest === undefined) return false;
  const args = rest.trim().split(/\s+/);
  const [first, second] =
    child.kind === 'watch'
      ? ['thread', 'watch']
      : child.kind === 'append'
        ? ['thread', 'append']
        : ['worktree', 'mount'];
  const adjacent = args.some((a, i) => a === first && args[i + 1] === second);
  return adjacent && args.includes(child.target);
}

async function waitGone(
  pid: number,
  ops: ProcessOps,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const until = Date.now() + ms;
  while (ops.isAlive(pid)) {
    if (Date.now() >= until || signal?.aborted) return false;
    // Awaited, and ended early by `signal` at shutdown.
    await sleep(25, signal);
  }
  return true;
}

/**
 * Stops recorded children of dead owners. Returns the PIDs signalled and the
 * PIDs verified gone: exited, stopped here, or reused by another program.
 * A child whose command line can't be read is neither killed nor gone.
 */
export async function stopOrphans(
  children: readonly ChildRecord[],
  selfPid: number,
  binary: string,
  ops: ProcessOps,
  signal?: AbortSignal,
): Promise<{killed: number[]; gone: Set<number>}> {
  const killed: number[] = [];
  const gone = new Set<number>();
  for (const child of children) {
    if (signal?.aborted) break;
    if (child.pid === selfPid || !ops.isAlive(child.pid)) {
      gone.add(child.pid);
      continue;
    }
    const command = await ops.commandLine(child.pid);
    if (command === undefined) continue; // can't verify
    if (!isDeltaChild(command, binary, child)) {
      gone.add(child.pid);
      continue;
    }
    // What it started (a wrapper script's `delta`), listed before it is
    // stopped: once it has exited they are no longer found under it.
    const started = (await ops.descendants?.(child.pid)) ?? [];
    ops.kill(child.pid, 'SIGTERM');
    for (const s of started) ops.kill(s.pid, 'SIGTERM');
    killed.push(child.pid);
    const deadline = Date.now() + 1000;
    let stopped = await waitGone(child.pid, ops, 1000, signal);
    if (!stopped) {
      if (signal?.aborted) break;
      ops.kill(child.pid, 'SIGKILL');
      stopped = await waitGone(child.pid, ops, 500, signal);
    }
    for (const s of started) {
      if (signal?.aborted) break;
      const left = Math.max(0, deadline - Date.now());
      if (await waitGone(s.pid, ops, left, signal)) continue;
      // Killed only while it is still the process that was found.
      if ((await ops.commandLine(s.pid)) === s.command) {
        ops.kill(s.pid, 'SIGKILL');
      }
    }
    if (stopped) gone.add(child.pid);
  }
  return {killed, gone};
}

function readState(file: string): PersistedState | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as PersistedState;
  } catch {
    return undefined;
  }
}

/** A state's children that belong to nobody alive. */
function orphanCandidates(
  state: PersistedState,
  selfPid: number,
  ops: ProcessOps,
): ChildRecord[] {
  const owned =
    state.owner && state.owner.pid !== selfPid && !ops.isAlive(state.owner.pid)
      ? (state.owner.children ?? [])
      : [];
  return [...(state.orphans ?? []), ...owned].filter(
    (c) => typeof c?.pid === 'number' && typeof c.target === 'string',
  );
}

/**
 * Scans the state directory for other sessions whose owning pi process is
 * dead and stops their leftover children. The processes are stopped without
 * the session's lock (each is verified first); the session's file is only
 * rewritten while holding its lock, and is left alone when the lock can't
 * be taken.
 */
export async function cleanupOrphans(
  dir: string,
  skipSessionId: string,
  selfPid: number,
  binary: string,
  ops: ProcessOps,
  signal?: AbortSignal,
): Promise<number[]> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const skip = `${safeId(skipSessionId)}.json`;
  const killed: number[] = [];
  for (const name of names) {
    if (signal?.aborted) break;
    if (!name.endsWith('.json') || name === skip) continue;
    const file = path.join(dir, name);
    // A session this process holds (a subagent's) stops its own leftovers.
    if (readLockPid(file.replace(/\.json$/, '.lock')) === selfPid) continue;
    const state = readState(file);
    if (!state) continue;
    const candidates = orphanCandidates(state, selfPid, ops);
    if (candidates.length === 0) continue;
    const result = await stopOrphans(candidates, selfPid, binary, ops, signal);
    if (signal?.aborted) break;
    killed.push(...result.killed);
    if (result.gone.size === 0) continue;

    const lockFile = file.replace(/\.json$/, '.lock');
    // Taken meanwhile by this process: taking it again would take it over.
    if (readLockPid(lockFile) === selfPid) continue;
    let lock: LockResult;
    try {
      lock = acquireLockFile(lockFile, selfPid, ops);
    } catch {
      continue;
    }
    if (!lock.ok) continue;
    try {
      const fresh = readState(file);
      if (!fresh) continue;
      const keep = (c: ChildRecord) => !result.gone.has(c.pid);
      if (fresh.owner && !ops.isAlive(fresh.owner.pid)) {
        fresh.owner = {
          pid: fresh.owner.pid,
          children: (fresh.owner.children ?? []).filter(keep),
        };
      }
      fresh.orphans = (fresh.orphans ?? []).filter(keep);
      writeFileAtomic(file, `${JSON.stringify(fresh)}\n`);
    } catch {
      // best effort
    } finally {
      releaseLockFile(lockFile, lock.token);
    }
  }
  return killed;
}

/** A subagent's saved state, if `sessionId` has one in `dir`. */
export function savedChildState(
  dir: string,
  sessionId: string,
): ChildThreadState | undefined {
  const state = readState(path.join(dir, `${safeId(sessionId)}.json`));
  return typeof state?.child?.parentSessionId === 'string'
    ? state.child
    : undefined;
}

/**
 * Subagents of `parentSessionId` (see `ChildThreadState`) whose journal still
 * holds records, and whose lock no live process other than `selfPid` holds:
 * their session IDs.
 */
export function subagentLeftovers(
  dir: string,
  parentSessionId: string,
  selfPid: number,
  isAlive: IsAlive = pidAlive,
): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const withRecords = new Set<string>();
  for (const name of names) {
    const base = journalBase(name);
    if (!base) continue;
    try {
      if (statSync(path.join(dir, name)).size > 0) withRecords.add(base);
    } catch {
      // gone
    }
  }
  const found: string[] = [];
  for (const base of withRecords) {
    const state = readState(path.join(dir, `${base}.json`));
    if (state?.child?.parentSessionId !== parentSessionId) continue;
    if (typeof state.sessionId !== 'string') continue;
    const holder = readLockPid(path.join(dir, `${base}.lock`));
    if (holder !== undefined && holder !== selfPid && isAlive(holder)) continue;
    found.push(state.sessionId);
  }
  return found;
}

/** Whether any journal among `files` holds a record. */
function hasRecords(dir: string, files: string[]): boolean {
  return files.some((f) => {
    if (!journalBase(path.relative(dir, f))) return false;
    try {
      return statSync(f).size > 0;
    } catch {
      return false;
    }
  });
}

/**
 * Deletes the files of sessions untouched for `maxAgeMs` that never
 * connected to a thread, except a recorded subagent's whose journal still
 * holds records and whose parent session's state is still there. Returns
 * the session file bases removed.
 */
export function removeStaleJournals(
  dir: string,
  skipSessionId: string,
  now: number,
  maxAgeMs: number,
  isAlive: IsAlive = pidAlive,
): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  const files = new Map<string, string[]>();
  for (const name of names) {
    const base =
      journalBase(name) ??
      /^(.+)\.(json|lock|rejected\.jsonl)$/.exec(name)?.[1];
    if (!base) continue;
    files.set(base, [...(files.get(base) ?? []), path.join(dir, name)]);
  }
  files.delete(safeId(skipSessionId));
  for (const [base, list] of files) {
    let newest = 0;
    for (const f of list) {
      try {
        newest = Math.max(newest, statSync(f).mtimeMs);
      } catch {
        // missing
      }
    }
    if (now - newest < maxAgeMs) continue;
    const lockPid = readLockPid(path.join(dir, `${base}.lock`));
    if (lockPid !== undefined && isAlive(lockPid)) continue;
    const state = readState(path.join(dir, `${base}.json`));
    if (state?.threadId) continue;
    // A recorded subagent's records go out when its parent session is next
    // opened (`subagentLeftovers`), with or without a thread yet. Once the
    // parent's own state is gone there is no thread for them to go under.
    if (
      state?.child &&
      hasRecords(dir, list) &&
      existsSync(path.join(dir, `${safeId(state.child.parentSessionId)}.json`))
    )
      continue;
    for (const f of list) rmSync(f, {force: true});
    removed.push(base);
  }
  return removed;
}
