// Housekeeping across sessions: stopping processes a killed pi left behind,
// finding a session's leftover subagents, and deleting old journals.

import {execFile} from 'node:child_process';
import {existsSync, readdirSync, readFileSync, rmSync, statSync} from 'node:fs';
import path from 'node:path';
import {writeFileAtomic} from './files.ts';
import {
  acquireLockFile,
  type IsAlive,
  type LockOps,
  type LockResult,
  PS_ENV,
  pidAlive,
  processStartTime,
  readLockPid,
  releaseLockFile,
} from './lock.ts';
import {descendants, processCommands, sleep} from './processes.ts';
import {
  type ChildRecord,
  type ChildThreadState,
  journalBase,
  type PersistedState,
  safeId,
} from './store.ts';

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
 * How the children of dead owners that `stopOrphans` was given ended: how
 * many it was given (`found`); how many had already exited or had this
 * process's PID (`exited`), had a command line that didn't match the binary
 * now configured and the child's recorded kind and target (`notDelta`), or
 * couldn't be checked (`unknown`); and of the rest, how many were seen gone
 * after SIGTERM was tried (`stopped`), only after SIGKILL was tried
 * (`killed`), or not while it waited (`running`). When shutdown ends it
 * early, every count but `found` covers only the children it got to. What a
 * child started itself (a wrapper script's `delta`) isn't counted.
 */
export interface OrphanEnds {
  found: number;
  exited: number;
  notDelta: number;
  unknown: number;
  stopped: number;
  killed: number;
  running: number;
}

/** No children found yet. */
export function noOrphans(): OrphanEnds {
  const n = {found: 0, exited: 0, notDelta: 0, unknown: 0};
  return {...n, stopped: 0, killed: 0, running: 0};
}

/**
 * Stops recorded children of dead owners. Returns the PIDs signalled, the
 * PIDs verified gone (exited, stopped here, or reused by another program),
 * and how each ended, also added to `ended` when given. A child whose
 * command line can't be read is neither killed nor gone.
 */
export async function stopOrphans(
  children: readonly ChildRecord[],
  selfPid: number,
  binary: string,
  ops: ProcessOps,
  signal?: AbortSignal,
  ended: OrphanEnds = noOrphans(),
): Promise<{killed: number[]; gone: Set<number>; ended: OrphanEnds}> {
  const killed: number[] = [];
  const gone = new Set<number>();
  ended.found += children.length;
  for (const child of children) {
    if (signal?.aborted) break;
    if (child.pid === selfPid || !ops.isAlive(child.pid)) {
      gone.add(child.pid);
      ended.exited++;
      continue;
    }
    const command = await ops.commandLine(child.pid);
    if (command === undefined) {
      ended.unknown++;
      continue; // can't verify
    }
    if (!isDeltaChild(command, binary, child)) {
      gone.add(child.pid);
      ended.notDelta++;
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
    let by: 'stopped' | 'killed' = 'stopped';
    if (!stopped && !signal?.aborted) {
      ops.kill(child.pid, 'SIGKILL');
      stopped = await waitGone(child.pid, ops, 500, signal);
      by = 'killed';
    }
    // Signalled and not seen gone, also when shutdown ended the wait.
    ended[stopped ? by : 'running']++;
    if (!stopped && signal?.aborted) break;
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
  return {killed, gone, ended};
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
 * be taken. How each child ended is added to `ended`.
 */
export async function cleanupOrphans(
  dir: string,
  skipSessionId: string,
  selfPid: number,
  binary: string,
  ops: ProcessOps,
  signal?: AbortSignal,
  ended: OrphanEnds = noOrphans(),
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
    const result = await stopOrphans(
      candidates,
      selfPid,
      binary,
      ops,
      signal,
      ended,
    );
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
      /^(.+)\.(json|lock|rejected\.jsonl|diagnostics(?:\.1)?\.jsonl)$/.exec(
        name,
      )?.[1];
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
