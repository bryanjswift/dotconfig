// When the session's controller (`session.ts`) may connect again: the time
// before which `maybeConnect` queues no connection, the timer that asks it
// for one after a failure that can pass, and the count of failed tries
// that makes each wait longer than the last, up to a longest wait (S6.2).
//
// A trigger, below, is anything that asks `maybeConnect` for a connection.
// `maybeConnect` reads the time before it queues one, and has other
// reasons to decline. A connection already queued, or started any other
// way (`/delta share` without a thread, `/delta pause` sending what is
// queued), isn't held back by the time.
//
// The controller changes these only through the operations here, each
// named for what the session has decided: triggers may connect now; not
// before a time, with nothing asking by itself; not until the user asks;
// new triggers wait a time while a try already armed stays armed; or the
// timer asks again later. `notBefore` and `untilAsked` call off a try an
// earlier failure armed; `mayConnectNow` and `triggersWait` leave it. An
// armed try, when its wait ends, sets the time to zero and asks
// `maybeConnect` once. Rules about the connection that read nothing else
// stay in `connection.ts`; this holds a timer.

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
   * The time before which `maybeConnect` queues no connection: 0 means
   * there is none, Infinity means not until an operation here replaces it.
   */
  at = 0;
  /**
   * The try to reconnect armed by `retryLater`. `notBefore` and
   * `untilAsked` call it off and forget the handle; `mayConnectNow` and
   * `triggersWait` leave it; `resumed` and `cancel` clear it without
   * forgetting the handle, so a handle here doesn't mean a try is still to
   * come.
   */
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Calls of `retryLater` since `stable` or `resumed` set this to zero. */
  failures = 0;

  private readonly host: ReconnectHost;

  constructor(host: ReconnectHost) {
    this.host = host;
  }

  /** The time before which `maybeConnect` queues no connection (`at`). */
  get nextConnectAt(): number {
    return this.at;
  }

  /**
   * The time no longer holds a trigger back. A try already armed stays
   * armed: the connection that follows can end in an error that sets no
   * time, and the armed try is then all that asks again without a new
   * trigger.
   */
  mayConnectNow(): void {
    this.at = 0;
  }

  /**
   * The time holds triggers back for `waitMs` from now, and nothing asks
   * by itself. A try an earlier failure armed is called off, so it can't
   * undo this when its wait ends.
   */
  notBefore(waitMs: number): void {
    this.at = this.host.now() + waitMs;
    this.callOff();
  }

  /**
   * The time holds triggers back for `waitMs` from now, and a try already
   * armed stays armed; when its wait ends it sets the time to zero, which
   * can be sooner. For a failure that isn't known to need the user, such
   * as `delta` being missing while it is replaced: the armed try is then
   * all that asks again without a new trigger.
   */
  triggersWait(waitMs: number): void {
    this.at = this.host.now() + waitMs;
  }

  /**
   * The time holds every trigger back until another operation here
   * replaces it; `/delta resume` and `/delta share` without a thread are
   * how the user asks for that. A try an earlier failure armed is called
   * off, so it can't undo this when its wait ends.
   */
  untilAsked(): void {
    this.at = Number.POSITIVE_INFINITY;
    this.callOff();
  }

  /**
   * Counts a failed try, then arms a timer that asks `maybeConnect` once
   * after a wait, in place of a try armed before. The wait grows with the
   * count, up to `reconnectMaxMs`; the count starts over when a connection
   * has stayed up for `stableMs` (`stable`) or the user runs /delta resume
   * (`resumed`). The time is set to the end of the wait, so records
   * journalled meanwhile don't bring the try forward. The timer is
   * unref'd, so it never keeps pi from exiting, and is cleared at shutdown
   * (`cancel`). Once shutdown has begun the failure is still counted, and
   * nothing is armed.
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

  /** Clears the armed try and forgets it. */
  private callOff(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
