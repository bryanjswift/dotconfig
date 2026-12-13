// When the session's controller (`session.ts`) may connect again: the time
// before which nothing starts a connection by itself, the timer that tries
// again by itself after a failure that can pass, and the count of failed
// tries that makes each wait longer than the last (S6.2).
//
// The controller changes these only through the operations here, each
// named for what the session has decided: it may connect now, not before
// a time, not until the user asks, or it tries again by itself later.
// `maybeConnect` reads the time; a connection started any other way
// doesn't. Rules about the connection that read nothing else stay in
// `connection.ts`; this holds a timer.

import {backoff, type SenderTiming} from './sender.ts';
import type {Timing} from './session-types.ts';

/** What the schedule needs from the session's controller. */
export interface ReconnectHost {
  /** The session's clock (`SessionOptions.now`). */
  now(): number;
  /**
   * The timing `backoff` reads, and `reconnectMaxMs`, the longest wait
   * between tries.
   */
  timing: SenderTiming & Pick<Timing, 'reconnectMaxMs'>;
  /** Shutdown has begun or ended (`closing || stopped`): no retry is armed. */
  halted(): boolean;
  /** A retry's wait has ended. The session runs `maybeConnect`, guarded. */
  due(): void;
  /** The `retry connect` entry of the diagnostic log. */
  logRetry(delayMs: number, attempt: number): void;
}

export class ReconnectSchedule {
  /**
   * The earliest time `maybeConnect` may start a connection: 0 means any
   * time, Infinity means only when the user asks.
   */
  at = 0;
  /**
   * The try to reconnect armed by `retryLater`. Cleared by `resumed` and
   * `cancel` without forgetting the handle, so a handle here doesn't mean
   * a try is still to come.
   */
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Tries to reconnect since the connection was last stable. */
  failures = 0;

  private readonly host: ReconnectHost;

  constructor(host: ReconnectHost) {
    this.host = host;
  }

  /** The earliest time `maybeConnect` may start a connection (`at`). */
  get nextConnectAt(): number {
    return this.at;
  }

  /** Any trigger may start a connection: an earlier time no longer applies. */
  mayConnectNow(): void {
    this.at = 0;
  }

  /**
   * Nothing tries by itself; a new trigger may connect from `waitMs` from
   * now. A try already armed stays armed.
   */
  notBefore(waitMs: number): void {
    this.at = this.host.now() + waitMs;
  }

  /**
   * Only `/delta resume`, or `/delta share` without a thread, connects
   * again. A try already armed stays armed.
   */
  untilAsked(): void {
    this.at = Number.POSITIVE_INFINITY;
  }

  /**
   * Counts a failed try, then tries to connect again after a wait that
   * grows with each try, up to `reconnectMaxMs`, until a connection has
   * stayed up for `stableMs` (`stable`) or the user runs /delta resume.
   * Not before that wait: records journalled meanwhile don't bring it
   * forward (`maybeConnect`). Unref'd, so it never keeps pi from exiting,
   * and cleared at shutdown. Once shutdown has begun the failure is still
   * counted, and nothing is armed.
   */
  retryLater(): void {
    this.failures++;
    const delayMs = backoff(this.failures, {
      ...this.host.timing,
      retryMaxMs: this.host.timing.reconnectMaxMs,
    });
    if (this.host.halted()) return;
    this.at = this.host.now() + delayMs;
    this.host.logRetry(delayMs, this.failures);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.at = 0;
      this.host.due();
    }, delayMs);
    this.timer.unref?.();
  }

  /** A watch stayed up `stableMs`: the next wait starts from the shortest. */
  stable(): void {
    this.failures = 0;
  }

  /**
   * `/delta resume`: the session may connect now, the count starts over,
   * and a try that was armed is called off.
   */
  resumed(): void {
    this.at = 0;
    this.failures = 0;
    clearTimeout(this.timer);
  }

  /** Shutdown: a try that was armed is called off. */
  cancel(): void {
    clearTimeout(this.timer);
  }
}
