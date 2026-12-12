// Starting processes, and stopping them together with whatever they started.
// Only processes this extension started may be stopped (SPEC.md S13.3,
// L15.19). The timer helpers, `raceTimeout` and `sleep`, are here too.
//
// To find what a process started, a signal first reads the process table
// (`Lookup`). Each such read is a step with a limit of its own: a signal
// waits for the read at most `LOOKUP_MS`, and is then sent to the process
// alone. The signals to one process that wait for a read share its reads:
// one asked for while a read for that process is under way waits for that
// read, from whichever stop either comes, a one-shot command's time limit
// included. The signals sent at once, at exit (`killNow`) and when the CLI
// closes (`signalCommandNow`), each read the table for themselves, also
// while a read for the same process is under way. A read the reader has
// given up on has ended for the signals, though its `ps` may not have
// exited yet (`readProcessTable`).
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
   * only while its command line is the one it had then. Resolves once the
   * signal has been sent, to the child alone when the read of the process
   * table gives no whole table within `LOOKUP_MS`, or isn't to be sent
   * because they have exited.
   */
  kill(signal?: NodeJS.Signals): Promise<void>;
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

// What `ps` lists: each process's ID and its parent's, and with `commands`
// also its command line.
const psArgs = (commands: boolean) => [
  '-A',
  '-o',
  commands ? 'pid=,ppid=,command=' : 'pid=,ppid=',
];

/** The most output a read of the process table takes in. */
const MAX_TABLE = 16 * 1024 * 1024;

/**
 * How long a signal waits for the read of the process table that finds what
 * its process started. Past it the signal goes to the process alone: a stop
 * can't wait on a `ps` that hangs, nor end before the SIGKILL it asked for
 * has been sent. `ps` normally takes some tens of milliseconds.
 */
export const LOOKUP_MS = 2000;

/**
 * How long a process gets to be reaped once it has been sent SIGKILL, and how
 * much longer than `LOOKUP_MS` a read of the process table is waited for.
 */
export const REAP_MS = 500;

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
 * Reads the process table, as `ps -A -o pid=,ppid=` prints it, or with
 * `commands` as `ps -A -o pid=,ppid=,command=` does, and calls `done` once
 * with it, or with '' where there is no whole table: rows from a `ps` that
 * didn't finish aren't used, since a cut last row can read as another
 * process's ID. The one the extension uses is `readProcessTable`; a test
 * can give the CLI another.
 */
export type ProcessTableReader = (
  done: (table: string) => void,
  commands: boolean,
) => void;

/**
 * Runs `fn` after three turns of Node's event loop. A timer that comes due
 * while pi is held up runs in the timers phase, before the poll phase that
 * reads the output that arrived meanwhile; Node reports a child's end once
 * the child has exited and its output pipes have closed, which takes
 * further turns. Each `setImmediate` runs after a poll phase, so this gives
 * output that has already arrived, and the end of a child that has already
 * exited, a chance to be handled first. It doesn't make that certain. What
 * it queues can run up to three turns after whatever waited on it has gone
 * on, a stop or shutdown included, so `fn` must be harmless then.
 */
export function afterDue(fn: () => void): void {
  setImmediate(() => setImmediate(() => setImmediate(fn)));
}

/**
 * Runs `ps`, and calls `done` with what it printed once it has exited
 * successfully and its output has closed, or with '' once it has ended any
 * other way. At `LOOKUP_MS` + `REAP_MS`, after `afterDue`, it gives up on a
 * `ps` that hasn't ended: it kills it, stops reading from it and lets go of
 * it, so that it no longer keeps pi running, and calls `done` with ''. It
 * lets go of it in the same way before calling `done` with '' when Node
 * reports an error while `ps` still runs. A `ps` given up on may not have
 * exited yet.
 */
export const readProcessTable: ProcessTableReader = (done, commands) => {
  let ended = false;
  let guard: ReturnType<typeof setTimeout> | undefined;
  const end = (table: string) => {
    if (ended) return;
    ended = true;
    clearTimeout(guard);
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
    const ps = execFile(
      'ps',
      psArgs(commands),
      {maxBuffer: MAX_TABLE},
      (err, stdout) => {
        // An error can be reported while `ps` still runs, as when killing
        // it at the output limit fails.
        if (err && ps.exitCode === null && ps.signalCode === null) letGo(ps);
        end(err ? '' : String(stdout));
      },
    );
    guard = setTimeout(
      () =>
        afterDue(() => {
          if (ended) return;
          letGo(ps);
          end('');
        }),
      LOOKUP_MS + REAP_MS,
    );
  } catch {
    end('');
  }
};

/**
 * Kills `ps`, stops reading from it and lets go of it, so that it no longer
 * keeps pi running. Each step is tried whatever the one before did.
 */
function letGo(ps: ChildProcess): void {
  const steps = [
    () => ps.kill('SIGKILL'),
    () => ps.unref(),
    () => ps.stdout?.destroy(),
    () => ps.stderr?.destroy(),
  ];
  for (const step of steps) {
    try {
      step();
    } catch {
      // given up on anyway
    }
  }
}

/**
 * The process table read synchronously, as `readProcessTable` reads it, or
 * '' where there is no whole table; for exit.
 */
function processTableNow(commands: boolean): string {
  if (process.platform === 'win32') return '';
  try {
    return execFileSync('ps', psArgs(commands), {
      encoding: 'utf8',
      timeout: LOOKUP_MS,
      maxBuffer: MAX_TABLE,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return ''; // only the process, then
  }
}

/**
 * The reads of the process table that one process's signals wait for
 * (`signalCommand`, `LineChild.kill`), whichever stop asks for them. At
 * most one is under way: a signal asked for while it is waits for the same
 * read. A signal waits for a read `LOOKUP_MS` at most, and after
 * `afterDue` gets no table (`undefined`) if the read hasn't ended; it gets
 * none either from a read that gave no whole table. Until a read that
 * missed its limit has ended, a signal asked for gets no table at once
 * rather than a read of its own. A read has ended once the
 * reader has called back, which `readProcessTable` does also when it gives
 * up on a `ps` that may still be running: the next read can then run
 * beside that `ps`. With `commands` each read lists command lines too.
 */
export class Lookup {
  private readonly read: ProcessTableReader;
  private readonly commands: boolean;
  private readonly limitMs: number;
  private current: Promise<string | undefined> | undefined;

  /** `limitMs` stands in for `LOOKUP_MS` where a test gives it. */
  constructor(read: ProcessTableReader, commands: boolean, limitMs?: number) {
    this.read = read;
    this.commands = commands;
    this.limitMs = limitMs ?? LOOKUP_MS;
  }

  table(): Promise<string | undefined> {
    if (this.current) return this.current;
    const read = new Promise<string>((resolve) => {
      try {
        this.read(resolve, this.commands);
      } catch {
        resolve('');
      }
    });
    const step = new Promise<string | undefined>((resolve) => {
      const limit = setTimeout(
        () => afterDue(() => resolve(undefined)),
        this.limitMs,
      );
      void read.then((table) => {
        clearTimeout(limit);
        resolve(table || undefined);
      });
    });
    this.current = step;
    void read.then(() => {
      if (this.current === step) this.current = undefined;
    });
    return step;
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
 * itself with it. Those are found with `lookup` before any is signalled,
 * since a process whose parent died is no longer found under it. Nothing is
 * signalled once the command is known to have exited, whether before the
 * read or by the time it returns, since its PID may be another process's by
 * then. When the read misses `LOOKUP_MS`, or `ps` can't run, the command
 * alone is signalled. Resolves once the signal has been sent or isn't to be.
 */
export async function signalCommand(
  child: ChildProcess,
  signal: NodeJS.Signals,
  lookup: Lookup,
): Promise<void> {
  if (hasExited(child)) return;
  const pid = child.pid;
  const table = pid === undefined ? '' : await lookup.table();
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
  sendTo(child, pid ? descendants(pid, processTableNow(false)) : [], signal);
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
      kill: () => Promise.resolve(),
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
  const lookup = new Lookup(read, true);
  // Whether to read the table: not without `ps` (the child is signalled
  // alone here), nor once the child has exited and nothing it started is
  // left to check.
  const needsTable = (signal: NodeJS.Signals): boolean => {
    if (proc.pid === undefined || process.platform === 'win32') {
      try {
        if (!done) proc.kill(signal);
      } catch {
        // gone
      }
      return false;
    }
    return running() || started.size > 0;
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
    async kill(signal: NodeJS.Signals = 'SIGTERM') {
      if (!needsTable(signal)) return;
      const table = await lookup.table();
      if (table !== undefined) {
        signalTree(signal, table);
        return;
      }
      // No whole table in time: the child alone, while its PID is its own;
      // what it was found to have started stays remembered.
      try {
        if (running()) proc.kill(signal);
      } catch {
        // gone
      }
    },
    killNow(signal: NodeJS.Signals) {
      if (!needsTable(signal)) return;
      const table = processTableNow(true);
      if (table) {
        signalTree(signal, table);
        return;
      }
      // No whole table: the child alone, while its PID is its own.
      try {
        if (running()) proc.kill(signal);
      } catch {
        // gone
      }
    },
    alive: () => !done,
    running,
    startedAlive: () => [...started.keys()].some(pidExists),
    exited,
  };
}

/**
 * SIGTERM to the child and what it started, then SIGKILL to whatever of
 * them hasn't exited `graceMs` after the stop began. It waits for each
 * signal to be sent (`LineChild.kill`), so it doesn't end before the
 * SIGKILL it asks for has been. It ends within `stopChildMs(graceMs)`.
 */
export async function stopChild(
  child: LineChild | undefined,
  graceMs: number,
): Promise<void> {
  if (!child?.alive()) return;
  const deadline = Date.now() + graceMs;
  const termed = raceTimeout(
    child.exited.then(() => true),
    graceMs,
    false,
  );
  await child.kill('SIGTERM');
  const exited = await termed;
  if (!exited && child.alive()) {
    await child.kill('SIGKILL');
    await raceTimeout(child.exited, REAP_MS, undefined);
  }
  // A wrapper script may exit at once and leave its `delta` stopping.
  while (child.startedAlive() && Date.now() < deadline) {
    await sleep(POLL_MS);
  }
  if (child.startedAlive()) {
    await child.kill('SIGKILL');
    const until = Date.now() + REAP_MS;
    while (child.startedAlive() && Date.now() < until) await sleep(POLL_MS);
  }
}

/** How often `stopChild` looks whether what a child started has exited. */
const POLL_MS = 25;

/**
 * The longest `stopChild(child, graceMs)` takes, with timers firing on
 * time and turns of the event loop taking no time: SIGTERM's read of the
 * process table, which the grace runs beside; SIGKILL's read, and
 * `REAP_MS` for the child to be reaped; a second SIGKILL, asked for while
 * something a read found under the child still runs, with its read and
 * `REAP_MS`; and one polling interval. Each read is a step of `LOOKUP_MS`
 * at most. Coming near this takes reads that each take nearly their whole
 * step, and something found under the child, by a read that gave a table in
 * this stop or an earlier one, still running at the end: the last read can
 * take its whole step and give none while that keeps the final poll going.
 * SIGKILL's read is one of its own only when SIGTERM's has ended by then,
 * which for one that missed its limit can be as late as `REAP_MS` after it,
 * when `readProcessTable` gives up on it. The second SIGKILL goes to the
 * child itself only while the child still runs.
 */
export function stopChildMs(graceMs: number): number {
  return Math.max(graceMs, LOOKUP_MS) + 2 * LOOKUP_MS + 2 * REAP_MS + POLL_MS;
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
