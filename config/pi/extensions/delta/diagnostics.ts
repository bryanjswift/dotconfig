// The diagnostic log (SPEC.md S12.5-S12.8, S13.6, S13.7): what the extension
// did and when, kept on this computer so that a problem seen in real use can
// be looked into afterwards. Each session has one file in the state
// directory, `<id>.diagnostics.jsonl`, one JSON object (an entry) per line.
// Before a line would take it past `PART_BYTES` it becomes
// `<id>.diagnostics.1.jsonl`, replacing the one before, and a new file is
// begun. Housekeeping deletes both with the session's other files.
//
// An entry holds nothing said in the session and no error's text, which can
// quote it: only IDs, numbers, flags, names from this file, and codes. Each
// code, ID or signal is written as Delta, `delta`, Node or pi gave it when it
// has the shape of one (`code`, `id`, `signal`), and as `other` otherwise;
// so that these hold no content rests on whoever gave them. Where an error
// was caught is written only as the name of one of this folder's own files
// and a line number. The entries of S12.8 (`event`) hold numbers, flags and
// words of `WORDS` alone. Entries are made only by the methods here, never
// from a string a caller put together, and no method here throws.
//
// Noting an entry only queues it. The queue is written to the file in one
// synchronous append, then each entry is given to pi's event bus on
// `CHANNEL`, from a `setImmediate`: never inside the code that noted it.
// What is queued when the log is closed is written then, and once the
// process is exiting each entry is written as it is noted. A failure to
// write stops the writing for this process and is shown by `/delta status`;
// an `emit` that throws (pi's bus does once its session has been replaced)
// stops the giving to the bus. Neither reaches the session.
//
// A recorded subagent's controller writes to its parent's log, its entries
// marked with its session ID. The log is closed for every controller using it
// when the controller that holds the session closes it, which it does before
// it releases the session's lock: nothing is written or given to the bus
// after that.
//
// The controller notes its state through `state`, whenever its footer is
// redrawn; an entry is written only when what the footer and `/delta status`
// show, or the controller's own connection state, differs from the last
// noted. Every `delta` command and long-lived process is noted by the wrapper
// `wrapCli` puts around the controller's `DeltaCli`.

import {Buffer} from 'node:buffer';
import {appendFileSync, readdirSync, renameSync, statSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import type {CliResult, DeltaCli} from './cli.ts';
import type {DeltaConfig, ModeResolution, RepoSettings} from './config.ts';
import {toDeltaError} from './delta-output.ts';
import {ensureDir} from './files.ts';
import type {CheckoutInfo} from './git.ts';
import type {OrphanEnds} from './housekeeping.ts';
import type {MountState} from './mount.ts';
import type {ChildExit, LineChild, LineHandlers} from './processes.ts';
import {parseReceipt} from './sender.ts';
import type {ConnectionState, NewThreadReason, StatusError} from './session.ts';
import {type SessionStore, safeId} from './store.ts';

/** The event bus channel the entries are given to. */
export const CHANNEL = 'delta:diagnostics';

/** The size a log file never passes: the next line begins a new one. */
export const PART_BYTES = 1024 * 1024;

/**
 * Entries queued at most between two writes: the first ones are kept, and
 * those after are counted in a `log` entry as dropped.
 */
const MAX_QUEUED = 1000;

/** Where entries go besides the file: pi's `pi.events`. */
export interface EventSink {
  emit(channel: string, data: unknown): void;
}

/** One diagnostic log entry, as written and as given to the event bus. */
export type Entry = Record<string, string | number | boolean | object>;

/** `value` when it is a string `shape` matches, `other` when it isn't. */
function shaped(shape: RegExp, value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return typeof value === 'string' && shape.test(value) ? value : 'other';
}

/**
 * An error code, or an error's name: a letter, then letters, digits and `_`,
 * at most 64 in all (`reload_required`, `ENOENT`, `ERR_INVALID_ARG_TYPE`).
 */
export const asCode = (value: unknown) =>
  shaped(/^[A-Za-z][A-Za-z0-9_]{0,63}$/, value);

/** A session's or thread's ID: one word of letters, digits and `_.:-`. */
export const asId = (value: unknown) =>
  shaped(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/, value);

/** A signal's name, such as `SIGTERM`. */
export const asSignal = (value: unknown) =>
  shaped(/^SIG[A-Z0-9]{1,16}$/, value);

/**
 * Who can see the thread, as the saved state has it: one of its two values,
 * or `other` for anything else a damaged or edited state file holds.
 */
const asAudience = (value: unknown) =>
  shaped(/^(?:private|organization)$/, value);

/** A number from the saved state, or nothing when it isn't one. */
const asNumber = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** The words the entries of S12.8 may hold; any other string is `other`. */
const WORDS = new Set([
  ...['connect', 'watch', 'send', 'mount', 'mount_restart', 'set', 'end'],
  ...['asked', 'takes_effect', 'sending_stopped', 'resumed', 'self'],
  ...['other', 'own', 'others', 'idle', 'own_run', 'new_thread'],
  ...['journal_lost', 'state_lost', 'sequence_gap'],
]);
export type RetryOf = 'connect' | 'watch' | 'send' | 'mount' | 'mount_restart';
type PauseEvent = 'asked' | 'takes_effect' | 'sending_stopped' | 'resumed';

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

let ownFiles: Set<string> | undefined;

/** The names of this folder's own source files. */
function sourceFiles(): Set<string> {
  if (!ownFiles) {
    try {
      ownFiles = new Set(
        readdirSync(here).filter((n) => /^[a-z0-9-]+\.ts$/.test(n)),
      );
    } catch {
      ownFiles = new Set();
    }
  }
  return ownFiles;
}

/**
 * Where in this folder's code `err` was thrown, as `file.ts:line`: the first
 * frame of its stack, after its message, that names one of this folder's own
 * files. Undefined when there is none, or the stack can't be read.
 */
function place(err: unknown): string | undefined {
  try {
    if (!(err instanceof Error)) return undefined;
    const stack: unknown = err.stack;
    if (typeof stack !== 'string') return undefined;
    const message: unknown = err.message;
    // The first lines are the error's name and message, however many lines
    // the message has.
    const header = typeof message === 'string' ? message.split('\n').length : 1;
    for (const line of stack.split('\n').slice(header)) {
      const match =
        /^\s+at (?:.*\()?(?:file:\/\/)?(\/[^()\s]+):(\d{1,6}):\d{1,6}\)?$/.exec(
          line,
        );
      if (!match?.[1] || !match[2]) continue;
      let file = match[1];
      try {
        file = decodeURIComponent(file);
      } catch {
        // as it is
      }
      const name = path.basename(file);
      if (
        path.dirname(file) === here &&
        name !== 'diagnostics.ts' &&
        sourceFiles().has(name)
      ) {
        return `${name}:${match[2]}`;
      }
    }
  } catch {
    // no place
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

/** Freezes `value` and everything in it. */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

/** Runs `fn`, and lets nothing it throws out. */
function quietly(fn: () => void): void {
  try {
    fn();
  } catch {
    // never into the session
  }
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
  /** Closed for every controller: nothing more is written or emitted. */
  closed = false;
  private emitting = true;
  private immediate: ReturnType<typeof setImmediate> | undefined;
  private listening = false;
  private exiting = false;
  readonly onExit = () => {
    this.exiting = true;
    this.flush();
  };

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

  /** A controller begins to use it; false once it has been closed. */
  open(): boolean {
    if (this.closed) return false;
    if (!this.listening) {
      this.listening = true;
      process.on('exit', this.onExit);
    }
    return true;
  }

  /** Writes what is queued, and closes it for every controller. */
  close(): void {
    if (this.closed) return;
    try {
      this.flush();
    } finally {
      this.closed = true;
      if (this.immediate) clearImmediate(this.immediate);
      this.immediate = undefined;
      this.queued = [];
      process.off('exit', this.onExit);
    }
  }

  add(entry: Entry): void {
    if (this.closed) return;
    if (this.queued.length >= MAX_QUEUED) this.dropped++;
    else this.queued.push(entry);
    // No later turn of the event loop comes once the process is exiting.
    if (this.exiting) this.flush();
    // Cleared by `flush`, and runs once: nothing is left waiting at exit.
    else this.immediate ??= setImmediate(() => this.flush());
  }

  /** Writes what is queued, then gives it to the event bus; never throws. */
  flush(): void {
    try {
      this.flushQueued();
    } catch {
      // nothing of the log reaches the session
    }
  }

  private flushQueued(): void {
    if (this.immediate) clearImmediate(this.immediate);
    this.immediate = undefined;
    const batch = this.queued;
    this.queued = [];
    if (this.dropped > 0) {
      batch.push(this.own({dropped: this.dropped}));
      this.dropped = 0;
    }
    if (batch.length === 0) return;
    this.measure();
    const out: Entry[] = [];
    let text = '';
    let bytes = 0;
    /** The entry numbered next, as a line, or undefined if it can't be. */
    const line = (entry: Entry) => {
      try {
        const written = `${JSON.stringify({...entry, n: this.n + 1})}\n`;
        return {written, bytes: Buffer.byteLength(written)};
      } catch {
        return undefined;
      }
    };
    const take = (entry: Entry, written: {written: string; bytes: number}) => {
      entry.n = ++this.n;
      out.push(deepFreeze(entry));
      text += written.written;
      bytes += written.bytes;
    };
    for (const entry of batch) {
      let next = line(entry);
      // An entry that can't be written costs only itself.
      if (!next) continue;
      if (
        !this.failed &&
        (this.size ?? 0) + bytes + next.bytes > this.partBytes
      ) {
        // An entry that couldn't fit in a part even alone is left out.
        if (next.bytes + 256 > this.partBytes) {
          this.dropped++;
          continue;
        }
        this.write(text);
        text = '';
        bytes = 0;
        if (this.rotate()) {
          const marker = this.own({rotated: true});
          const written = line(marker);
          if (written) take(marker, written);
          next = line(entry);
          if (!next) continue;
        }
      }
      take(entry, next);
    }
    this.write(text);
    // Entries left out are counted in the next write.
    if (this.dropped > 0 && !this.exiting) {
      this.immediate ??= setImmediate(() => this.flush());
    }
    for (const entry of out) {
      if (!this.emitting || !this.events) break;
      try {
        this.events.emit(CHANNEL, entry);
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

  /** Finds the file's size, the first time. */
  private measure(): void {
    if (this.failed || this.size !== undefined) return;
    try {
      ensureDir(path.dirname(this.file));
      try {
        this.size = statSync(this.file).size;
      } catch {
        this.size = 0;
      }
    } catch (err) {
      this.fail(err);
    }
  }

  /** Puts the file aside, replacing the part before it. */
  private rotate(): boolean {
    if (this.failed) return false;
    if (!this.size) return false;
    try {
      renameSync(this.file, this.previous);
      this.size = 0;
      return true;
    } catch (err) {
      this.fail(err);
      return false;
    }
  }

  private write(text: string): void {
    if (this.failed || !text) return;
    try {
      appendFileSync(this.file, text, {mode: 0o600});
      this.size = (this.size ?? 0) + Buffer.byteLength(text);
    } catch (err) {
      this.fail(err);
    }
  }

  private fail(err: unknown): void {
    let code: unknown;
    quietly(() => {
      code = (err as {code?: unknown} | undefined)?.code;
    });
    this.failed = asCode(code) ?? 'other';
  }
}

/** The steps of a controller's shutdown, each noted as it ends. */
export interface ExitSteps {
  /** `end` also closes the log, before the session's lock is released. */
  step(
    name: 'captures' | 'commands' | 'teardown' | 'stopping' | 'reads' | 'end',
  ): void;
  /**
   * The wait for Delta has ended: `counts` gives the records left and
   * whether the thread is still owed something. Not called when the log
   * isn't being kept.
   */
  flushed(counts: () => [left: number, owed: boolean]): void;
}

const NO_STEPS: ExitSteps = {step: () => {}, flushed: () => {}};

/**
 * One controller's view of its session's diagnostic log. Until `start`
 * (the controller holds the session) it notes nothing. No method throws.
 */
export class DiagnosticLog {
  private readonly logFile: LogFile | undefined;
  private readonly sessionId: string;
  private readonly pid: number;
  private readonly subagent: string | undefined;
  private started = false;
  private store: SessionStore | undefined;
  private lastState: string | undefined;
  /** Where records wait for nobody else's turn from, as last noted. */
  private waitingFrom: number | undefined;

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
          base: {v: 1, pid, session: asId(options.sessionId) ?? 'other'},
        })
      : undefined;
    return new DiagnosticLog({file, sessionId: options.sessionId, pid});
  }

  /** Whether entries are being noted. */
  get active(): boolean {
    return this.started && !!this.logFile && !this.logFile.closed;
  }

  /** For `/delta status`; undefined for a controller that isn't noting. */
  status(): LogStatus | undefined {
    try {
      if (!this.logFile) return this.subagent ? undefined : {state: 'off'};
      if (!this.active) return undefined;
      const {file, failed} = this.logFile;
      return failed
        ? {state: 'failed', file, code: failed}
        : {state: 'on', file};
    } catch {
      return undefined;
    }
  }

  /** The controller holds the session: the log begins. */
  start(store: SessionStore, recovered: boolean): void {
    quietly(() => {
      if (this.started || !this.logFile?.open()) return;
      this.started = true;
      this.store = store;
      const state = store.state;
      this.waitingFrom = asNumber(state.guardFrom);
      this.note('start', {
        role: this.subagent ? 'subagent' : 'session',
        thread: asId(state.threadId),
        paused: state.paused === true,
        recovered,
        orphans: Array.isArray(state.orphans) ? state.orphans.length : 0,
        waitingFrom: this.waitingFrom,
        ...this.counts(),
      });
    });
  }

  /**
   * The controller has shut down. The session's own controller closes the
   * log for its subagents' too: they note nothing after this.
   */
  close(): void {
    quietly(() => {
      if (!this.started) return;
      this.started = false;
      if (!this.subagent) this.logFile?.close();
    });
  }

  /** The session's mode, and where it came from. */
  mode(
    mode: ModeResolution,
    settings: RepoSettings,
    checkout: CheckoutInfo,
  ): void {
    quietly(() => {
      const from = !checkout.hasRemote
        ? 'no_remote'
        : settings.kind === 'invalid'
          ? 'invalid'
          : settings.kind === 'valid' && settings.mode
            ? 'settings'
            : 'default';
      this.note('mode', {
        mode: asCode(mode.mode),
        from,
        mountable: checkout.mountable,
      });
    });
  }

  /**
   * The controller's state, noted when it differs from the last noted in
   * what is shown (the connection, paused or pausing, file sync, who can
   * see the thread, the thread, waiting for somebody else's turn, the
   * error) or in the controller's own connection state. The counts don't
   * make it differ: they are carried. The thread's ID and URL, its
   * visibility as Delta reports it, and the error's code, message and fix
   * are compared as they are, so two that are both written as `other`
   * still differ; the URL, message and fix are never written. Every field
   * read from the saved state is checked here, since a damaged or edited
   * state file can hold anything.
   */
  state(view: StateView): void {
    quietly(() => {
      if (!this.active || !this.store) return;
      const s = this.store.state;
      const fields = {
        shown: view.shown,
        conn: view.conn,
        paused: s.paused === true,
        pausing: view.pausing,
        files: view.files,
        audience: asAudience(s.audience),
        visibility: asCode(s.visibility),
        thread: asId(s.threadId),
        generation: asNumber(s.generation),
        waitingForTurn: s.guardFrom !== undefined && view.shown === 'connected',
        error: view.error !== undefined,
        errorCode: asCode(view.error?.code),
      };
      const key = JSON.stringify([
        fields,
        s.threadId,
        s.url,
        s.visibility,
        view.error?.code,
        view.error?.message,
        view.error?.fix,
      ]);
      if (key === this.lastState) return;
      this.lastState = key;
      this.note('state', {...fields, ...this.counts()});
    });
  }

  /** An error caught so that it wouldn't reach pi (S13.5). */
  caught(where: string, err: unknown): void {
    quietly(() => {
      if (!this.active) return;
      let name: unknown = typeof err;
      let code: unknown;
      quietly(() => {
        if (err instanceof Error) name = err.name;
      });
      quietly(() => {
        code = (err as {code?: unknown} | undefined)?.code;
      });
      this.note('caught', {
        where: shaped(
          /^[a-z0-9-]{1,64}$/,
          where
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, ''),
        ),
        name: asCode(name),
        code: typeof code === 'string' ? asCode(code) : undefined,
        at: place(err),
      });
    });
  }

  /** A wait of `ms` before the `attempt`th try again of `what` (S12.8). */
  retry(what: RetryOf, ms: number, attempt: number): void {
    this.event('retry', {what, ms, attempt});
  }

  /**
   * Records from `from` on begin to wait for nobody else's turn to be
   * running (`set`), or stop waiting (`end`), and why: Delta reported no
   * turn running (`idle`) or pi's own run goes ahead of them (`own_run`).
   */
  turnWait(event: 'set' | 'end', from: number, reason?: 'idle' | 'own_run') {
    quietly(() => {
      if (!this.active) return;
      this.waitingFrom = event === 'set' ? from : undefined;
      this.event('turn_wait', {event, from, reason});
    });
  }

  /**
   * A turn taken over: this session's run `turn`, when `when` holds, or
   * this session's turn `turn`, taken by somebody else (S12.8).
   */
  takeover(by: 'self' | 'other', turn: number, when = () => true): void {
    quietly(() => {
      if (this.active && when()) this.event('takeover', {by, turn});
    });
  }

  /** `records` from `from` on, recorded again; `refused` of them Delta's. */
  rerecord(
    from: number,
    records: unknown[],
    refused: number,
    newTurn: boolean,
  ) {
    this.event('rerecord', {from, records: records.length, refused, newTurn});
  }

  /** The session has moved to a new thread; a wait for a turn ends. */
  generation(reason: NewThreadReason): void {
    quietly(() => {
      if (!this.active || !this.store) return;
      const from = this.waitingFrom;
      if (from !== undefined) {
        this.waitingFrom = undefined;
        this.event('turn_wait', {event: 'end', from, reason: 'new_thread'});
      }
      const generation = this.store.state.generation;
      this.event('generation', {generation, reason});
    });
  }

  /** `/delta pause` and `/delta resume`, and what a pause does (S12.8). */
  pause(event: PauseEvent, fields = (): Record<string, unknown> => ({})) {
    quietly(() => {
      if (this.active) this.event('pause', {event, ...fields()});
    });
  }

  /** How the processes a killed pi left ended, when there were any. */
  orphans(of: 'own' | 'others', ended: OrphanEnds): void {
    quietly(() => {
      if (ended.found > 0) this.event('orphans', {of, ...ended});
    });
  }

  /**
   * Notes shutdown's steps, from now; `waitMs` is how long it may wait for
   * Delta. Its `end` closes the log.
   */
  exit(waitMs: number): ExitSteps {
    if (!this.active) return NO_STEPS;
    let last = Date.now();
    const began = last;
    quietly(() => this.note('exit', {step: 'begin', waitMs, ...this.counts()}));
    const step = (name: string, extra: () => Record<string, unknown>) =>
      quietly(() => {
        if (!this.active) return;
        const now = Date.now();
        this.note('exit', {step: name, ms: now - last, ...extra()});
        last = now;
      });
    return {
      step: (name) => {
        step(name, () =>
          name === 'end' ? {totalMs: Date.now() - began, ...this.counts()} : {},
        );
        if (name === 'end') this.close();
      },
      flushed: (counts) =>
        step('flush', () => {
          const [left, owed] = counts();
          return {left, owed};
        }),
    };
  }

  /**
   * `cli` with every command and long-lived process noted: one-shot
   * commands as they end, children as they start, are asked to stop, print
   * an error, and exit. Each call looks up `cli`'s method afresh. Noting
   * never changes what a command returns or a child does.
   */
  wrapCli(cli: DeltaCli): DeltaCli {
    if (!this.logFile) return cli;
    const timed = <T>(
      command: string,
      run: () => Promise<CliResult<T>>,
      extra: () => Record<string, unknown> = () => ({}),
    ): Promise<CliResult<T>> => {
      const began = Date.now();
      return run().then((result) => {
        quietly(() =>
          this.note('command', {
            command,
            ms: Date.now() - began,
            ok: result.ok,
            code: result.ok ? undefined : asCode(result.error.code),
            retryable: result.ok ? undefined : result.error.retryable,
            ...extra(),
          }),
        );
        return result;
      });
    };
    return {
      contract: () => timed('thread contract', () => cli.contract()),
      authStatus: () => timed('auth status', () => cli.authStatus()),
      orgCurrent: () => timed('org current', () => cli.orgCurrent()),
      threadCreate: (o) =>
        timed(
          'thread create',
          () => cli.threadCreate(o),
          () => ({
            child: 'parent' in o,
          }),
        ),
      threadStatus: (t, e) =>
        timed('thread status', () => cli.threadStatus(t, e)),
      threadShare: (t) => timed('thread share', () => cli.threadShare(t)),
      threadUnshare: (t) => timed('thread unshare', () => cli.threadUnshare(t)),
      threadInvite: (t, emails) =>
        timed(
          'thread invite',
          () => cli.threadInvite(t, emails),
          () => ({
            addresses: emails.length,
          }),
        ),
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
          code: asCode(error.code),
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
        signal: asSignal(exit.signal ?? undefined),
        code: asCode(exit.error?.code),
        ms: Date.now() - began,
        asked,
        receipts: kind === 'append' ? {...receipts} : undefined,
        answeredThrough: answered,
      });
    };
    const child = spawn({
      onJson: (value) => {
        quietly(() => observe(value));
        handlers.onJson(value);
      },
      onExit: (exit) => {
        quietly(() => exited(exit));
        handlers.onExit(exit);
      },
    });
    quietly(() => {
      pid = child.pid;
      this.note('process', {
        process: kind,
        event: 'start',
        childPid: pid,
        thread: asId(thread),
      });
    });
    const stop = (how: string, now?: boolean) =>
      quietly(() => {
        asked = true;
        if (sent.has(how)) return;
        sent.add(how);
        this.note('process', {
          process: kind,
          event: 'stop',
          childPid: pid,
          how: how === 'end_input' ? how : asSignal(how),
          now,
        });
      });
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

  private counts(): Record<string, number | undefined> {
    const store = this.store;
    if (!store) return {};
    return {
      queued: asNumber(store.queued),
      acked: asNumber(store.ackedThrough),
      handed: asNumber(store.state.sentThrough),
    };
  }

  /** An entry of S12.8: each string one of `WORDS`, each number finite. */
  private event(type: string, fields: Record<string, unknown>): void {
    quietly(() => {
      if (!this.active) return;
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(fields)) {
        if (typeof value === 'boolean') out[key] = value;
        else if (typeof value !== 'string') out[key] = asNumber(value);
        else out[key] = WORDS.has(value) ? value : 'other';
      }
      this.note(type, out);
    });
  }

  /** Queues an entry; never throws. */
  private note(type: string, fields: Record<string, unknown>): void {
    quietly(() => {
      if (!this.active) return;
      this.logFile?.add(
        compact({
          v: 1,
          n: 0,
          time: new Date().toISOString(),
          pid: this.pid,
          session: asId(this.sessionId),
          subagent: asId(this.subagent),
          type,
          ...fields,
        }),
      );
    });
  }
}
