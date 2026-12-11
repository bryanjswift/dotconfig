// The session lock: which pi process owns a session.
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

import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {
  linkSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {ensureDir} from './files.ts';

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

export const PS_ENV = {...process.env, LC_ALL: 'C'};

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

export function readLockPid(file: string): number | undefined {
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
