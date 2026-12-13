// The long-lived `thread append` child. Records are written one per line
// (never a blank line) with stdin held open; each receipt is matched to its
// record by `sequence`. Any rejected line prints an error object and ends the
// process, so the sender restarts it and resends from the first
// unacknowledged record. What to do about a rejection is the controller's
// call, through the hooks.

import type {DeltaCli, DeltaError} from './cli.ts';
import type {ChildExit, LineChild} from './processes.ts';
import {raceTimeout, stopChild} from './processes.ts';

export interface Receipt {
  sequence: number;
  disposition: 'recorded' | 'duplicate' | 'fenced' | string;
  turnSequence: number | null;
}

/** Where the sender reads records from: the journal's unacknowledged part. */
export interface RecordSource {
  /** Highest acknowledged sequence. */
  ackedThrough(): number;
  /** The line for a sequence, if it is unacknowledged and may be sent now. */
  get(sequence: number): string | undefined;
  /**
   * Called before records through `sequence` are written to the child.
   * Returning false holds them back.
   */
  markSent(sequence: number): boolean;
  /**
   * A child has started and nothing is written to it yet. It is given
   * everything from the first unacknowledged record on, including what an
   * earlier child was handed and never answered.
   */
  starting?(): void;
}

export interface SenderHooks {
  onReceipt(receipt: Receipt): void;
  /** A non-retryable rejection of `sequence`. Return whether to restart. */
  onRejected(sequence: number, error: DeltaError): 'restart' | 'stop';
  onSequenceGap(error: DeltaError): void;
  /**
   * Gave up: too many consecutive failures (retryable when each was), or
   * `delta` cannot run.
   */
  onFatal(error: DeltaError): void;
  /** A child started or ended (and with it, maybe, `unreachable`). */
  onPid(pid: number | undefined): void;
  /**
   * The sender has stopped by itself: no child and no restart scheduled,
   * after any of the hooks above. Not called after `stop()`.
   */
  onHalted(): void;
  /**
   * A restart of `thread append` waits `delayMs`, after `attempt` failures
   * in a row. Not called for a restart without a wait.
   */
  onRetry?(delayMs: number, attempt: number): void;
}

export interface SenderTiming {
  retryBaseMs: number;
  retryMaxMs: number;
  maxConsecutiveFailures: number;
  killGraceMs: number;
}

export function backoff(failures: number, timing: SenderTiming): number {
  return Math.min(
    timing.retryMaxMs,
    timing.retryBaseMs * 2 ** Math.max(0, failures - 1),
  );
}

export function parseReceipt(value: unknown): Receipt | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (v.operation !== 'appended' || typeof v.sequence !== 'number') {
    return undefined;
  }
  return {
    sequence: v.sequence,
    disposition:
      typeof v.disposition === 'string'
        ? v.disposition
        : v.duplicate === true
          ? 'duplicate'
          : 'recorded',
    turnSequence: typeof v.turn_sequence === 'number' ? v.turn_sequence : null,
  };
}

export class Sender {
  private readonly cli: DeltaCli;
  /** The thread in the child's arguments. */
  readonly threadId: string;
  private readonly externalId: string;
  private readonly source: RecordSource;
  private readonly hooks: SenderHooks;
  private readonly timing: SenderTiming;
  private child: LineChild | undefined;
  private lastWritten = 0;
  private lastError: DeltaError | undefined;
  private failures = 0;
  /**
   * A child exited by itself without a rejection, and Delta hasn't answered
   * since: it may be out of reach.
   */
  private down = false;
  /** Cleared by `stop`. */
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  /** Ends `down` for a child that has nothing to send; cleared when it exits. */
  private settleTimer: ReturnType<typeof setTimeout> | undefined;
  private stopping = false;
  /** `stop`'s work, once begun. */
  private stopped: Promise<void> | undefined;

  constructor(options: {
    cli: DeltaCli;
    threadId: string;
    externalId: string;
    source: RecordSource;
    hooks: SenderHooks;
    timing: SenderTiming;
  }) {
    this.cli = options.cli;
    this.threadId = options.threadId;
    this.externalId = options.externalId;
    this.source = options.source;
    this.hooks = options.hooks;
    this.timing = options.timing;
  }

  get running(): boolean {
    return this.child?.alive() ?? false;
  }

  /** Until the child's output has closed: see `runningPid`. */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** The child's PID while it hasn't exited, for the state file. */
  get runningPid(): number | undefined {
    return this.child?.running() ? this.child.pid : undefined;
  }

  /** SIGTERM to the child and what it started, at once; for `process` exit. */
  killNow(): void {
    this.child?.killNow('SIGTERM');
  }

  /** Whether it can send: a child running, or a restart scheduled. */
  get canSend(): boolean {
    return (
      !this.stopping &&
      (this.child?.alive() === true || this.restartTimer !== undefined)
    );
  }

  /** Consecutive exits without a receipt in between. */
  get consecutiveFailures(): number {
    return this.failures;
  }

  /**
   * Its last child exited by itself (Delta out of reach, or the process
   * ended), and no child has been answered since, nor stayed up with
   * nothing to send.
   */
  get unreachable(): boolean {
    return this.down;
  }

  start(): void {
    if (this.stopping || this.child) return;
    this.lastError = undefined;
    const child = this.cli.spawnAppend(this.threadId, this.externalId, {
      onJson: (value) => this.onJson(value),
      onExit: (exit) => this.onExit(child, exit),
    });
    this.child = child;
    this.hooks.onPid(child.pid);
    this.lastWritten = this.source.ackedThrough();
    this.source.starting?.();
    this.pump();
    // Nothing waits for an answer, so there is no receipt to judge this
    // child by: it counts as reaching Delta once it has stayed up a moment.
    if (this.down && this.lastWritten <= this.source.ackedThrough()) {
      this.settleTimer = setTimeout(() => {
        this.settleTimer = undefined;
        if (this.child !== child || !child.alive() || !this.down) return;
        this.down = false;
        this.hooks.onPid(child.pid);
      }, this.timing.retryBaseMs);
      this.settleTimer.unref?.();
    }
  }

  /** Writes every journalled record not yet written to this child. */
  pump(): void {
    const child = this.child;
    if (!child?.alive()) return;
    this.lastWritten = Math.max(this.lastWritten, this.source.ackedThrough());
    const lines: string[] = [];
    for (;;) {
      const line = this.source.get(this.lastWritten + lines.length + 1);
      if (line === undefined) break;
      lines.push(line);
    }
    if (lines.length === 0) return;
    if (!this.source.markSent(this.lastWritten + lines.length)) return;
    child.write(lines.map((l) => `${l}\n`).join(''));
    this.lastWritten += lines.length;
  }

  private onJson(value: unknown): void {
    const v = value as {error?: unknown} | undefined;
    if (v && typeof v === 'object' && 'error' in v) {
      const e = v.error as Record<string, unknown> | undefined;
      this.lastError = {
        code: typeof e?.code === 'string' ? e.code : 'unknown',
        message: typeof e?.message === 'string' ? e.message : 'append failed',
        retryable: e?.retryable === true,
        retryAfterMs:
          typeof e?.retry_after_ms === 'number' ? e.retry_after_ms : undefined,
        reason: typeof e?.reason === 'string' ? e.reason : undefined,
      };
      return;
    }
    const receipt = parseReceipt(value);
    if (!receipt) return;
    this.failures = 0;
    this.down = false;
    this.hooks.onReceipt(receipt);
  }

  private onExit(child: LineChild, exit: ChildExit): void {
    if (this.child !== child) return;
    this.child = undefined;
    clearTimeout(this.settleTimer);
    this.settleTimer = undefined;
    if (this.stopping) {
      this.hooks.onPid(undefined);
      return;
    }
    try {
      this.afterExit(exit);
    } finally {
      // After `afterExit`, so `unreachable` already says how it ended.
      this.hooks.onPid(undefined);
      if (!this.canSend && !this.stopping) this.hooks.onHalted();
    }
  }

  private afterExit(exit: ChildExit): void {
    const error = exit.error ?? this.lastError;
    this.lastError = undefined;
    if (error?.code === 'spawn_failed' || error?.code === 'cwd_missing') {
      this.hooks.onFatal(error);
      return;
    }
    if (error?.code === 'sequence_gap') {
      this.hooks.onSequenceGap(error);
      return;
    }
    if (error && !error.retryable) {
      const sequence = this.source.ackedThrough() + 1;
      if (this.hooks.onRejected(sequence, error) === 'stop') return;
      this.failures++;
      if (this.failures > this.timing.maxConsecutiveFailures) {
        this.hooks.onFatal(error);
        return;
      }
      this.scheduleRestart(0);
      return;
    }
    this.failures++;
    this.down = true;
    if (this.failures > this.timing.maxConsecutiveFailures) {
      // Retryable: an append that keeps exiting by itself may work later.
      this.hooks.onFatal(
        error ?? {
          code: 'append_exited',
          message: `delta thread append keeps exiting (last: ${exit.code ?? exit.signal})`,
          retryable: true,
        },
      );
      return;
    }
    this.scheduleRestart(
      error?.retryAfterMs ?? backoff(this.failures, this.timing),
    );
  }

  private scheduleRestart(delayMs: number): void {
    if (this.stopping) return;
    if (delayMs > 0) this.hooks.onRetry?.(delayMs, this.failures);
    clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      try {
        this.start();
      } catch (err) {
        this.hooks.onFatal({
          code: 'append_start_failed',
          message: String(err),
          retryable: false,
        });
        if (!this.canSend && !this.stopping) this.hooks.onHalted();
      }
    }, delayMs);
  }

  /**
   * Closes stdin so the child exits after its last receipt; if it hasn't
   * within `graceMs`, `stopChild`. Every call waits for the stop the first
   * began. The child stays (`pid`, `killNow`) until it has exited, also
   * when it outlives the stop.
   */
  stop(graceMs = this.timing.killGraceMs): Promise<void> {
    this.halt();
    this.stopped ??= this.stopNow(graceMs);
    return this.stopped;
  }

  /**
   * `stopChild` now, without waiting for the child to finish reading: for
   * shutdown, which can no longer wait for a `stop` another step began. The
   * child stays as with `stop`.
   */
  stopAtOnce(graceMs = this.timing.killGraceMs): Promise<void> {
    this.halt();
    return stopChild(this.child, graceMs);
  }

  /** From now on nothing is started again, nor counted as reaching Delta. */
  private halt(): void {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    clearTimeout(this.settleTimer);
    this.settleTimer = undefined;
  }

  private async stopNow(graceMs: number): Promise<void> {
    const child = this.child;
    if (!child) return;
    child.endInput();
    const exited = await raceTimeout(
      child.exited.then(() => true),
      graceMs,
      false,
    );
    if (!exited) await stopChild(child, graceMs);
  }
}
