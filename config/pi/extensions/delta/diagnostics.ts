// The diagnostic log (SPEC.md S12.5-S12.7, S13.6, S13.7): what the extension
// did and when, kept on this computer so that a problem seen in real use can
// be looked into afterwards. Each session has one file in the state
// directory, `<id>.diagnostics.jsonl`, one JSON object (an entry) per line;
// at `PART_BYTES` it becomes `<id>.diagnostics.1.jsonl`, replacing the one
// before. Housekeeping deletes both with the session's other files.
//
// An entry never holds anything said in the session, nor the text of an
// error, which can quote it: only IDs, numbers, the names of `delta`
// commands and codes, each code or ID passing `safe` or written as `other`.
// Entries are made only by the methods here, never from a string a caller
// put together.
//
// Noting an entry only queues it. The queue is written to the file, and each
// entry given to pi's event bus on `CHANNEL`, from a `setImmediate`, so that
// neither a slow disk nor a slow subscriber is waited for inside a pi event;
// what is queued when the process exits is written then. A failure to write
// stops the writing for this process and is shown by `/delta status`;
// nothing of it reaches the session.
//
// A recorded subagent's controller writes to its parent's log, its entries
// marked with its session ID. The file is closed once every controller using
// it has shut down.
//
// The controller notes its state through `state`, whenever its footer is
// redrawn; an entry is written only when what the footer and `/delta status`
// show, or the controller's own connection state, has changed. Every `delta`
// command and long-lived process is noted by the wrapper `wrapCli` puts
// around the controller's `DeltaCli`.

import {Buffer} from 'node:buffer';
import {appendFileSync, renameSync, statSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import type {CliResult, DeltaCli} from './cli.ts';
import type {DeltaConfig, ModeResolution, RepoSettings} from './config.ts';
import {toDeltaError} from './delta-output.ts';
import {ensureDir} from './files.ts';
import type {CheckoutInfo} from './git.ts';
import type {MountState} from './mount.ts';
import type {ChildExit, LineChild, LineHandlers} from './processes.ts';
import {parseReceipt} from './sender.ts';
import type {ConnectionState, StatusError} from './session.ts';
import {type SessionStore, safeId} from './store.ts';

/** The event bus channel the entries are given to. */
export const CHANNEL = 'delta:diagnostics';

/** The size at which a log file is put aside and a new one begun. */
export const PART_BYTES = 1024 * 1024;

/** Entries queued at most between two writes; more are counted as dropped. */
const MAX_QUEUED = 1000;

/** Where entries go besides the file: pi's `pi.events`. */
export interface EventSink {
  emit(channel: string, data: unknown): void;
}

/** One diagnostic log entry, as written and as given to the event bus. */
export type Entry = Record<string, string | number | boolean | object>;

/**
 * A code or ID as written: one word of letters, digits and `_.:-`, or
 * `other`. Anything with a space can't pass, so no sentence does.
 */
export function safe(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return typeof value === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)
    ? value
    : 'other';
}

/** The fields of a `state` entry that come from the controller itself. */
export interface StateView {
  /** The connection as the footer and `/delta status` show it. */
  shown: ConnectionState;
  /** The controller's own connection state. */
  conn: ConnectionState;
  /** A pause asked for during a run, to take effect when it ends. */
  pausing: boolean;
  files: MountState;
  error: StatusError | undefined;
}

/** What `/delta status` says about the log. */
export type LogStatus =
  | {state: 'off'}
  | {state: 'on'; file: string}
  | {state: 'failed'; file: string; code: string};

const here = path.dirname(fileURLToPath(import.meta.url));

/** The first stack frame in this folder, as `file.ts:line`. */
function place(err: unknown): string | undefined {
  const stack = err instanceof Error ? err.stack : undefined;
  for (const line of stack?.split('\n').slice(1) ?? []) {
    const match = /\(?(?:file:\/\/)?([^()\s]+):(\d+):\d+\)?$/.exec(line);
    if (!match?.[1]) continue;
    let file = match[1];
    try {
      file = decodeURIComponent(file);
    } catch {
      // as it is
    }
    if (path.dirname(file) === here && !file.endsWith('diagnostics.ts')) {
      return `${path.basename(file)}:${match[2]}`;
    }
  }
  return undefined;
}

/** An entry without the fields left undefined. */
function compact(fields: Record<string, unknown>): Entry {
  const out: Entry = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    if (typeof v === 'number' && !Number.isFinite(v)) continue;
    out[k] = v as Entry[string];
  }
  return out;
}

/** A session's log file, shared by its controller and its subagents'. */
class LogFile {
  readonly file: string;
  private readonly previous: string;
  private readonly partBytes: number;
  private readonly events: EventSink | undefined;
  /** The fields of the log's own entries (`log`). */
  private readonly base: Entry;
  private queued: Entry[] = [];
  private dropped = 0;
  private n = 0;
  private size: number | undefined;
  /** Why the file can't be written, once it couldn't. */
  failed: string | undefined;
  private emitting = true;
  private immediate: ReturnType<typeof setImmediate> | undefined;
  private users = 0;
  private closed = false;
  private readonly onExit = () => this.flush();

  constructor(options: {
    file: string;
    events: EventSink | undefined;
    partBytes: number;
    base: Entry;
  }) {
    this.file = options.file;
    this.previous = options.file.replace(/\.jsonl$/, '.1.jsonl');
    this.events = options.events;
    this.partBytes = options.partBytes;
    this.base = options.base;
  }

  /** A controller begins to use it. */
  open(): boolean {
    if (this.closed) return false;
    if (this.users++ === 0) process.on('exit', this.onExit);
    return true;
  }

  /** A controller is done with it; the last one closes it. */
  close(): void {
    this.flush();
    if (--this.users > 0 || this.closed) return;
    this.closed = true;
    process.off('exit', this.onExit);
  }

  add(entry: Entry): void {
    if (this.closed) return;
    if (this.queued.length >= MAX_QUEUED) this.dropped++;
    else this.queued.push(entry);
    // Cleared by `flush`, and runs once: nothing is left waiting at exit.
    this.immediate ??= setImmediate(() => this.flush());
  }

  /** Writes what is queued, then gives it to the event bus. */
  flush(): void {
    if (this.immediate) clearImmediate(this.immediate);
    this.immediate = undefined;
    const batch = this.queued;
    this.queued = [];
    if (this.dropped > 0) {
      batch.push(this.own({dropped: this.dropped}));
      this.dropped = 0;
    }
    if (batch.length === 0) return;
    if (this.rotate(batch)) batch.unshift(this.own({rotated: true}));
    for (const entry of batch) entry.n = ++this.n;
    this.write(batch.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
    for (const entry of batch) {
      if (!this.emitting || !this.events) break;
      try {
        this.events.emit(CHANNEL, Object.freeze(entry));
      } catch {
        // pi's `events` throws once its session has been replaced.
        this.emitting = false;
      }
    }
  }

  /** An entry about the log itself. */
  private own(fields: Entry): Entry {
    return {
      ...this.base,
      n: 0,
      time: new Date().toISOString(),
      type: 'log',
      ...fields,
    };
  }

  /** Puts the file aside when `batch` would take it past the limit. */
  private rotate(batch: Entry[]): boolean {
    if (this.failed) return false;
    try {
      if (this.size === undefined) {
        ensureDir(path.dirname(this.file));
        try {
          this.size = statSync(this.file).size;
        } catch {
          this.size = 0;
        }
      }
      // With room for the numbers `flush` gives them, and the marker.
      const bytes =
        Buffer.byteLength(batch.map((e) => JSON.stringify(e)).join('\n')) +
        16 * batch.length +
        256;
      if (this.size === 0 || this.size + bytes <= this.partBytes) return false;
      renameSync(this.file, this.previous);
      this.size = 0;
      return true;
    } catch (err) {
      this.fail(err);
      return false;
    }
  }

  private write(text: string): void {
    if (this.failed) return;
    try {
      appendFileSync(this.file, text, {mode: 0o600});
      this.size = (this.size ?? 0) + Buffer.byteLength(text);
    } catch (err) {
      this.fail(err);
    }
  }

  private fail(err: unknown): void {
    this.failed = safe((err as {code?: unknown} | undefined)?.code) ?? 'other';
  }
}

/** The steps of a controller's shutdown, each noted as it ends. */
export interface ExitSteps {
  step(
    name: 'captures' | 'commands' | 'teardown' | 'stopping' | 'reads' | 'end',
  ): void;
  /** The wait for Delta: done, or ended by its deadline, or given up. */
  flushed(left: number, owed: boolean): void;
}

/**
 * One controller's view of its session's diagnostic log. Until `start`
 * (the controller holds the session) it notes nothing.
 */
export class DiagnosticLog {
  private readonly logFile: LogFile | undefined;
  private readonly sessionId: string;
  private readonly pid: number;
  private readonly subagent: string | undefined;
  private started = false;
  private store: SessionStore | undefined;
  private lastState: string | undefined;

  constructor(options: {
    file: LogFile | undefined;
    sessionId: string;
    pid: number;
    subagent?: string;
  }) {
    this.logFile = options.file;
    this.sessionId = options.sessionId;
    this.pid = options.pid;
    this.subagent = options.subagent;
  }

  /**
   * The log of a controller: its parent's, for a subagent's; none when
   * `diagnosticLog` is off.
   */
  static for(options: {
    config: DeltaConfig;
    sessionId: string;
    pid?: number;
    events?: EventSink;
    child?: {parent: {readonly log: DiagnosticLog}};
    partBytes?: number;
  }): DiagnosticLog {
    const pid = options.pid ?? process.pid;
    const parent = options.child?.parent.log;
    if (parent) {
      return new DiagnosticLog({
        file: parent.logFile,
        sessionId: parent.sessionId,
        pid,
        subagent: options.sessionId,
      });
    }
    const file = options.config.diagnosticLog
      ? new LogFile({
          file: path.join(
            options.config.stateDir,
            `${safeId(options.sessionId)}.diagnostics.jsonl`,
          ),
          events: options.events,
          partBytes: options.partBytes ?? PART_BYTES,
          base: {v: 1, pid, session: safe(options.sessionId) ?? 'other'},
        })
      : undefined;
    return new DiagnosticLog({file, sessionId: options.sessionId, pid});
  }

  /** Whether entries are being noted. */
  get active(): boolean {
    return this.started && this.logFile !== undefined;
  }

  /** For `/delta status`; undefined for a controller that isn't noting. */
  status(): LogStatus | undefined {
    if (!this.logFile) return this.subagent ? undefined : {state: 'off'};
    if (!this.started) return undefined;
    const {file, failed} = this.logFile;
    return failed ? {state: 'failed', file, code: failed} : {state: 'on', file};
  }

  /** The controller holds the session: the log begins. */
  start(store: SessionStore, recovered: boolean): void {
    if (this.started || !this.logFile?.open()) return;
    this.started = true;
    this.store = store;
    const state = store.state;
    this.note('start', {
      role: this.subagent ? 'subagent' : 'session',
      thread: safe(state.threadId),
      paused: state.paused,
      recovered,
      orphans: state.orphans?.length ?? 0,
      ...this.counts(),
    });
  }

  /** The controller has shut down. */
  close(): void {
    if (!this.started) return;
    this.started = false;
    this.logFile?.close();
  }

  /** The session's mode, and where it came from. */
  mode(
    mode: ModeResolution,
    settings: RepoSettings,
    checkout: CheckoutInfo,
  ): void {
    const from = !checkout.hasRemote
      ? 'no_remote'
      : settings.kind === 'invalid'
        ? 'invalid'
        : settings.kind === 'valid' && settings.mode
          ? 'settings'
          : 'default';
    this.note('mode', {mode: mode.mode, from, mountable: checkout.mountable});
  }

  /**
   * The controller's state, noted when it differs from the last noted in
   * what is shown (the connection, paused or pausing, file sync, the thread,
   * waiting for somebody else's turn, the error) or in the controller's own
   * connection state. The counts don't make it differ: they are carried.
   */
  state(view: StateView): void {
    if (!this.active || !this.store) return;
    const s = this.store.state;
    const fields = {
      shown: view.shown,
      conn: view.conn,
      paused: s.paused,
      pausing: view.pausing,
      files: view.files,
      thread: safe(s.threadId),
      generation: s.generation,
      waitingForTurn: s.guardFrom !== undefined && view.shown === 'connected',
      error: view.error !== undefined,
      errorCode: safe(view.error?.code),
    };
    const key = JSON.stringify(fields);
    if (key === this.lastState) return;
    this.lastState = key;
    this.note('state', {...fields, ...this.counts()});
  }

  /** An error caught so that it wouldn't reach pi (S13.5). */
  caught(where: string, err: unknown): void {
    const e = err as {name?: unknown; code?: unknown} | undefined;
    this.note('caught', {
      where: safe(
        where
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, ''),
      ),
      name: err instanceof Error ? safe(e?.name) : typeof err,
      code: safe(typeof e?.code === 'string' ? e.code : undefined),
      at: place(err),
    });
  }

  /** Notes shutdown's steps, from now; `flushMs` is its wait for Delta. */
  exit(flushMs: number): ExitSteps {
    const began = Date.now();
    let last = began;
    this.note('exit', {step: 'begin', ...this.counts()});
    const step = (name: string, extra: Record<string, unknown> = {}) => {
      const now = Date.now();
      this.note('exit', {step: name, ms: now - last, ...extra});
      last = now;
    };
    return {
      step: (name) =>
        step(
          name,
          name === 'end' ? {totalMs: Date.now() - began, ...this.counts()} : {},
        ),
      flushed: (left, owed) => {
        const done = left === 0 && !owed;
        step('flush', {
          outcome: done
            ? 'done'
            : Date.now() - last >= flushMs
              ? 'deadline'
              : 'gave_up',
          left,
          owed,
        });
      },
    };
  }

  /**
   * `cli` with every command and long-lived process noted: one-shot
   * commands as they end, children as they start, are asked to stop, print
   * an error, and exit. Each call looks up `cli`'s method afresh.
   */
  wrapCli(cli: DeltaCli): DeltaCli {
    if (!this.logFile) return cli;
    const timed = <T>(
      command: string,
      run: () => Promise<CliResult<T>>,
      extra: Record<string, unknown> = {},
    ): Promise<CliResult<T>> => {
      const began = Date.now();
      return run().then((result) => {
        this.note('command', {
          command,
          ms: Date.now() - began,
          ok: result.ok,
          code: result.ok ? undefined : safe(result.error.code),
          retryable: result.ok ? undefined : result.error.retryable,
          ...extra,
        });
        return result;
      });
    };
    return {
      contract: () => timed('thread contract', () => cli.contract()),
      authStatus: () => timed('auth status', () => cli.authStatus()),
      orgCurrent: () => timed('org current', () => cli.orgCurrent()),
      threadCreate: (o) =>
        timed('thread create', () => cli.threadCreate(o), {
          child: 'parent' in o,
        }),
      threadStatus: (t, e) =>
        timed('thread status', () => cli.threadStatus(t, e)),
      threadShare: (t) => timed('thread share', () => cli.threadShare(t)),
      threadUnshare: (t) => timed('thread unshare', () => cli.threadUnshare(t)),
      threadInvite: (t, emails) =>
        timed('thread invite', () => cli.threadInvite(t, emails), {
          addresses: emails.length,
        }),
      worktreeList: (stop) =>
        timed('worktree list', () => cli.worktreeList(stop)),
      worktreeCreate: (root, org, stop) =>
        timed('worktree create', () => cli.worktreeCreate(root, org, stop)),
      worktreeAttach: (ref, t, stop) =>
        timed('worktree attach', () => cli.worktreeAttach(ref, t, stop)),
      worktreeDetach: (ref, t, stop) =>
        timed('worktree detach', () => cli.worktreeDetach(ref, t, stop)),
      captureStart: (call) =>
        timed('thread capture start', () => cli.captureStart(call)),
      captureStop: (call) =>
        timed('thread capture stop', () => cli.captureStop(call)),
      spawnAppend: (t, e, handlers) =>
        this.child('append', t, handlers, (h) => cli.spawnAppend(t, e, h)),
      spawnWatch: (t, e, handlers) =>
        this.child('watch', t, handlers, (h) => cli.spawnWatch(t, e, h)),
      spawnMount: (ref, dir, handlers) =>
        this.child('mount', undefined, handlers, (h) =>
          cli.spawnMount(ref, dir, h),
        ),
      close: () => cli.close(),
      readsEnded: (withinMs) => cli.readsEnded(withinMs),
    };
  }

  /** A long-lived child, noted as it starts, is asked to stop and exits. */
  private child(
    kind: 'append' | 'watch' | 'mount',
    thread: string | undefined,
    handlers: LineHandlers,
    spawn: (handlers: LineHandlers) => LineChild,
  ): LineChild {
    const began = Date.now();
    const receipts = {recorded: 0, duplicate: 0, fenced: 0, other: 0};
    let answered: number | undefined;
    let asked = false;
    const sent = new Set<string>();
    let pid: number | undefined;
    const observe = (value: unknown) => {
      const error = toDeltaError(value);
      if (error) {
        this.note('process', {
          process: kind,
          event: 'error',
          childPid: pid,
          code: safe(error.code),
          retryable: error.retryable,
        });
        return;
      }
      if (kind !== 'append') return;
      const receipt = parseReceipt(value);
      if (!receipt) return;
      const d = receipt.disposition;
      if (d === 'recorded' || d === 'duplicate' || d === 'fenced')
        receipts[d]++;
      else receipts.other++;
      answered = Math.max(answered ?? 0, receipt.sequence);
      if (d === 'fenced') {
        this.note('refused', {
          sequence: receipt.sequence,
          turn: receipt.turnSequence ?? undefined,
        });
      }
    };
    const exited = (exit: ChildExit) => {
      this.note('process', {
        process: kind,
        event: 'exit',
        childPid: pid,
        exitCode: exit.code ?? undefined,
        signal: safe(exit.signal ?? undefined),
        code: safe(exit.error?.code),
        ms: Date.now() - began,
        asked,
        receipts: kind === 'append' ? receipts : undefined,
        answeredThrough: answered,
      });
    };
    const child = spawn({
      onJson: (value) => {
        try {
          observe(value);
        } catch {
          // the log never changes what the child does
        }
        handlers.onJson(value);
      },
      onExit: (exit) => {
        try {
          exited(exit);
        } catch {
          // as above
        }
        handlers.onExit(exit);
      },
    });
    pid = child.pid;
    this.note('process', {
      process: kind,
      event: 'start',
      childPid: pid,
      thread: safe(thread),
    });
    const stop = (how: string, now?: boolean) => {
      asked = true;
      if (sent.has(how)) return;
      sent.add(how);
      this.note('process', {
        process: kind,
        event: 'stop',
        childPid: pid,
        how: safe(how),
        now,
      });
    };
    return {
      get pid() {
        return child.pid;
      },
      write: (data) => child.write(data),
      endInput: () => {
        stop('end_input');
        child.endInput();
      },
      kill: (signal) => {
        stop(signal ?? 'SIGTERM');
        return child.kill(signal);
      },
      killNow: (signal) => {
        stop(signal, true);
        child.killNow(signal);
      },
      alive: () => child.alive(),
      running: () => child.running(),
      startedAlive: () => child.startedAlive(),
      get exited() {
        return child.exited;
      },
    };
  }

  private counts(): Record<string, number> {
    const store = this.store;
    if (!store) return {};
    return {
      queued: store.queued,
      acked: store.ackedThrough,
      handed: store.state.sentThrough,
    };
  }

  /** Queues an entry; never throws. */
  private note(type: string, fields: Record<string, unknown>): void {
    if (!this.active) return;
    try {
      this.logFile?.add(
        compact({
          v: 1,
          n: 0,
          time: new Date().toISOString(),
          pid: this.pid,
          session: safe(this.sessionId),
          subagent: safe(this.subagent),
          type,
          ...fields,
        }),
      );
    } catch {
      // never into the session
    }
  }
}
