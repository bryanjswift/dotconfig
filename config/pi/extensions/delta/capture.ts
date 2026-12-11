// Tells Delta when each tool call runs, so `delta blame` can say which call
// changed which lines: `delta thread capture start` before the tool and
// `capture stop` after it. Delta attributes only the edits made in a mounted
// checkout while a capture is running, so pi has to wait for `start` before it
// runs the tool. That wait is capped (`captureStartTimeoutMs`); at the cap the
// command is killed and the tool runs anyway. `stop` is never waited for,
// except when something has to end every capture: a teardown or shutdown.
//
// Delta lets a `stop` run before its `start`, and the pair then captures what
// was edited in between. So a call's `stop` runs only once its `start` command
// has exited, and not at all when Delta refused the start. After a `start`
// that was killed, Delta may or may not have the capture, and `stop` runs to
// make sure none is left open.
//
// Each tool call has its own capture; pi runs several at once. After
// `captureMaxFailures` failures or timeouts in a row, nothing more is
// captured, with one notice. A start that succeeds doesn't reset the count,
// only a whole capture (start and stop) does, so a `stop` that always fails
// counts too. A `delta` that can't be run, or has no `thread capture`, turns
// capture off at once and quietly.
//
// A `stop` that fails or is killed may leave the capture open, and Delta
// would then credit the call with later edits. It is kept and run again,
// with the time the call really ended, whenever every capture is ended (at
// the end of a run, a teardown or shutdown) and when the session connects
// again (`retryOwed`), until it succeeds. The user is told once; until then
// `/delta status` says so. Delta ends pi's captures when pi exits.

import type {CliResult, DeltaCli, DeltaError} from './cli.ts';
import {raceTimeout} from './processes.ts';

/**
 * Tools whose calls aren't captured: pi's built-in ones that can't write
 * files. Everything else can, including other extensions' and MCP tools.
 */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'grep',
  'find',
  'ls',
]);

/** The thread and producer a capture belongs to. */
export interface CaptureTarget {
  threadId: string;
  externalId: string;
}

export interface CaptureTiming {
  /** How long a tool call waits for `capture start`. */
  captureStartTimeoutMs: number;
  /** How long `capture stop` may run before it is killed. */
  captureStopTimeoutMs: number;
  /** Failures or timeouts in a row that turn capture off. */
  captureMaxFailures: number;
}

/** Whether edits are being attributed, for `/delta status`. */
export type Attribution =
  | {state: 'on'}
  | {state: 'off_by_setting'}
  /** No mounted checkout to attribute edits in, for whatever reason. */
  | {state: 'not_mounted'}
  /** `delta` can't be run, or has no `thread capture`. */
  | {state: 'unsupported'}
  | {state: 'turned_off'; reason: string}
  /**
   * Delta hasn't been told that a tool call ended, so edits made now may be
   * credited to it; `turnedOff` says why attribution was turned off since,
   * when it was.
   */
  | {state: 'stop_pending'; calls: number; turnedOff?: string};

export interface EditCaptureOptions {
  cli: Pick<DeltaCli, 'captureStart' | 'captureStop'>;
  /** The `attributeEdits` setting. */
  enabled: boolean;
  /** pi's process: Delta ends its captures when it exits. */
  ownerPid: number;
  timing: CaptureTiming;
  /** Where a call starting now is captured; undefined when it can't be. */
  target(): CaptureTarget | undefined;
  /** Capture gave up after errors. Called at most once. */
  onTurnedOff(message: string): void;
  /** A `stop` failed and is kept to be run again. */
  onStopOwed(message: string): void;
  now(): number;
}

/** Whether a `start` left a capture open: yes, no, or it can't be told. */
type Started = 'yes' | 'no' | 'unknown';

interface Capture {
  call: CaptureTarget & {toolCallId: string};
  started: Promise<Started>;
  /** Set once the call has ended and its `stop` is under way. */
  ending?: Promise<void>;
}

export class EditCapture {
  /** By tool call ID, until that call's `stop` has exited. */
  private readonly captures = new Map<string, Capture>();
  private readonly options: EditCaptureOptions;
  /** By tool call ID: `stop`s that failed, with when their call ended. */
  private readonly owed = new Map<
    string,
    {call: Capture['call']; endedAt: number}
  >();
  private retrying: Promise<void> | undefined;
  /** Asked again while a run was under way: it runs once more after it. */
  private retryAgain = false;
  private failures = 0;
  private off: Attribution | undefined;
  private closed = false;

  constructor(options: EditCaptureOptions) {
    this.options = options;
  }

  /**
   * Whether a call of `toolName` would be captured, given somewhere to
   * capture it: attribution is on and the tool can write files.
   */
  wouldCapture(toolName: string): boolean {
    return (
      this.options.enabled &&
      !this.off &&
      !this.closed &&
      !READ_ONLY_TOOLS.has(toolName)
    );
  }

  /**
   * Starts capturing a tool call. Returns undefined when the call isn't
   * captured, so there is nothing to wait for; otherwise a promise that
   * resolves, and never rejects, once the capture is running, has failed, or
   * has used up `captureStartTimeoutMs` (or `waitMs`, when that is less: the
   * command goes on, and the call is captured from when it succeeds).
   */
  start(
    toolCallId: string,
    toolName: string,
    waitMs?: number,
  ): Promise<void> | undefined {
    const {timing} = this.options;
    if (!this.wouldCapture(toolName) || this.captures.has(toolCallId)) {
      return undefined;
    }
    const target = this.options.target();
    if (!target) return undefined;
    const call = {...target, toolCallId};
    const started = this.runStart(call);
    this.captures.set(toolCallId, {call, started});
    // A rejection would block the tool, so none gets out.
    const done = () => undefined;
    const wait = Math.min(timing.captureStartTimeoutMs, waitMs ?? Infinity);
    return raceTimeout(started, wait, undefined).then(done, done);
  }

  /** The tool call ended, however it ended. Does nothing if not captured. */
  stop(toolCallId: string): void {
    const capture = this.captures.get(toolCallId);
    if (capture) void this.end(capture);
  }

  /**
   * Ends every capture, runs the `stop`s that failed before again, and
   * resolves once no capture command is running. Takes at most the start
   * timeout and twice the stop timeout.
   */
  async endAll(): Promise<void> {
    await Promise.all([...this.captures.values()].map((c) => this.end(c)));
    await this.retryOwed();
  }

  /**
   * Runs each `stop` that failed again, with the time its call ended; one
   * that succeeds is done with. Resolves, never rejects, within the stop
   * timeout. Asked while a run is under way, it runs again once that one
   * ends (the connection may have come back meanwhile, or another `stop`
   * failed), and resolves after that; except once closed, when shutdown
   * mustn't wait longer.
   */
  retryOwed(): Promise<void> {
    if (this.retrying) {
      if (!this.closed) this.retryAgain = true;
      return this.retrying;
    }
    if (this.owed.size === 0) return Promise.resolve();
    this.retrying = (async () => {
      await this.retryOnce();
      while (this.retryAgain && !this.closed && this.owed.size > 0) {
        this.retryAgain = false;
        await this.retryOnce();
      }
      this.retryAgain = false;
      this.retrying = undefined;
    })();
    return this.retrying;
  }

  /** One run of every owed `stop`; resolves, never rejects. */
  private retryOnce(): Promise<void> {
    if (this.owed.size === 0) return Promise.resolve();
    return Promise.all(
      [...this.owed].map(async ([id, {call, endedAt}]) => {
        const result = await this.run(() =>
          this.options.cli.captureStop({
            ...call,
            endedAt,
            timeoutMs: this.options.timing.captureStopTimeoutMs,
          }),
        );
        if (result.ok || !owedAfter(result.error)) this.owed.delete(id);
      }),
    ).then(
      () => undefined,
      () => undefined,
    );
  }

  /** `endAll`, and nothing is captured from now on. For shutdown. */
  close(): Promise<void> {
    this.closed = true;
    return this.endAll();
  }

  attribution(mounted: boolean): Attribution {
    if (!this.options.enabled) return {state: 'off_by_setting'};
    if (this.owed.size > 0) {
      const off = this.off;
      return off?.state === 'turned_off'
        ? {state: 'stop_pending', calls: this.owed.size, turnedOff: off.reason}
        : {state: 'stop_pending', calls: this.owed.size};
    }
    if (this.off) return this.off;
    return {state: mounted ? 'on' : 'not_mounted'};
  }

  private end(capture: Capture): Promise<void> {
    capture.ending ??= this.runStop(capture, this.options.now()).finally(() => {
      this.captures.delete(capture.call.toolCallId);
    });
    return capture.ending;
  }

  private async runStart(call: Capture['call']): Promise<Started> {
    const result = await this.run(() =>
      this.options.cli.captureStart({
        ...call,
        ownerPid: this.options.ownerPid,
        timeoutMs: this.options.timing.captureStartTimeoutMs,
      }),
    );
    if (result.ok) return 'yes';
    this.failed(result.error);
    const killed =
      result.error.code === 'timeout' || result.error.code === 'stopped';
    return killed ? 'unknown' : 'no';
  }

  private async runStop(capture: Capture, endedAt: number): Promise<void> {
    const started = await capture.started;
    if (started === 'no') return;
    const result = await this.run(() =>
      this.options.cli.captureStop({
        ...capture.call,
        endedAt,
        timeoutMs: this.options.timing.captureStopTimeoutMs,
      }),
    );
    if (!result.ok && owedAfter(result.error)) {
      this.owed.set(capture.call.toolCallId, {call: capture.call, endedAt});
      try {
        this.options.onStopOwed(
          `Delta: Delta couldn't be told that a tool call ended (${result.error.message}), so edits made from now on may be credited to it in \`delta blame\`. pi tells it again when the session reconnects; Delta also ends the call's capture when pi exits.`,
        );
      } catch {
        // nowhere to report it
      }
    }
    // After a killed start this only tidies up, and says nothing either way
    // about whether capture works.
    if (started !== 'yes') return;
    if (result.ok) this.failures = 0;
    else this.failed(result.error);
  }

  private async run(
    command: () => Promise<CliResult<void>>,
  ): Promise<CliResult<void>> {
    try {
      return await command();
    } catch (err) {
      return {
        ok: false,
        error: {code: 'failed', message: String(err), retryable: false},
      };
    }
  }

  private failed(error: DeltaError): void {
    if (this.off || this.closed || error.code === 'stopped') return;
    if (error.code === 'not_installed' || error.code === 'unknown_command') {
      this.off = {state: 'unsupported'};
      return;
    }
    this.failures++;
    if (this.failures < this.options.timing.captureMaxFailures) return;
    this.off = {state: 'turned_off', reason: error.message};
    try {
      this.options.onTurnedOff(
        `Delta: file edits are no longer attributed to tool calls in this session, because \`delta thread capture\` failed ${this.failures} times in a row (${error.message}). The conversation and files still sync.`,
      );
    } catch {
      // nowhere to report it
    }
  }
}

/**
 * Whether a failed `stop` may have left its capture open and is worth
 * running again: not when `delta` can't run it at all, nor when pi is
 * exiting (Delta ends the captures then).
 */
function owedAfter(error: DeltaError): boolean {
  return (
    error.code !== 'not_installed' &&
    error.code !== 'unknown_command' &&
    error.code !== 'stopped'
  );
}
