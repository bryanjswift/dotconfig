// Everything that knows the `delta` command line: flags, output shapes and
// the JSON error object. The rest of the extension talks to `DeltaCli`.
//
// Every command gets `--json`, which is what makes failures print
// `{"error":{code,message,retryable,...}}`. One-shot commands may print one
// line or a pretty-printed object; long-lived ones print JSON Lines, except
// that `worktree mount` prints a multi-line error object, so line output is
// fed through an accumulator that joins lines until they parse.

import {
  type ChildProcess,
  execFile,
  execFileSync,
  spawn,
} from 'node:child_process';
import {existsSync} from 'node:fs';
import {createInterface} from 'node:readline';

export interface DeltaError {
  code: string;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
  reason?: string;
}

export type CliResult<T> =
  | {ok: true; value: T}
  | {ok: false; error: DeltaError};

export interface ProducerTurn {
  sequence: number;
  status: string;
}

export interface ProducerInfo {
  nextSequence?: number;
  turn?: ProducerTurn | null;
}

export interface ThreadStatus {
  threadId?: string;
  title?: string | null;
  url?: string | null;
  visibility?: string | null;
  upload?: {state?: string; error?: unknown} | null;
  access?: {state?: string} | null;
  producer?: ProducerInfo | null;
}

export interface WorktreeEntry {
  reference: string;
  directories: string[];
}

export interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Set when the process could not be started. */
  error?: DeltaError;
}

/** Names one tool call's capture, and bounds the command about it. */
export interface CaptureCall {
  threadId: string;
  externalId: string;
  /** The same ID the call's `tool_call_update` records carry. */
  toolCallId: string;
  /** The command is killed (SIGKILL) after this long. */
  timeoutMs: number;
}

export interface LineHandlers {
  onJson(value: unknown): void;
  onExit(exit: ChildExit): void;
}

/** A long-lived `delta` child with JSON on stdout. */
export interface LineChild {
  readonly pid: number | undefined;
  /** Writes to stdin (only for children started with stdin). */
  write(data: string): void;
  endInput(): void;
  /**
   * Signals the child and what it started (a wrapper script's `delta`),
   * found when it is first killed: each such process is signalled again
   * only while its command line is the one it had then.
   */
  kill(signal?: NodeJS.Signals): void;
  /** `kill`, listing what it started synchronously; for `process` exit. */
  killNow(signal: NodeJS.Signals): void;
  alive(): boolean;
  /** Whether something it started, found by `kill`, is still running. */
  startedAlive(): boolean;
  readonly exited: Promise<ChildExit>;
}

export interface DeltaCli {
  contract(): Promise<CliResult<{min: number; max: number}>>;
  authStatus(): Promise<
    CliResult<{signedIn: boolean; accountId?: string; login?: string}>
  >;
  orgCurrent(): Promise<CliResult<{id: string; name?: string}>>;
  /**
   * A top-level thread with its audience, or (with `parent`) a child thread,
   * which takes no audience: it follows the parent's.
   */
  threadCreate(
    options:
      | {
          externalId: string;
          organization: string;
          visibility: 'private' | 'organization';
        }
      | {
          externalId: string;
          parent: string;
          name: string;
          /** `--shared-worktrees`; otherwise the child has no worktrees. */
          sharedWorktrees: boolean;
        },
  ): Promise<
    CliResult<{threadId: string; created: boolean; reference?: string}>
  >;
  threadStatus(
    threadId: string,
    externalId: string,
  ): Promise<CliResult<ThreadStatus>>;
  threadShare(threadId: string): Promise<CliResult<Record<string, unknown>>>;
  threadUnshare(threadId: string): Promise<CliResult<Record<string, unknown>>>;
  threadInvite(
    threadId: string,
    emails: readonly string[],
  ): Promise<CliResult<Record<string, unknown>>>;
  worktreeList(): Promise<CliResult<WorktreeEntry[]>>;
  worktreeCreate(
    root: string,
    organization: string | undefined,
  ): Promise<CliResult<{reference: string}>>;
  worktreeAttach(
    reference: string,
    threadId: string,
  ): Promise<CliResult<{reference: string}>>;
  worktreeDetach(
    reference: string,
    threadId: string,
  ): Promise<CliResult<Record<string, unknown>>>;
  /** Attributes edits made from now on to the call, until `captureStop`. */
  captureStart(
    call: CaptureCall & {ownerPid: number},
  ): Promise<CliResult<void>>;
  captureStop(call: CaptureCall & {endedAt: number}): Promise<CliResult<void>>;
  spawnAppend(
    threadId: string,
    externalId: string,
    handlers: LineHandlers,
  ): LineChild;
  spawnWatch(
    threadId: string,
    externalId: string,
    handlers: LineHandlers,
  ): LineChild;
  spawnMount(
    reference: string,
    directory: string,
    handlers: LineHandlers,
  ): LineChild;
  /**
   * Stops every one-shot command still running and refuses new ones. For
   * shutdown: their results come back as a non-retryable `stopped` error.
   */
  close(): void;
}

export interface CliOptions {
  binary: string;
  source: string;
  acknowledge: 'server' | 'local';
  participateName: string;
  cwd?: string;
  /** Per one-shot command. */
  timeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Parsing

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** The `error` member of a JSON error object, normalised. */
export function toDeltaError(value: unknown): DeltaError | undefined {
  if (!isRecord(value) || !isRecord(value.error)) return undefined;
  const e = value.error;
  return {
    code: str(e.code) ?? 'unknown',
    message: str(e.message) ?? str(e.code) ?? 'unknown error',
    retryable: e.retryable === true,
    retryAfterMs: num(e.retry_after_ms) ?? num(value.retry_after_ms),
    reason: str(e.reason),
  };
}

/**
 * A mount refused because the checkout is bound to a different worktree:
 * "checkout belongs to another worktree timeline" while that one is mounted,
 * "checkout <dir> is already bound to another worktree" after. Delta asks
 * plugins not to decide on `reason`, and the code (`worktree_conflict`) also
 * covers other conflicts, so the message decides.
 */
export function isBoundElsewhere(error: DeltaError): boolean {
  return /belongs to another worktree timeline|already bound to another worktree/i.test(
    error.message,
  );
}

/**
 * The worktree a thread already has from this repository, from an attach
 * refused with "the thread already has worktree <ref> from this repository".
 */
export function attachConflictReference(error: DeltaError): string | undefined {
  return /already has worktree (\S+?)[,;]? from this repository/i.exec(
    error.message,
  )?.[1];
}

/** Parses one-shot stdout: the whole of it, else the first line that parses. */
export function parseJsonOutput(stdout: string): unknown {
  const text = stdout.trim();
  if (text === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    // fall through to lines
  }
  for (const line of text.split('\n')) {
    try {
      return JSON.parse(line);
    } catch {
      // next
    }
  }
  return undefined;
}

/** Joins lines until they parse, for children that pretty-print errors. */
export class JsonLineAccumulator {
  private buffer: string[] = [];

  push(line: string): unknown | undefined {
    if (this.buffer.length === 0) {
      const trimmed = line.trim();
      if (trimmed === '') return undefined;
      try {
        return JSON.parse(trimmed);
      } catch {
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          this.buffer.push(line);
        }
        return undefined;
      }
    }
    this.buffer.push(line);
    try {
      const value = JSON.parse(this.buffer.join('\n'));
      this.buffer = [];
      return value;
    } catch {
      if (this.buffer.length > 500) this.buffer = [];
      return undefined;
    }
  }
}

function parseProducer(value: unknown): ProducerInfo | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const turn = isRecord(value.turn)
    ? {
        sequence: num(value.turn.sequence) ?? -1,
        status: str(value.turn.status) ?? 'unknown',
      }
    : value.turn === null
      ? null
      : undefined;
  return {nextSequence: num(value.next_sequence), turn};
}

export function parseThreadStatus(
  value: Record<string, unknown>,
): ThreadStatus {
  return {
    threadId: str(value.thread_id),
    title: str(value.title) ?? null,
    url: str(value.url) ?? null,
    visibility: str(value.visibility) ?? null,
    upload: isRecord(value.upload)
      ? {state: str(value.upload.state), error: value.upload.error}
      : null,
    access: isRecord(value.access) ? {state: str(value.access.state)} : null,
    producer: parseProducer(value.producer),
  };
}

export function parseWorktreeList(
  value: Record<string, unknown>,
): WorktreeEntry[] {
  const out: WorktreeEntry[] = [];
  const list = Array.isArray(value.worktrees) ? value.worktrees : [];
  for (const w of list) {
    if (!isRecord(w) || typeof w.reference !== 'string') continue;
    const dirs = Array.isArray(w.directories) ? w.directories : [];
    out.push({
      reference: w.reference,
      directories: dirs
        .map((d) => (isRecord(d) ? str(d.directory) : undefined))
        .filter((d): d is string => d !== undefined),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Real implementation

interface RawResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: DeltaError;
}

/**
 * The processes started, directly or not, by `pid`, from a `pid ppid` table
 * as `ps -A -o pid=,ppid=` prints it.
 */
export function descendants(pid: number, table: string): number[] {
  const children = new Map<number, number[]>();
  for (const line of table.split('\n')) {
    const [p, pp] = line.trim().split(/\s+/).map(Number);
    if (!p || pp === undefined || Number.isNaN(pp)) continue;
    const list = children.get(pp) ?? [];
    list.push(p);
    children.set(pp, list);
  }
  const found: number[] = [];
  const queue = [pid];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const child of children.get(next) ?? []) {
      if (found.includes(child) || child === pid) continue;
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

const PS_ARGS = ['-A', '-o', 'pid=,ppid='];
const PS_COMMAND_ARGS = ['-A', '-o', 'pid=,ppid=,command='];

/** `pid -> command` from a table as `ps -A -o pid=,ppid=,command=` prints it. */
export function processCommands(table: string): Map<number, string> {
  const found = new Map<number, string>();
  for (const line of table.split('\n')) {
    const match = /^\s*(\d+)\s+\d+\s+(.*)$/.exec(line);
    if (match) found.set(Number(match[1]), (match[2] ?? '').trim());
  }
  return found;
}

/** The process table, or '' where `ps` can't run; `sync` for exit. */
function processTable(sync: boolean, done: (table: string) => void): void {
  if (process.platform === 'win32') {
    done('');
    return;
  }
  if (sync) {
    let table = '';
    try {
      table = execFileSync('ps', PS_COMMAND_ARGS, {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      // only the child, then
    }
    done(table);
    return;
  }
  try {
    execFile(
      'ps',
      PS_COMMAND_ARGS,
      {timeout: 2000, maxBuffer: 16 * 1024 * 1024},
      (_err, stdout) => {
        try {
          done(String(stdout ?? ''));
        } catch {
          // never escape
        }
      },
    );
  } catch {
    done('');
  }
}

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Kills `child` and whatever it started: a `deltaBinary` that is a wrapper
 * script may run the CLI as its child rather than replace itself with it.
 * The processes are listed before any is killed, since a process whose
 * parent died is no longer found under it. Where they can't be listed (no
 * `ps`), only `child` is killed. `sync` lists them before returning, for
 * shutdown.
 */
function killTree(
  child: ChildProcess,
  signal: NodeJS.Signals,
  sync = false,
): void {
  const pid = child.pid;
  const kill = (table: string) => {
    const pids = pid === undefined ? [] : descendants(pid, table);
    try {
      child.kill(signal);
    } catch {
      // gone
    }
    for (const p of pids) {
      try {
        process.kill(p, signal);
      } catch {
        // gone
      }
    }
  };
  if (pid === undefined || process.platform === 'win32') {
    kill('');
    return;
  }
  if (sync) {
    let table = '';
    try {
      table = execFileSync('ps', PS_ARGS, {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      // only the child, then
    }
    kill(table);
    return;
  }
  try {
    execFile('ps', PS_ARGS, {timeout: 2000}, (_err, stdout) =>
      kill(String(stdout ?? '')),
    );
  } catch {
    kill('');
  }
}

function lastLine(text: string): string {
  const lines = text.trim().split('\n');
  return (lines[lines.length - 1] ?? '').replace(/^delta:\s*/, '');
}

export function createDeltaCli(options: CliOptions): DeltaCli {
  const {binary, source} = options;
  const timeout = options.timeoutMs ?? 60_000;

  // One-shot commands in flight, so shutdown can stop them.
  const inflight = new Set<ChildProcess>();
  let closed = false;
  const stoppedError: DeltaError = {
    code: 'stopped',
    message: 'stopped: pi is shutting down',
    retryable: false,
  };

  const runRaw = (
    args: string[],
    limit: {timeoutMs: number; killSignal: NodeJS.Signals} = {
      timeoutMs: timeout,
      killSignal: 'SIGTERM',
    },
  ): Promise<RawResult> =>
    new Promise((resolve) => {
      if (closed) {
        resolve({code: null, stdout: '', stderr: '', error: stoppedError});
        return;
      }
      let child: ChildProcess | undefined;
      // Killed at the time limit with whatever it started (`killTree`).
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        child = execFile(
          binary,
          ['--json', ...args],
          {
            cwd: options.cwd,
            maxBuffer: 64 * 1024 * 1024,
          },
          (err, stdout, stderr) => {
            clearTimeout(timer);
            if (child) inflight.delete(child);
            const out = String(stdout ?? '');
            const errText = String(stderr ?? '');
            if (closed && err) {
              resolve({
                code: null,
                stdout: out,
                stderr: errText,
                error: stoppedError,
              });
              return;
            }
            if (!err) {
              resolve({code: 0, stdout: out, stderr: errText});
              return;
            }
            const e = err as NodeJS.ErrnoException & {
              code?: number | string;
              killed?: boolean;
            };
            if (e.code === 'ENOENT' || e.code === 'EACCES') {
              resolve({
                code: null,
                stdout: out,
                stderr: errText,
                error: cwdMissing(options.cwd) ?? {
                  code: 'not_installed',
                  message: `cannot run ${binary}: ${e.code}`,
                  retryable: false,
                },
              });
              return;
            }
            if (timedOut) {
              resolve({
                code: null,
                stdout: out,
                stderr: errText,
                error: {
                  code: 'timeout',
                  message: `delta ${args.slice(0, 2).join(' ')} timed out`,
                  retryable: true,
                },
              });
              return;
            }
            resolve({
              code: typeof e.code === 'number' ? e.code : 1,
              stdout: out,
              stderr: errText,
            });
          },
        );
      } catch (err) {
        resolve({
          code: null,
          stdout: '',
          stderr: '',
          error: {
            code: 'not_installed',
            message: `cannot run ${binary}: ${(err as Error).message}`,
            retryable: false,
          },
        });
        return;
      }
      inflight.add(child);
      const started = child;
      timer = setTimeout(() => {
        timedOut = true;
        killTree(started, limit.killSignal);
      }, limit.timeoutMs);
      timer.unref?.();
    });

  const run = async (
    args: string[],
  ): Promise<CliResult<Record<string, unknown>>> => {
    const raw = await runRaw(args);
    if (raw.error) return {ok: false, error: raw.error};
    const value = parseJsonOutput(raw.stdout);
    const error = toDeltaError(value);
    if (error) return {ok: false, error};
    if (raw.code !== 0) {
      return {
        ok: false,
        error: {
          code: `exit_${raw.code}`,
          message:
            lastLine(raw.stderr) ||
            `delta ${args.slice(0, 2).join(' ')} exited with ${raw.code}`,
          retryable: false,
        },
      };
    }
    if (!isRecord(value)) {
      return {
        ok: false,
        error: {
          code: 'unparsable',
          message: `delta ${args.slice(0, 2).join(' ')} printed no JSON object`,
          retryable: false,
        },
      };
    }
    return {ok: true, value};
  };

  const map = async <T>(
    args: string[],
    fn: (value: Record<string, unknown>) => T | undefined,
    what: string,
  ): Promise<CliResult<T>> => {
    const r = await run(args);
    if (!r.ok) return r;
    const value = fn(r.value);
    if (value === undefined) {
      return {
        ok: false,
        error: {
          code: 'unexpected_output',
          message: `unexpected output from delta ${what}`,
          retryable: false,
        },
      };
    }
    return {ok: true, value};
  };

  // `thread capture`. Its success output isn't relied on: exit 0 without an
  // error object is success. A `delta` too old to have the command prints a
  // usage error on stderr, reported as `unknown_command`.
  const capture = async (
    action: 'start' | 'stop',
    call: CaptureCall,
    extra: string[],
  ): Promise<CliResult<void>> => {
    const raw = await runRaw(
      [
        'thread',
        'capture',
        action,
        '--source',
        source,
        '--external-id',
        call.externalId,
        '--tool-call-id',
        call.toolCallId,
        ...extra,
        call.threadId,
      ],
      {timeoutMs: call.timeoutMs, killSignal: 'SIGKILL'},
    );
    const what = `delta thread capture ${action}`;
    if (raw.error) {
      const error =
        raw.error.code === 'timeout'
          ? {...raw.error, message: `${what} timed out`}
          : raw.error;
      return {ok: false, error};
    }
    const error = toDeltaError(parseJsonOutput(raw.stdout));
    if (error) return {ok: false, error};
    if (raw.code === 0) return {ok: true, value: undefined};
    return {
      ok: false,
      error: {
        code:
          raw.code === 2 && /unrecognized subcommand/i.test(raw.stderr)
            ? 'unknown_command'
            : `exit_${raw.code}`,
        message: lastLine(raw.stderr) || `${what} exited with ${raw.code}`,
        retryable: false,
      },
    };
  };

  const spawnLines = (
    args: string[],
    withStdin: boolean,
    handlers: LineHandlers,
  ): LineChild =>
    spawnLineChild(
      binary,
      ['--json', ...args],
      options.cwd,
      withStdin,
      handlers,
    );

  return {
    contract: () =>
      map(
        ['thread', 'contract'],
        (v) => {
          const min = num(v.min);
          const max = num(v.max);
          return min !== undefined && max !== undefined
            ? {min, max}
            : undefined;
        },
        'thread contract',
      ),

    authStatus: async () => {
      const raw = await runRaw(['auth', 'status']);
      if (raw.error) return {ok: false, error: raw.error};
      const value = parseJsonOutput(raw.stdout);
      const error = toDeltaError(value);
      if (raw.code === 0 && isRecord(value)) {
        const account = isRecord(value.account) ? value.account : {};
        return {
          ok: true,
          value: {
            signedIn: true,
            accountId: str(account.account_id),
            login: str(account.login),
          },
        };
      }
      if (raw.code === 1 && !error?.retryable) {
        return {ok: true, value: {signedIn: false}};
      }
      return {
        ok: false,
        error: error ?? {
          code: 'auth_unknown',
          message:
            lastLine(raw.stderr) ||
            'could not determine the Delta sign-in state',
          retryable: true,
        },
      };
    },

    orgCurrent: () =>
      map(
        ['org', 'current'],
        (v) => {
          const org = isRecord(v.organization) ? v.organization : undefined;
          const id = org ? str(org.id) : undefined;
          return id ? {id, name: str(org?.name)} : undefined;
        },
        'org current',
      ),

    threadCreate: (create) =>
      map(
        [
          'thread',
          'create',
          '--source',
          source,
          '--external-id',
          create.externalId,
          ...('parent' in create
            ? [
                '--parent',
                create.parent,
                '--name',
                create.name,
                ...(create.sharedWorktrees ? ['--shared-worktrees'] : []),
              ]
            : [
                '--organization',
                create.organization,
                '--visibility',
                create.visibility,
              ]),
        ],
        (v) => {
          const threadId = str(v.thread_id);
          return threadId
            ? {
                threadId,
                created: v.created === true,
                reference: str(v.reference),
              }
            : undefined;
        },
        'thread create',
      ),

    threadStatus: (threadId, externalId) =>
      map(
        [
          'thread',
          'status',
          '--source',
          source,
          '--external-id',
          externalId,
          threadId,
        ],
        parseThreadStatus,
        'thread status',
      ),

    threadShare: (threadId) =>
      run(['thread', 'share', threadId, '--visibility', 'organization']),

    threadUnshare: (threadId) => run(['thread', 'unshare', threadId]),

    threadInvite: (threadId, emails) =>
      run(['thread', 'invite', threadId, ...emails]),

    worktreeList: () =>
      map(['worktree', 'list'], parseWorktreeList, 'worktree list'),

    worktreeCreate: (root, organization) =>
      map(
        [
          'worktree',
          'create',
          root,
          ...(organization ? ['--organization', organization] : []),
        ],
        (v) => {
          const reference = str(v.reference);
          return reference ? {reference} : undefined;
        },
        'worktree create',
      ),

    worktreeAttach: (reference, threadId) =>
      map(
        ['worktree', 'attach', reference, '--thread', threadId],
        (v) => ({reference: str(v.reference) ?? reference}),
        'worktree attach',
      ),

    worktreeDetach: (reference, threadId) =>
      run(['worktree', 'detach', reference, '--thread', threadId]),

    captureStart: (call) =>
      capture('start', call, ['--owner-pid', String(call.ownerPid)]),

    captureStop: (call) =>
      capture('stop', call, ['--ended-at', String(call.endedAt)]),

    close() {
      closed = true;
      for (const child of inflight) killTree(child, 'SIGTERM', true);
      inflight.clear();
    },

    spawnAppend: (threadId, externalId, handlers) =>
      spawnLines(
        [
          'thread',
          'append',
          '--source',
          source,
          '--external-id',
          externalId,
          '--acknowledge',
          options.acknowledge,
          threadId,
        ],
        true,
        handlers,
      ),

    spawnWatch: (threadId, externalId, handlers) =>
      spawnLines(
        [
          'thread',
          'watch',
          threadId,
          '--source',
          source,
          '--external-id',
          externalId,
          '--participate',
          options.participateName,
        ],
        false,
        handlers,
      ),

    spawnMount: (reference, directory, handlers) =>
      spawnLines(
        ['worktree', 'mount', reference, directory, '--existing-checkout'],
        false,
        handlers,
      ),
  };
}

/**
 * Why a command couldn't start when its working directory is gone: node
 * reports that as ENOENT, as it does a missing executable, and it must not
 * read as `delta` not being installed.
 */
function cwdMissing(cwd: string | undefined): DeltaError | undefined {
  if (!cwd || existsSync(cwd)) return undefined;
  return {
    code: 'cwd_missing',
    message: `cannot run delta: its working directory ${cwd} no longer exists`,
    retryable: false,
  };
}

/**
 * Spawns a child directly (no shell, so `delta thread watch` sees pi as its
 * parent) with stdout piped. Every callback is guarded: an exception here
 * would otherwise reach pi's uncaughtException handler and exit pi.
 */
export function spawnLineChild(
  binary: string,
  args: string[],
  cwd: string | undefined,
  withStdin: boolean,
  handlers: LineHandlers,
): LineChild {
  let child: ChildProcess | undefined;
  let done = false;
  let resolveExit: (exit: ChildExit) => void = () => {};
  const exited = new Promise<ChildExit>((resolve) => {
    resolveExit = resolve;
  });
  const finish = (exit: ChildExit) => {
    if (done) return;
    done = true;
    resolveExit(exit);
    try {
      handlers.onExit(exit);
    } catch {
      // never escape
    }
  };

  try {
    child = spawn(binary, args, {
      cwd,
      stdio: [withStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    queueMicrotask(() =>
      finish({
        code: null,
        signal: null,
        error: {
          code: 'spawn_failed',
          message: `cannot run ${binary}: ${(err as Error).message}`,
          retryable: false,
        },
      }),
    );
    return {
      pid: undefined,
      write() {},
      endInput() {},
      kill() {},
      killNow() {},
      alive: () => false,
      startedAlive: () => false,
      exited,
    };
  }

  const proc = child;
  // What the child started, with each one's command line when found: a
  // process is signalled only while it still has that command line, so a
  // PID reused since is left alone.
  const started = new Map<number, string>();
  // Not yet reaped, so its PID is still its own. `done` comes later, once
  // its output is closed too, which what it started may hold open.
  const running = () => proc.exitCode === null && proc.signalCode === null;
  const signalTree = (signal: NodeJS.Signals, table: string) => {
    const now = processCommands(table);
    // Listed before the child is signalled: what it started is no longer
    // found under it once it has exited. Never once it has exited, since
    // its PID may then be another process's.
    if (running() && proc.pid !== undefined) {
      for (const pid of descendants(proc.pid, table)) {
        const command = now.get(pid);
        if (command !== undefined && !started.has(pid)) {
          started.set(pid, command);
        }
      }
    }
    try {
      if (running()) proc.kill(signal);
    } catch {
      // gone
    }
    for (const [pid, command] of started) {
      if (now.get(pid) !== command) {
        started.delete(pid); // exited, or not known to be the same process
        continue;
      }
      try {
        process.kill(pid, signal);
      } catch {
        started.delete(pid);
      }
    }
  };
  const killTreeOf = (signal: NodeJS.Signals, sync: boolean) => {
    if (proc.pid === undefined || process.platform === 'win32') {
      try {
        if (!done) proc.kill(signal);
      } catch {
        // gone
      }
      return;
    }
    if (!running() && started.size === 0) return;
    processTable(sync, (table) => signalTree(signal, table));
  };
  proc.on('error', (err) => {
    // Spawn failure (ENOENT). 'close' may or may not follow.
    setImmediate(() =>
      finish({
        code: null,
        signal: null,
        error: cwdMissing(cwd) ?? {
          code: 'spawn_failed',
          message: `cannot run ${binary}: ${err.message}`,
          retryable: false,
        },
      }),
    );
  });
  proc.stdin?.on('error', () => {});
  proc.stderr?.on('data', () => {});
  proc.stderr?.on('error', () => {});
  proc.stdout?.on('error', () => {});
  const accumulator = new JsonLineAccumulator();
  if (proc.stdout) {
    const rl = createInterface({
      input: proc.stdout,
      crlfDelay: Number.POSITIVE_INFINITY,
    });
    rl.on('line', (line) => {
      try {
        const value = accumulator.push(line);
        if (value !== undefined) handlers.onJson(value);
      } catch {
        // never escape
      }
    });
    rl.on('error', () => {});
  }
  proc.on('close', (code, signal) => finish({code, signal}));

  return {
    get pid() {
      return proc.pid;
    },
    write(data: string) {
      try {
        if (proc.stdin && !proc.stdin.destroyed && proc.stdin.writable) {
          proc.stdin.write(data);
        }
      } catch {
        // EPIPE and friends: the exit handler restarts
      }
    },
    endInput() {
      try {
        proc.stdin?.end();
      } catch {
        // ignore
      }
    },
    kill(signal: NodeJS.Signals = 'SIGTERM') {
      killTreeOf(signal, false);
    },
    killNow(signal: NodeJS.Signals) {
      killTreeOf(signal, true);
    },
    alive: () => !done,
    startedAlive: () => [...started.keys()].some(pidExists),
    exited,
  };
}

/**
 * SIGTERM to the child and what it started, then SIGKILL to whatever of
 * them hasn't exited after `graceMs`.
 */
export async function stopChild(
  child: LineChild | undefined,
  graceMs: number,
): Promise<void> {
  if (!child?.alive()) return;
  const deadline = Date.now() + graceMs;
  child.kill('SIGTERM');
  const exited = await raceTimeout(
    child.exited.then(() => true),
    graceMs,
    false,
  );
  if (!exited && child.alive()) {
    child.kill('SIGKILL');
    await raceTimeout(child.exited, 500, undefined);
  }
  // A wrapper script may exit at once and leave its `delta` stopping.
  while (child.startedAlive() && Date.now() < deadline) {
    await sleep(25);
  }
  if (child.startedAlive()) {
    child.kill('SIGKILL');
    const until = Date.now() + 500;
    while (child.startedAlive() && Date.now() < until) await sleep(25);
  }
}

// Timers. pi's print and JSON modes return without `process.exit()`, so a
// timer still pending after shutdown keeps pi running until it fires. Every
// timer in this folder is therefore cleared on every path, including
// shutdown, or `unref()`ed where firing late is harmless; a race against a
// timeout uses `raceTimeout`, which clears its timer when the race settles.

/**
 * `promise`'s value, or `fallback` once `ms` have passed, whichever is first.
 * The timer is cleared as soon as the race settles.
 */
export function raceTimeout<T, F>(
  promise: Promise<T>,
  ms: number,
  fallback: F,
): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<F>((resolve) => {
    timer = setTimeout(() => resolve(fallback), Math.max(0, ms));
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Waits `ms`, or less if `signal` aborts first; the timer never outlives it. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    signal?.addEventListener('abort', done, {once: true});
  });
}
