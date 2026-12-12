// Starting processes, and stopping them together with whatever they started.
// Only processes this extension started may be stopped (SPEC.md S13.3,
// L15.19). The timer helpers, `raceTimeout` and `sleep`, are here too.
//
// Not all stopping is here. `cli.ts` stops a one-shot command at its time
// limit and when the session shuts down, and `housekeeping.ts` stops what a
// pi that was killed left behind.

import {
  type ChildProcess,
  execFile,
  execFileSync,
  spawn,
} from 'node:child_process';
import {existsSync} from 'node:fs';
import {createInterface} from 'node:readline';
import type {DeltaError} from './cli.ts';
import {JsonLineAccumulator} from './delta-output.ts';

export interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Set when the process could not be started. */
  error?: DeltaError;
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
  /** Until its output has closed, which what it started may hold open. */
  alive(): boolean;
  /**
   * Not known to have exited: while it has a PID, the PID is still its
   * own. A child that failed to start has no PID, and counts as exited
   * once Node has reported the failure.
   */
  running(): boolean;
  /** Whether something it started, found by `kill`, is still running. */
  startedAlive(): boolean;
  readonly exited: Promise<ChildExit>;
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

const PS_ARGS = ['-A', '-o', 'pid=,ppid=,command='];

/** `pid -> command` from a table as `ps -A -o pid=,ppid=,command=` prints it. */
export function processCommands(table: string): Map<number, string> {
  const found = new Map<number, string>();
  for (const line of table.split('\n')) {
    const match = /^\s*(\d+)\s+\d+\s+(.*)$/.exec(line);
    if (match) found.set(Number(match[1]), (match[2] ?? '').trim());
  }
  return found;
}

/**
 * Reads the process table, as `ps -A -o pid=,ppid=,command=` prints it, and
 * calls `done` once with it, or with '' where it can't be read. The one the
 * extension uses is `readProcessTable`; a test can give the CLI another.
 */
export type ProcessTableReader = (done: (table: string) => void) => void;

/** Runs `ps`, which is killed after two seconds. */
export const readProcessTable: ProcessTableReader = (done) => {
  const end = (table: string) => {
    try {
      done(table);
    } catch {
      // never escape
    }
  };
  if (process.platform === 'win32') {
    end('');
    return;
  }
  try {
    execFile(
      'ps',
      PS_ARGS,
      {timeout: 2000, maxBuffer: 16 * 1024 * 1024},
      (_err, stdout) => end(String(stdout ?? '')),
    );
  } catch {
    end('');
  }
};

/** The process table read synchronously, or '' where it can't be; for exit. */
function processTableNow(): string {
  if (process.platform === 'win32') return '';
  try {
    return execFileSync('ps', PS_ARGS, {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return ''; // only the process, then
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

/** Reaped: from here on its PID may be another process's. */
const hasExited = (child: ChildProcess) =>
  child.exitCode !== null || child.signalCode !== null;

/** `signal` to `child` and to `pids`, as far as each is still there. */
function sendTo(
  child: ChildProcess,
  pids: number[],
  signal: NodeJS.Signals,
): void {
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
}

/**
 * Signals a one-shot command and whatever it started: a `deltaBinary` that
 * is a wrapper script may run the CLI as its child rather than replace
 * itself with it. Those are found with `read` before any is signalled,
 * since a process whose parent died is no longer found under it. Nothing is
 * signalled once the command is known to have exited, whether before the
 * read or by the time it returns, since its PID may be another process's by
 * then. Where `ps` can't run, the command alone is signalled. Resolves once
 * the signal has been sent or isn't to be.
 */
export async function signalCommand(
  child: ChildProcess,
  signal: NodeJS.Signals,
  read: ProcessTableReader,
): Promise<void> {
  if (hasExited(child)) return;
  const pid = child.pid;
  const table =
    pid === undefined
      ? ''
      : await new Promise<string>((resolve) => {
          try {
            read(resolve);
          } catch {
            resolve('');
          }
        });
  if (hasExited(child)) return;
  sendTo(child, pid && table ? descendants(pid, table) : [], signal);
}

/** `signalCommand`, reading the process table synchronously: for shutdown. */
export function signalCommandNow(
  child: ChildProcess,
  signal: NodeJS.Signals,
): void {
  if (hasExited(child)) return;
  const pid = child.pid;
  sendTo(child, pid ? descendants(pid, processTableNow()) : [], signal);
}

/**
 * Why a command couldn't start when its working directory is gone: node
 * reports that as ENOENT, as it does a missing executable, and it must not
 * read as `delta` not being installed.
 */
export function cwdMissing(cwd: string | undefined): DeltaError | undefined {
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
 * would otherwise reach pi's uncaughtException handler and exit pi. `read`
 * reads the process table for its signals.
 */
export function spawnLineChild(
  binary: string,
  args: string[],
  cwd: string | undefined,
  withStdin: boolean,
  handlers: LineHandlers,
  read: ProcessTableReader = readProcessTable,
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
      running: () => false,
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
    if (sync) signalTree(signal, processTableNow());
    else read((table) => signalTree(signal, table));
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
    running,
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
