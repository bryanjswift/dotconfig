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

import {
  type CliResult,
  type DeltaCli,
  type DeltaError,
  raceTimeout,
} from './cli.ts';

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
  | {state: 'turned_off'; reason: string};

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
  private failures = 0;
  private off: Attribution | undefined;
  private closed = false;

  constructor(options: EditCaptureOptions) {
    this.options = options;
  }

  /**
   * Starts capturing a tool call. Returns undefined when the call isn't
   * captured, so there is nothing to wait for; otherwise a promise that
   * resolves, and never rejects, once the capture is running, has failed, or
   * has used up `captureStartTimeoutMs`.
   */
  start(toolCallId: string, toolName: string): Promise<void> | undefined {
    const {enabled, timing} = this.options;
    if (!enabled || this.off || this.closed) return undefined;
    if (READ_ONLY_TOOLS.has(toolName) || this.captures.has(toolCallId)) {
      return undefined;
    }
    const target = this.options.target();
    if (!target) return undefined;
    const call = {...target, toolCallId};
    const started = this.runStart(call);
    this.captures.set(toolCallId, {call, started});
    // A rejection would block the tool, so none gets out.
    const done = () => undefined;
    return raceTimeout(started, timing.captureStartTimeoutMs, undefined).then(
      done,
      done,
    );
  }

  /** The tool call ended, however it ended. Does nothing if not captured. */
  stop(toolCallId: string): void {
    const capture = this.captures.get(toolCallId);
    if (capture) void this.end(capture);
  }

  /**
   * Ends every capture, and resolves once no capture command is running. Takes
   * at most the two timeouts.
   */
  async endAll(): Promise<void> {
    await Promise.all([...this.captures.values()].map((c) => this.end(c)));
  }

  /** `endAll`, and nothing is captured from now on. For shutdown. */
  close(): Promise<void> {
    this.closed = true;
    return this.endAll();
  }

  attribution(mounted: boolean): Attribution {
    if (!this.options.enabled) return {state: 'off_by_setting'};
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
