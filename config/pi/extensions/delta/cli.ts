// The `delta` command line: its commands, their flags and what they return.
// The rest of the extension talks to `DeltaCli`. `delta-output.ts` reads what
// the commands print; `processes.ts` runs the long-lived ones and stops
// processes.

import {type ChildProcess, execFile} from 'node:child_process';
import {
  isRecord,
  lastLine,
  num,
  parseJsonOutput,
  parseThreadStatus,
  parseWorktreeList,
  str,
  toDeltaError,
} from './delta-output.ts';
import {
  afterDue,
  cwdMissing,
  type LineChild,
  type LineHandlers,
  Lookup,
  type ProcessTableReader,
  readProcessTable,
  signalCommand,
  signalCommandNow,
  sleep,
  spawnLineChild,
} from './processes.ts';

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

/** Names one tool call's capture, and bounds the command about it. */
export interface CaptureCall {
  threadId: string;
  externalId: string;
  /** The same ID the call's `tool_call_update` records carry. */
  toolCallId: string;
  /** The command is killed (SIGKILL) after this long. */
  timeoutMs: number;
}

/**
 * Lets whoever starts a one-shot command stop it: once `signal` is aborted,
 * the command is sent SIGTERM with whatever it started, and SIGKILL if it
 * has not exited `graceMs` after the abort. The grace runs while SIGTERM
 * waits for its read of the process table, so after a slow read SIGKILL
 * can follow SIGTERM at once. Its result, a non-retryable `stopped`
 * error unless it succeeded meanwhile, comes back once `execFile` reports
 * its end, which is after it has exited. One not yet started when the
 * signal is aborted is never started.
 */
export interface OneShotStop {
  signal: AbortSignal;
  graceMs: number;
  /**
   * Called as a command still running is told to stop, with what resolves
   * once the last signal the stop asks for has been sent, or is no longer
   * needed because the command has exited. Each signal waits at most
   * `LOOKUP_MS` for the read of the process table, so that is within
   * max(`graceMs`, `LOOKUP_MS`) + `LOOKUP_MS`. It is called as the abort
   * is dispatched: an exception it throws is caught, but what it returns
   * isn't looked at, so a promise it returns that rejects isn't handled.
   */
  onStopping?(sent: Promise<void>): void;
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
  worktreeList(stop?: OneShotStop): Promise<CliResult<WorktreeEntry[]>>;
  worktreeCreate(
    root: string,
    organization: string | undefined,
    stop?: OneShotStop,
  ): Promise<CliResult<{reference: string}>>;
  worktreeAttach(
    reference: string,
    threadId: string,
    stop?: OneShotStop,
  ): Promise<CliResult<{reference: string}>>;
  worktreeDetach(
    reference: string,
    threadId: string,
    stop?: OneShotStop,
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
  /**
   * Resolves once no read of the process table that a signal from here
   * began is under way, or `withinMs` from now and then `afterDue`,
   * whichever is first. `readProcessTable` gives up on a read `LOOKUP_MS`
   * + `REAP_MS` after it began, also after `afterDue`, and the deadline's
   * own wait is queued after any such give-up that is due with it; so with
   * that as `withinMs` it waits for every such read begun before it. One
   * begun later may still be under way when it resolves. For shutdown,
   * once it has stopped everything.
   */
  readsEnded(withinMs: number): Promise<void>;
}

export interface CliOptions {
  binary: string;
  source: string;
  acknowledge: 'server' | 'local';
  participateName: string;
  cwd?: string;
  /** Per one-shot command. */
  timeoutMs?: number;
  /** How the process table is read; `readProcessTable` unless a test says. */
  processTable?: ProcessTableReader;
  /**
   * How long a one-shot command's signal waits for its read of the process
   * table; `LOOKUP_MS` unless a test says.
   */
  lookupMs?: number;
}

// ---------------------------------------------------------------------------
// Real implementation

interface RawResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: DeltaError;
}

/** How long a one-shot command may run, unless `CliOptions` says otherwise. */
export const ONE_SHOT_TIMEOUT_MS = 60_000;

export function createDeltaCli(options: CliOptions): DeltaCli {
  const {binary, source} = options;
  const timeout = options.timeoutMs ?? ONE_SHOT_TIMEOUT_MS;

  // One-shot commands in flight, so shutdown can stop them.
  const inflight = new Set<ChildProcess>();
  // Reads of the process table under way, so shutdown can wait for them.
  const reads = new Set<Promise<void>>();
  const readTable = options.processTable ?? readProcessTable;
  const read: ProcessTableReader = (done, commands) => {
    let end = () => {};
    const reading = new Promise<void>((resolve) => {
      end = resolve;
    });
    reads.add(reading);
    let ended = false;
    const finish = (table: string) => {
      if (ended) return;
      ended = true;
      reads.delete(reading);
      end();
      done(table);
    };
    try {
      readTable(finish, commands);
    } catch {
      finish('');
    }
  };
  let closed = false;
  const stoppedError: DeltaError = {
    code: 'stopped',
    message: 'stopped: pi is shutting down',
    retryable: false,
  };
  const abortedError: DeltaError = {
    code: 'stopped',
    message: 'stopped: no longer needed',
    retryable: false,
  };

  const runRaw = (
    args: string[],
    limit: {timeoutMs: number; killSignal: NodeJS.Signals} = {
      timeoutMs: timeout,
      killSignal: 'SIGTERM',
    },
    stop?: OneShotStop,
  ): Promise<RawResult> =>
    new Promise((resolve) => {
      if (closed || stop?.signal.aborted) {
        const error = closed ? stoppedError : abortedError;
        resolve({code: null, stdout: '', stderr: '', error});
        return;
      }
      let child: ChildProcess | undefined;
      // Signalled with whatever it started, found by reading the process
      // table (`signalCommand`) one read at a time.
      const lookup = new Lookup(read, false, options.lookupMs);
      // Killed at the time limit; cleared once it ends.
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Stopped by its caller (`OneShotStop`). `ended` ends the grace
      // before SIGKILL once it has exited, clearing its timer.
      let aborted = false;
      const ended = new AbortController();
      const onAbort = () => {
        if (!child || child.exitCode !== null || child.signalCode !== null) {
          return;
        }
        const started = child;
        aborted = true;
        const grace = sleep(stop?.graceMs ?? 0, ended.signal);
        const sent = signalCommand(started, 'SIGTERM', lookup)
          .then(() => grace)
          .then(() => signalCommand(started, 'SIGKILL', lookup))
          .catch(() => {});
        try {
          stop?.onStopping?.(sent);
        } catch {
          // never escape: this runs as the abort is dispatched. Only a
          // throw: what the hook returns isn't looked at.
        }
      };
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
            ended.abort();
            stop?.signal.removeEventListener('abort', onAbort);
            if (child) inflight.delete(child);
            const out = String(stdout ?? '');
            const errText = String(stderr ?? '');
            if (aborted && err) {
              resolve({
                code: null,
                stdout: out,
                stderr: errText,
                error: abortedError,
              });
              return;
            }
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
      stop?.signal.addEventListener('abort', onAbort, {once: true});
      const started = child;
      timer = setTimeout(() => {
        timedOut = true;
        void signalCommand(started, limit.killSignal, lookup).catch(() => {});
      }, limit.timeoutMs);
      timer.unref?.();
    });

  const run = async (
    args: string[],
    stop?: OneShotStop,
  ): Promise<CliResult<Record<string, unknown>>> => {
    const raw = await runRaw(args, undefined, stop);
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
    stop?: OneShotStop,
  ): Promise<CliResult<T>> => {
    const r = await run(args, stop);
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
      read,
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

    worktreeList: (stop) =>
      map(['worktree', 'list'], parseWorktreeList, 'worktree list', stop),

    worktreeCreate: (root, organization, stop) =>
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
        stop,
      ),

    worktreeAttach: (reference, threadId, stop) =>
      map(
        ['worktree', 'attach', reference, '--thread', threadId],
        (v) => ({reference: str(v.reference) ?? reference}),
        'worktree attach',
        stop,
      ),

    worktreeDetach: (reference, threadId, stop) =>
      run(['worktree', 'detach', reference, '--thread', threadId], stop),

    captureStart: (call) =>
      capture('start', call, ['--owner-pid', String(call.ownerPid)]),

    captureStop: (call) =>
      capture('stop', call, ['--ended-at', String(call.endedAt)]),

    close() {
      closed = true;
      for (const child of inflight) signalCommandNow(child, 'SIGTERM');
      inflight.clear();
    },

    readsEnded(withinMs) {
      let over = false;
      const drained = (async () => {
        while (reads.size > 0 && !over) await Promise.all(reads);
      })();
      let timer: ReturnType<typeof setTimeout> | undefined;
      // After `afterDue`, as a reader's own give-up is, so that one due at
      // the same moment has run first.
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(() => afterDue(resolve), withinMs);
      });
      return Promise.race([drained, deadline]).finally(() => {
        over = true;
        clearTimeout(timer);
      });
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
