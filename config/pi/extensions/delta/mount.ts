// Mounts the session's Git checkout into the thread so file changes sync.
//
// A checkout is bound to the first worktree mounted on it, permanently. So
// every start asks `worktree list` which worktree the directory is bound to
// and prefers that one over a saved reference; only when there is none does
// it use the saved one, or create a worktree. It attaches that worktree to
// the thread (detaching a different one this thread has from the same
// repository), then keeps `worktree mount --existing-checkout` running. The
// reference is saved as the binding only once a mount with it has reported
// ready. A worktree created here but not yet mounted is remembered apart, as
// a candidate, so that a start after pi exited too early tries it before
// creating another; the candidate is dropped once a mount is ready, or when
// it can't be attached.
//
// Two sessions starting together in an unbound checkout can both create a
// worktree; the second mount is then refused as bound elsewhere. That start
// recovers once: it lists again, adopts the bound worktree, detaches its own
// from the thread, attaches the bound one and mounts it.
//
// A child counts as stable once it has stayed up for `stableMs`; only then is
// its failure count reset, so one that reports ready and exits at once still
// runs out of retries. A mount that doesn't become ready in time is killed
// (SIGKILL if SIGTERM doesn't do it) and counted as a failure. Any failure
// leaves a conversation-only thread and a reason for status.
//
// Stopping starts no further `worktree` command. One already under way gets
// a short time to end by itself and is then told to stop as a long-lived
// child is (SIGTERM, then SIGKILL after the grace). Stopping waits for it to
// exit only within a limit, so a start that follows overlaps it only when
// it could not be stopped in that time.

import type {CliResult, DeltaCli, DeltaError, OneShotStop} from './cli.ts';
import {attachConflictReference, isBoundElsewhere} from './delta-output.ts';
import type {CheckoutInfo} from './git.ts';
import {type LineChild, raceTimeout, stopChild} from './processes.ts';

export type MountState =
  | 'off'
  | 'starting'
  | 'mounted'
  | 'failed'
  | 'unavailable';

export interface MountTiming {
  retryBaseMs: number;
  retryMaxMs: number;
  maxConsecutiveFailures: number;
  mountReadyTimeoutMs: number;
  killGraceMs: number;
  stableMs: number;
}

export interface WorktreeBinding {
  get(): {reference: string; attachedTo: string[]} | undefined;
  set(binding: {reference: string; attachedTo: string[]}): void;
  /** A worktree created here that no mount has reported ready on yet. */
  candidate(): string | undefined;
  setCandidate(reference: string | undefined): void;
}

export interface MountOptions {
  cli: DeltaCli;
  checkout: CheckoutInfo;
  organization: string | undefined;
  binding: WorktreeBinding;
  timing: MountTiming;
  onChange(): void;
  /** A mount child started (with its reference) or ended. */
  onPid(pid: number | undefined, reference: string | undefined): void;
  /** The worktree was attached to the thread (`attached`). */
  onAttached?(): void;
}

function describe(error: DeltaError): string {
  return error.message || error.code;
}

/** The worktree UUID, without a `#t=` timeline. */
function worktreeId(reference: string): string {
  return reference.split('#')[0] ?? reference;
}

export class MountManager {
  state: MountState = 'off';
  reason: string | undefined;
  /**
   * Failed with errors that can pass by themselves (retryable ones, or the
   * mount exiting), once its own retries were used up: a later start may
   * work.
   */
  mayPass = false;
  /** The worktree this start attached to the thread, once it has. */
  attached: string | undefined;
  private child: LineChild | undefined;
  private childReference: string | undefined;
  private stopped = false;
  private failures = 0;
  private recovered = false;
  /** Cleared by `stop`. */
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Unref'd, and cleared by `stop` and when the child exits. */
  private stableTimer: ReturnType<typeof setTimeout> | undefined;
  private threadId: string | undefined;
  /** One-shot `worktree` commands under way, which `stop` waits for. */
  private readonly running = new Set<Promise<unknown>>();
  /** Aborted by `stop` to stop the commands under way (`OneShotStop`). */
  private readonly abort = new AbortController();
  /** All of `stop`'s work, once begun: every call waits for the same. */
  private stopping: Promise<void> | undefined;
  /** `stop`'s wait for commands to end by themselves, while it lasts. */
  private waiting: {until: number; timer: Timer; end: () => void} | undefined;
  private readonly options: MountOptions;

  constructor(options: MountOptions) {
    this.options = options;
  }

  get reference(): string | undefined {
    return this.childReference ?? this.options.binding.get()?.reference;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** SIGTERM to the child and what it started, at once; for `process` exit. */
  killNow(): void {
    this.child?.killNow('SIGTERM');
  }

  /** The running mount child, for the state file. */
  get childInfo(): {pid: number; reference: string} | undefined {
    const pid = this.child?.alive() ? this.child.pid : undefined;
    return pid && this.childReference
      ? {pid, reference: this.childReference}
      : undefined;
  }

  private set(state: MountState, reason?: string, mayPass = false): void {
    this.state = state;
    this.reason = reason;
    this.mayPass = state === 'failed' && mayPass;
    this.options.onChange();
  }

  /** Finds, attaches and mounts. Never throws; failures land in `state`. */
  async start(threadId: string): Promise<void> {
    if (this.stopped) return;
    this.threadId = threadId;
    const {checkout, cli} = this.options;
    if (!checkout.mountable || !checkout.root) {
      this.set('unavailable', checkout.reason ?? 'not a Git checkout');
      return;
    }
    this.set('starting');
    this.recovered = false;
    const root = checkout.root;

    const list = await this.oneShot((stop) => cli.worktreeList(stop));
    if (this.stopped) return;
    const saved = this.options.binding.get();
    let reference: string | undefined;
    if (list.ok) {
      reference = list.value.find((w) =>
        w.directories.includes(root),
      )?.reference;
    } else if (list.error.retryable || !saved) {
      this.fail(list.error);
      return;
    }
    reference ??= saved?.reference;
    const candidate = reference ? undefined : this.options.binding.candidate();
    if (!reference && candidate) reference = candidate;
    if (!reference) {
      reference = await this.create(root);
      if (!reference) return;
    }
    await this.attachAndMount(reference, threadId, root, candidate);
  }

  /** Creates a worktree and remembers it as the candidate. */
  private async create(root: string): Promise<string | undefined> {
    const {cli, organization} = this.options;
    const created = await this.oneShot((stop) =>
      cli.worktreeCreate(root, organization, stop),
    );
    if (this.stopped) return undefined;
    if (!created.ok) {
      this.fail(created.error);
      return undefined;
    }
    this.options.binding.setCandidate(created.value.reference);
    return created.value.reference;
  }

  /**
   * Attaches `reference` to the thread, then mounts it. When `reference` is
   * the candidate from an earlier start and can't be attached, it is dropped
   * and a new worktree created instead.
   */
  private async attachAndMount(
    reference: string,
    threadId: string,
    root: string,
    candidate?: string,
  ): Promise<void> {
    // A `stop` since the await that led here.
    if (this.stopped) return;
    const {cli} = this.options;
    const saved = this.options.binding.get();
    if (
      saved &&
      worktreeId(saved.reference) !== worktreeId(reference) &&
      saved.attachedTo.includes(threadId)
    ) {
      // A thread takes one worktree per repository.
      await this.oneShot((stop) =>
        cli.worktreeDetach(saved.reference, threadId, stop),
      );
      if (this.stopped) return;
    }
    let attached = await this.oneShot((stop) =>
      cli.worktreeAttach(reference, threadId, stop),
    );
    if (this.stopped) return;
    if (!attached.ok) {
      const other = attachConflictReference(attached.error);
      if (other && worktreeId(other) !== worktreeId(reference)) {
        await this.oneShot((stop) => cli.worktreeDetach(other, threadId, stop));
        if (this.stopped) return;
        attached = await this.oneShot((stop) =>
          cli.worktreeAttach(reference, threadId, stop),
        );
        if (this.stopped) return;
      }
    }
    if (!attached.ok) {
      if (candidate === reference && !attached.error.retryable) {
        this.options.binding.setCandidate(undefined);
        const fresh = await this.create(root);
        if (fresh) await this.attachAndMount(fresh, threadId, root);
        return;
      }
      this.fail(attached.error);
      return;
    }
    this.attached = attached.value.reference || reference;
    this.options.onAttached?.();
    this.spawn(this.attached, threadId, root);
  }

  /** The checkout turned out to be bound to another worktree: adopt it, once. */
  private async recover(
    losing: string,
    threadId: string,
    root: string,
    error: DeltaError,
  ): Promise<void> {
    this.recovered = true;
    this.set('starting', 'adopting the worktree this checkout is bound to');
    const {cli} = this.options;
    const list = await this.oneShot((stop) => cli.worktreeList(stop));
    if (this.stopped) return;
    const bound = list.ok
      ? list.value.find((w) => w.directories.includes(root))?.reference
      : undefined;
    if (!bound || worktreeId(bound) === worktreeId(losing)) {
      this.set('failed', describe(error));
      return;
    }
    const candidate = this.options.binding.candidate();
    if (candidate && worktreeId(candidate) === worktreeId(losing)) {
      this.options.binding.setCandidate(undefined);
    }
    await this.oneShot((stop) => cli.worktreeDetach(losing, threadId, stop));
    if (this.stopped) return;
    await this.attachAndMount(bound, threadId, root);
  }

  private fail(error: DeltaError): void {
    if (this.stopped) return;
    if (
      error.retryable &&
      this.failures < this.options.timing.maxConsecutiveFailures
    ) {
      this.failures++;
      this.set('starting', `retrying: ${describe(error)}`);
      this.retry();
      return;
    }
    this.set('failed', describe(error), error.retryable);
  }

  private retry(): void {
    if (this.stopped) return;
    const {retryBaseMs, retryMaxMs} = this.options.timing;
    const delay = Math.min(
      retryMaxMs,
      retryBaseMs * 2 ** Math.max(0, this.failures - 1),
    );
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.threadId && !this.stopped) {
        this.start(this.threadId).catch((err) =>
          this.set('failed', String(err)),
        );
      }
    }, delay);
  }

  private spawn(reference: string, threadId: string, root: string): void {
    let ready = false;
    let lastError: DeltaError | undefined;
    const {timing} = this.options;
    // Cleared at ready and when the child exits; `stop` kills the child
    // (SIGKILL if need be), so it never outlives the mount.
    const readyTimer = setTimeout(() => {
      if (ready) return;
      lastError = {
        code: 'mount_timeout',
        message: 'delta worktree mount did not become ready',
        retryable: true,
      };
      stopChild(child, timing.killGraceMs).catch(() => {});
    }, timing.mountReadyTimeoutMs);
    const child = this.options.cli.spawnMount(reference, root, {
      onJson: (value) => {
        const v = value as Record<string, unknown> | undefined;
        if (
          v &&
          typeof v === 'object' &&
          v.error &&
          typeof v.error === 'object'
        ) {
          const e = v.error as Record<string, unknown>;
          lastError = {
            code: typeof e.code === 'string' ? e.code : 'unknown',
            message: typeof e.message === 'string' ? e.message : 'mount failed',
            retryable: e.retryable === true,
          };
          return;
        }
        if (v?.operation === 'mounted' && !ready) {
          ready = true;
          clearTimeout(readyTimer);
          if (this.stopped) return;
          this.saveBinding(reference, threadId);
          clearTimeout(this.stableTimer);
          this.stableTimer = setTimeout(() => {
            if (this.child === child) this.failures = 0;
          }, timing.stableMs);
          this.stableTimer.unref?.();
          this.set('mounted');
        }
      },
      onExit: (exit) => {
        clearTimeout(readyTimer);
        clearTimeout(this.stableTimer);
        if (this.child === child) {
          this.child = undefined;
          this.childReference = undefined;
        }
        this.options.onPid(undefined, undefined);
        if (this.stopped) return;
        const error = exit.error ?? lastError;
        if (error && !ready && isBoundElsewhere(error) && !this.recovered) {
          this.recover(reference, threadId, root, error).catch((err) =>
            this.set('failed', String(err)),
          );
          return;
        }
        if (error && !error.retryable) {
          this.set('failed', describe(error));
          return;
        }
        this.failures++;
        if (this.failures > timing.maxConsecutiveFailures) {
          this.set(
            'failed',
            error ? describe(error) : 'delta worktree mount keeps exiting',
            true,
          );
          return;
        }
        this.set(
          'starting',
          ready
            ? 'mount exited; restarting'
            : `retrying: ${error ? describe(error) : 'mount exited'}`,
        );
        this.retry();
      },
    });
    this.child = child;
    this.childReference = reference;
    this.options.onPid(child.pid, reference);
  }

  private saveBinding(reference: string, threadId: string): void {
    const saved = this.options.binding.get();
    const attachedTo =
      saved && worktreeId(saved.reference) === worktreeId(reference)
        ? saved.attachedTo.filter((t) => t !== threadId)
        : [];
    this.options.binding.set({
      reference,
      attachedTo: [...attachedTo, threadId],
    });
    this.options.binding.setCandidate(undefined);
  }

  /**
   * Runs a one-shot command that `stop` waits for and then stops. Once
   * stopped, it runs none: a `stop` between an await and the command after
   * it would not otherwise see that command.
   */
  private oneShot<T>(
    run: (stop: OneShotStop) => Promise<CliResult<T>>,
  ): Promise<CliResult<T>> {
    if (this.stopped) return Promise.resolve({ok: false, error: STOPPED});
    const command = run({
      signal: this.abort.signal,
      graceMs: this.options.timing.killGraceMs,
    });
    this.running.add(command);
    const done = () => this.running.delete(command);
    command.then(done, done);
    return command;
  }

  /**
   * Starts no further `worktree` command and stops the mount child
   * (`stopChild`), which stays listed (`childInfo`, `killNow`) for as long
   * as it is alive. A one-shot `worktree` command under way gets `waitMs`
   * (by default the kill grace) to end by itself; then the CLI is asked to
   * stop it with whatever it started (`OneShotStop`: SIGTERM, then SIGKILL
   * after the kill grace). A later call waits for the same, ending the wait
   * for the command sooner if its `waitMs` says so.
   *
   * Once it has asked, it waits for the command's result for at most the
   * kill grace + `LOOKUP_MS` + `REAP_MS`: the grace, the CLI's read of the
   * process table before a signal, and the exit being reported. So it
   * resolves about `waitMs` + that after it was called, or after
   * `stopChild`'s own limit if that is longer, whether or not anything has
   * exited. A caller may then assume only that the manager starts no
   * further `worktree` command, and that it has asked for the command and
   * the mount child to be stopped. Usually both have exited. They may not
   * have: the limits are timers, and stopping is an attempt (a signal can
   * be sent late or fail, a process can outlive it, and what a wrapper
   * script started can be missed).
   */
  async stop(waitMs = this.options.timing.killGraceMs): Promise<void> {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.stableTimer);
    if (this.stopping) this.endWaitWithin(waitMs);
    else this.stopping = this.stopAll(waitMs);
    await this.stopping;
    if (this.state === 'mounted' || this.state === 'starting') {
      this.state = 'off';
      this.reason = undefined;
    }
  }

  private async stopAll(waitMs: number): Promise<void> {
    const child = stopChild(this.child, this.options.timing.killGraceMs);
    const commands = Promise.allSettled(this.running);
    await new Promise<void>((resolve) => {
      const end = () => {
        clearTimeout(this.waiting?.timer);
        this.waiting = undefined;
        resolve();
      };
      this.waiting = {until: Date.now() + waitMs, timer: undefined, end};
      this.endWaitWithin(waitMs);
      commands.then(end);
    });
    this.abort.abort();
    const {killGraceMs} = this.options.timing;
    const killed = killGraceMs + LOOKUP_MS + REAP_MS;
    await Promise.all([child, raceTimeout(commands, killed, undefined)]);
  }

  /** Ends `stop`'s wait for the commands `ms` from now, if that is sooner. */
  private endWaitWithin(ms: number): void {
    const waiting = this.waiting;
    if (!waiting) return;
    const until = Date.now() + Math.max(0, ms);
    if (waiting.timer !== undefined && until >= waiting.until) return;
    clearTimeout(waiting.timer);
    waiting.until = until;
    waiting.timer = setTimeout(waiting.end, until - Date.now());
  }
}

/** How long `killTree` may take to read the process table before a kill. */
const LOOKUP_MS = 2000;
/** How long a command gets to be reaped once killed, as `stopChild` gives. */
const REAP_MS = 500;

const STOPPED: DeltaError = {
  code: 'stopped',
  message: 'stopped: file sync is stopping',
  retryable: false,
};

type Timer = ReturnType<typeof setTimeout> | undefined;
