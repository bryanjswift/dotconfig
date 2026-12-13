// The types the session's controller (`session.ts`) is used through: what it
// needs from pi, what it reports, its options and timings, and the tool
// events it is given. `session.ts` exports each of them again, so code that
// uses the controller imports them from there.

import type {Attribution} from './capture.ts';
import type {DeltaCli} from './cli.ts';
import type {DeltaConfig, ModeResolution} from './config.ts';
import type {ConnectionState} from './connection.ts';
import type {EventSink} from './diagnostics.ts';
import type {CheckoutInfo} from './git.ts';
import type {ProcessOps} from './housekeeping.ts';
import type {ContextBatch} from './inbox.ts';
import type {MountState} from './mount.ts';
import type {ChildOptions} from './role-subagent.ts';

/** What the controller needs from pi. Every call is guarded. */
export interface Host {
  notify(message: string, level: 'info' | 'warning' | 'error'): void;
  /** Footer indicator; `undefined` clears it. */
  setStatus(text: string | undefined): void;
  isIdle(): boolean;
  abort(): void;
  /**
   * Adds other participants' activity to the agent's context without
   * starting a turn: `append` while idle, `steer` while a run is active.
   * The message must be a custom message of type `CONTEXT_MESSAGE_TYPE`
   * with `details.batchId` set, so its `message_end` can be recognised.
   */
  sendContext(batch: ContextBatch, delivery: 'append' | 'steer'): void;
}

export interface StatusError {
  message: string;
  fix?: string;
  /** What failed may pass by itself, as when Delta can't be reached. */
  retryable?: boolean;
  /** Delta's or the system's code for it, for the diagnostic log. */
  code?: string;
}

/** Subagents' child threads, for `/delta status`. */
export type SubagentStatus =
  | {state: 'off_by_setting'}
  /** Recording them never started, for `problem` when there is one. */
  | {state: 'unavailable'; problem?: StatusError}
  /** None seen yet, and the subagents package wasn't found, which is a guess. */
  | {state: 'no_package'}
  | {
      state: 'on';
      /** Subagents' threads that exist, of those recorded since it started. */
      recorded: number;
      /** Subagents still running or still sending, with a thread or about to. */
      recording: number;
      /** Subagents whose thread Delta couldn't create when last tried. */
      failed: number;
      /** Their records, waiting for their threads. */
      waiting: number;
    };

export interface StatusSnapshot {
  enabled: true;
  /** The repository's setting (or why there is none), for new sessions. */
  mode: ModeResolution['mode'] | undefined;
  modeReason: string | undefined;
  /**
   * The setting says manual (or is invalid), but this session keeps syncing
   * because it already has a thread and is not paused.
   */
  continuing: boolean;
  connection: ConnectionState;
  error: StatusError | undefined;
  threadId: string | undefined;
  externalId: string;
  generation: number;
  url: string | undefined;
  visibility: string | undefined;
  /** Who the user chose, by command, should see threads this session makes. */
  visibilityChoice?: 'private' | 'organization';
  /** The visibility a thread creation under way asked for. */
  creating?: 'private' | 'organization';
  upload: string | undefined;
  access: string | undefined;
  queued: number;
  /**
   * Some queued records start a turn, and wait until nobody else is running
   * one in the thread, or until a run starts in pi (S6.6).
   */
  waitingForTurn: boolean;
  mount: {
    state: MountState;
    reason: string | undefined;
    reference: string | undefined;
  };
  /** In a Git checkout with a remote, so the session's files can sync. */
  hasCheckout: boolean;
  /** Whether file edits are attributed to the tool calls that make them. */
  attribution: Attribution;
  subagents: SubagentStatus;
  paused: boolean;
  pausePending: boolean;
  openTurn: {sequence: number; superseded: boolean} | undefined;
  ownedElsewhere: boolean;
  ownerPid: number | undefined;
  /** A subagent's session opened on its own: never recorded from here. */
  subagentSession: boolean;
  remoteActivity: DeltaConfig['remoteActivity'];
  pendingRemoteItems: number;
}

export type ShareTarget =
  | {kind: 'organization'}
  | {kind: 'private'}
  | {kind: 'emails'; emails: string[]};

export interface ActionResult {
  ok: boolean;
  message: string;
  url?: string;
  visibility?: string;
  /** The command's parsed output, for shapes not yet observed. */
  details?: unknown;
}

export interface Timing {
  retryBaseMs: number;
  retryMaxMs: number;
  maxConsecutiveFailures: number;
  killGraceMs: number;
  watchReadyTimeoutMs: number;
  mountReadyTimeoutMs: number;
  quietMs: number;
  /** From the `shutdownFlushMs` setting unless given here. */
  shutdownFlushMs: number;
  /**
   * How long exit waits, within `shutdownFlushMs`, for the watch's first
   * report of the thread's state, for records waiting for nobody else to be
   * running a turn. Counted once, from when exit starts waiting.
   */
  shutdownStateWaitMs: number;
  pauseDrainMs: number;
  /**
   * How long a session waits, after an error that needs the user, before
   * a new record tries to connect again.
   */
  reconnectDelayMs: number;
  /**
   * The longest wait between tries to reconnect while Delta can't be
   * reached; the wait grows from `retryBaseMs` up to this.
   */
  reconnectMaxMs: number;
  oneShotAttempts: number;
  saveDelayMs: number;
  /** A watch or mount up this long counts as stable: its failures reset. */
  stableMs: number;
  /** How long `/delta share` waits for the thread's link to exist. */
  shareLinkWaitMs: number;
  /** How long making a thread private waits for its first upload. */
  uploadWaitMs: number;
  /** How long a tool call waits for `thread capture start`. */
  captureStartTimeoutMs: number;
  /** How long `thread capture stop` may run before it is killed. */
  captureStopTimeoutMs: number;
  /** Capture failures or timeouts in a row that turn it off. */
  captureMaxFailures: number;
  /**
   * How long a subagent's tool call waits for the subagent's thread to
   * connect, when it is connecting, so that the call's edits can be captured.
   */
  childConnectWaitMs: number;
}

export const DEFAULT_TIMING: Timing = {
  retryBaseMs: 500,
  retryMaxMs: 30_000,
  maxConsecutiveFailures: 6,
  killGraceMs: 1000,
  watchReadyTimeoutMs: 30_000,
  mountReadyTimeoutMs: 60_000,
  quietMs: 1500,
  shutdownFlushMs: 15_000,
  shutdownStateWaitMs: 2000,
  pauseDrainMs: 5000,
  reconnectDelayMs: 30_000,
  reconnectMaxMs: 60_000,
  oneShotAttempts: 3,
  saveDelayMs: 500,
  stableMs: 30_000,
  shareLinkWaitMs: 5000,
  uploadWaitMs: 10_000,
  captureStartTimeoutMs: 1000,
  captureStopTimeoutMs: 3000,
  captureMaxFailures: 3,
  childConnectWaitMs: 5000,
};

export interface SessionOptions {
  config: DeltaConfig;
  sessionId: string;
  /** Undefined for ephemeral (`--no-session`) sessions, which stay inert. */
  sessionFile: string | undefined;
  cwd: string;
  host: Host;
  cli?: DeltaCli;
  sessionName?: string;
  /** Problems found while loading config, reported once. */
  warnings?: readonly string[];
  pid?: number;
  timing?: Partial<Timing>;
  detectCheckout?: (cwd: string) => Promise<CheckoutInfo>;
  processOps?: ProcessOps;
  now?: () => number;
  /** Where shutdown reports records it couldn't send. Never stdout. */
  stderr?: (line: string) => void;
  /** Set for a subagent's controller (`role-subagent.ts`). */
  child?: ChildOptions;
  /**
   * Where the subagents package keeps its subagents' session files
   * (`subagentSessionsDir`): a session whose file is there is a subagent's.
   */
  subagentSessionsDir?: string;
  /** Also given the diagnostic log's entries: pi's `pi.events`. */
  events?: EventSink;
}

export interface ToolCallEvent {
  toolCallId: string;
  toolName: string;
  parentToolCallId?: string;
}

export interface ToolStartEvent {
  toolCallId: string;
  toolName: string;
  args: unknown;
  parentToolCallId?: string;
}

export interface ToolEndEvent {
  toolCallId: string;
  toolName?: string;
  result: unknown;
  isError: boolean;
  parentToolCallId?: string;
}
