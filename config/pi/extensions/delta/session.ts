// The controller for one pi session: owns the turn state machine, the
// journal, the connection to Delta and the children, behind a small `Host`
// interface (what it needs from pi), so tests never need pi itself.
//
// Journal always, send when allowed: every recordable event is turned into a
// record, numbered synchronously and appended to the on-disk journal first,
// in every mode and while paused. A record reaches the sender only after its
// append succeeded; if the journal can't be written, sending stops. Sending
// is separate, gated by mode and pause state, and always drains the journal
// in order. Manual sharing, pause-and-resume, offline use and crash recovery
// are all "connect, then drain".
//
// A record Delta refuses as `fenced` wrote nothing. Unless someone took its
// turn over while this process ran it (then its late output stays out, as
// Delta intends), it is kept in the journal and recorded again in a new
// turn, in order and under new numbers, once everything handed before it has
// its receipt and nobody else is running a turn (`reopenEndedTurns`). The
// mark is written before the refusal is acknowledged; while it can't be,
// nothing after it is acknowledged either. Delta answers a resent record
// `duplicate` whether it stored or refused it, so agent output that was
// handed without a receipt, in a turn Delta has since ended, is marked too
// (`prepareSending`): recording it again is harmless where Delta has it. An
// update to a tool call Delta already has is refused in any later turn; one
// is dropped when a later record of its turn was recorded, which shows the
// turn was still running (`resolveKnownCalls`). Whether nobody else is
// running a turn is taken only from a watch started after the last refusal.
// A turn Delta doesn't have also waits until nobody else is running one
// (`guardBacklog`): a backlog, and also a turn handed to a `thread append`
// that failed before answering, whenever a sender starts.
//
// A reply streams as partials: each thinking or text block is journalled
// and sent again whole, under the message ID its final record keeps, at most
// every `streamIntervalMs` (wider as it grows). A partial is made only when
// it can go out at once, and is never queued, never waited for at exit and
// never recorded again: its message's final record carries what it did.
// A block that streamed and that the finished message drops, leaves empty
// or turns into the other kind is removed then, by a record with its ID and
// no content; so is a message that streamed and never ended.
//
// A failure that can pass by itself (Delta out of reach, a child exiting, a
// retryable error) never needs the user: once the retries within a
// connection are used up, the session goes offline, stops everything, and
// tries to connect again after a wait that grows up to `reconnectMaxMs`,
// for as long as it runs (`goOffline`). From the first such failure the
// footer and /delta status say that it isn't connected (`shownConn`).
//
// Connecting, tearing down, pausing, resuming and switching to a new
// generation all run one at a time through a single queue (`serial`), so a
// resume issued while a pause is still tearing down runs after it. Once a
// pause takes effect, every record journalled is marked `held` in the
// journal itself, so the mark survives a restart and renumbering into a new
// generation; the sender refuses held records, and resume removes the marks.
// A pause that has to connect to send what came before it connects the
// thread, watch and sender, never the mount.
//
// Shutdown keeps the sender and the watch until nothing sendable is left
// unacknowledged (checked afresh each time round, since a replaced record or
// a new generation can add records), within `shutdownFlushMs`, giving up at
// once when waiting can't help (signed out, an error, offline, paused, or
// never shared). Only then does it stop the sender, then the watch and
// mount. Whatever is left is reported on stderr and sent when the session is
// resumed.
//
// The event methods (`onAgentStart`, `onMessageEnd`, ...) are synchronous and
// never wait on `delta`; everything that talks to Delta runs in the
// background, and every callback is guarded so nothing escapes into pi. The
// exception is `onToolCall`, which pi waits for before running a tool, so that
// Delta is capturing the tool's edits by then (`capture.ts`). Teardown and
// shutdown end every capture while the checkout is still mounted.

import {realpathSync} from 'node:fs';
import path from 'node:path';
import {type Attribution, type CaptureTarget, EditCapture} from './capture.ts';
import {
  type CliResult,
  createDeltaCli,
  type DeltaCli,
  type DeltaError,
  type ProducerInfo,
  type ProducerTurn,
  raceTimeout,
  sleep,
} from './cli.ts';
import {
  CONTRACT_VERSION,
  type DeltaConfig,
  externalIdFor,
  type ModeResolution,
  type RepoSettings,
  readRepoSettings,
  resolveMode,
  SUBAGENT_TOOL,
} from './config.ts';
import {type CheckoutInfo, detectCheckout} from './git.ts';
import {
  CONTEXT_MESSAGE_TYPE,
  type ContextBatch,
  type Delivery,
  Inbox,
} from './inbox.ts';
import {MountManager, type MountState} from './mount.ts';
import {
  type AcpUpdate,
  assistantBlocks,
  type DeltaRecord,
  deriveTitle,
  idleUpdate,
  isAgentOutput,
  isIdleRecord,
  isMessageUpdate,
  isRunningRecord,
  messageText,
  type PiMessage,
  type PiToolResult,
  renumberRecords,
  runningUpdate,
  STREAM_MAX_CHARS,
  streamedBlocks,
  streamInterval,
  titleUpdate,
  toolEndUpdate,
  toolStartUpdate,
  userMessageUpdate,
  withMessageId,
} from './records.ts';
import {backoff, type Receipt, Sender} from './sender.ts';
import {
  type ChildRecord,
  type ChildThreadState,
  cleanupOrphans,
  type ProcessOps,
  realProcessOps,
  removeStaleJournals,
  SessionStore,
  savedChildState,
  stopOrphans,
} from './store.ts';
import {ThreadWatch, type WatchEvent} from './watch.ts';

// ---------------------------------------------------------------------------
// Public types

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

export type ConnectionState =
  | 'starting'
  | 'manual'
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'offline'
  | 'paused'
  | 'signed_out'
  | 'incompatible'
  | 'error'
  /** The `delta` executable can't be run. Quiet: no notice, footer as if off. */
  | 'not_installed'
  | 'inactive'
  | 'stopped';

export interface StatusError {
  message: string;
  fix?: string;
}

/** Subagents' child threads, for `/delta status`. */
export type SubagentStatus =
  | {state: 'off_by_setting'}
  /** The subagents package isn't loaded, or recording them never started. */
  | {state: 'unavailable'}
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

/**
 * Makes the controller a subagent's: its conversation is a child thread of
 * `parent`'s thread. It never mounts, shows nothing, delivers nothing and
 * can't be paused or shared; see `subagents.ts`.
 */
export interface ChildOptions {
  parent: DeltaSession;
  /** The child thread's name, from the subagent's first prompt. */
  name: string;
  /** Works in the parent's checkout, so it shares the parent's worktree. */
  shared: boolean;
  /** Its run has settled and Delta has everything: it can be shut down. */
  onDrained(): void;
}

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
  /** Set for a subagent's controller. */
  child?: ChildOptions;
  /**
   * Where the subagents package keeps its subagents' session files
   * (`subagentSessionsDir`): a session whose file is there is a subagent's.
   */
  subagentSessionsDir?: string;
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

/** Re-exported: it lives with the lock in store.ts. */
export {realProcessOps};

/**
 * Starts the controller for a session, or returns undefined when the
 * extension must stay inert: disabled, or no session file (ephemeral).
 * A session owned by another live pi process gets an inactive controller
 * that only reports that.
 */
export function startDeltaSession(
  options: SessionOptions,
): DeltaSession | undefined {
  if (!options.config.enabled) return undefined;
  if (!options.sessionFile) return undefined;
  return new DeltaSession(options);
}

/**
 * Whether a session is a subagent's: its state says it was recorded as one
 * (`ChildThreadState`), or its file is where the subagents package keeps its
 * subagents' sessions. A subagent that was never recorded has no state, so
 * the state alone can't tell. pi's own forks also name a parent session in
 * their header, so the header doesn't count.
 */
function isSubagentSession(stateDir: string, options: SessionOptions): boolean {
  if (savedChildState(stateDir, options.sessionId)) return true;
  const dir = options.subagentSessionsDir;
  if (!dir || !options.sessionFile) return false;
  return isInside(realPath(dir), realPath(path.dirname(options.sessionFile)));
}

function realPath(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

function isInside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return (
    relative === '' ||
    (!relative.startsWith('..') && !path.isAbsolute(relative))
  );
}

/** Codes that are about the thread, not one record: never tombstone for these. */
const THREAD_LEVEL_CODES = new Set([
  'not_shared',
  'reload_required',
  'not_visible',
  'invalid_reference',
]);

/** Connection states in which waiting at shutdown can't help. */
const GIVE_UP_STATES = new Set<ConnectionState>([
  'signed_out',
  'incompatible',
  'error',
  'not_installed',
  'offline',
]);

const DAY_MS = 24 * 60 * 60 * 1000;

/** What a streamed block is shown as. */
type StreamKind = 'agent_message' | 'agent_thought';

/** What the footer can say. See `statusLine`. */
type FooterState =
  | 'synced'
  | 'conversationOnly'
  | 'syncedOrganization'
  | 'conversationOnlyOrganization'
  | 'connecting'
  | 'manual'
  | 'idle'
  | 'offline'
  | 'notInstalled'
  | 'elsewhere'
  | 'pausing'
  | 'paused'
  | 'signedOut'
  | 'incompatible'
  | 'error';

export const FOOTER_MARK = 'Δ';

/** The `footer: "symbol"` setting: one symbol, several states share one. */
const FOOTER_SYMBOL: Record<FooterState, string> = {
  synced: '●',
  conversationOnly: '◐',
  // Who can see the thread matters more than which half of it is syncing.
  syncedOrganization: '◉',
  conversationOnlyOrganization: '◉',
  connecting: '◌',
  manual: '○',
  idle: '○',
  offline: '○',
  notInstalled: '○',
  elsewhere: '○',
  pausing: '‖',
  paused: '‖',
  signedOut: '!',
  incompatible: '!',
  error: '!',
};

/** The `footer: "words"` setting. */
const FOOTER_WORDS: Record<FooterState, string> = {
  synced: 'synced',
  conversationOnly: 'synced, no file sync',
  syncedOrganization: 'synced (org)',
  conversationOnlyOrganization: 'synced, no file sync (org)',
  connecting: 'connecting',
  manual: 'not shared',
  idle: 'on',
  offline: 'offline',
  notInstalled: 'not installed',
  elsewhere: 'in use by another pi',
  pausing: 'pausing',
  paused: 'paused',
  signedOut: 'signed out',
  incompatible: 'update needed',
  error: 'error',
};

// ---------------------------------------------------------------------------

export class DeltaSession {
  private readonly config: DeltaConfig;
  private readonly timing: Timing;
  private readonly cli: DeltaCli;
  private readonly store: SessionStore;
  private readonly cwd: string;
  private readonly pid: number;
  private readonly ops: ProcessOps;
  private readonly inbox: Inbox;
  private readonly capture: EditCapture;
  private readonly nowFn: () => number;
  private readonly stderr: (line: string) => void;
  private host: Host | undefined;
  private readonly child: ChildOptions | undefined;
  /** Subagents' controllers, told when this thread or its worktree appears. */
  private readonly childListeners = new Set<() => void>();
  private subagentInfo: () => SubagentStatus;
  /**
   * Reports a problem with a subagent's thread under the one notice about
   * subagents (S11.6); a notice of its own until a recorder sets it.
   */
  private subagentProblem: ((message: string) => void) | undefined;
  /** A subagent's `worktree attach` is running. */
  private attaching = false;
  /** Delta refused this subagent's thread for good (`identity_mismatch`). */
  private refusedForGood = false;
  /** The last try to create this subagent's thread failed. */
  private childCreateFailed = false;
  /**
   * Threads of subagents that finished before this session's worktree was
   * attached: they get it once it is (`attachFinishedChildren`).
   */
  private readonly childAttaches = new Set<string>();
  /** Called once the connection is no longer being made. */
  private readonly connWaiters = new Set<() => void>();

  private readonly ownerPid: number | undefined;
  private inert: boolean;
  /** A subagent's session opened on its own (`isSubagentSession`). */
  private readonly subagentSession: boolean;
  /** Shutdown has stopped everything (or is forcing it). Set by `markStopped`. */
  private stopped = false;
  /** Aborted with `stopped`: ends every sleep, so none outlives shutdown. */
  private readonly halt = new AbortController();
  /** Shutdown has begun: still sending, no new background work. */
  private closing = false;

  private mode: ModeResolution | undefined;
  private checkout: CheckoutInfo | undefined;
  private settings: RepoSettings = {kind: 'absent'};
  private readonly modeReady: Promise<void>;
  private resolveModeReady: () => void = () => {};

  private conn: ConnectionState = 'starting';
  private error: StatusError | undefined;
  private upload: string | undefined;
  private access: string | undefined;
  private compatChecked = false;
  private nextConnectAt = 0;
  // Timers (see the note above `raceTimeout` in cli.ts): each is cleared at
  // shutdown, and all but `watchRestartTimer` (cleared by `teardownNow`) are
  // also unref'd, since firing late or never is harmless for them.
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private watchRestartTimer: ReturnType<typeof setTimeout> | undefined;
  private watchStableTimer: ReturnType<typeof setTimeout> | undefined;
  private mountRestartTimer: ReturnType<typeof setTimeout> | undefined;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private watchFailures = 0;
  /** Tries to reconnect since the connection was last stable. */
  private reconnectFailures = 0;
  /** Mounts started again since one was last ready. */
  private mountRestarts = 0;
  /**
   * The watch exited by itself and none has been ready since: Delta may be
   * out of reach, though the session is still connected.
   */
  private watchLost = false;
  /**
   * Delta couldn't be reached and hasn't been since: a try to reconnect is
   * shown as not connected, not as connecting.
   */
  private outage = false;
  private repairTried = false;
  /** What the current watch's `ready` said about this producer. */
  private readyProducer: ProducerInfo | undefined;

  /** Connection work, one operation at a time. */
  private opChain: Promise<void> = Promise.resolve();
  /** A connect from `maybeConnect` is queued or running. */
  private connectQueued = false;

  private sender: Sender | undefined;
  private watch: ThreadWatch | undefined;
  private mount: MountManager | undefined;
  private lastMount: {state: MountState; reason: string | undefined} = {
    state: 'off',
    reason: undefined,
  };

  private runActive = false;
  private pausePending = false;
  /** Pause is connecting to send what was journalled before it took effect. */
  private pauseDraining = false;
  /** The journal couldn't be written: nothing more is sent this process. */
  private journalBroken = false;
  /**
   * The last try to reach Delta found `delta` can't be run (S3.5): nothing
   * is said about what wasn't sent, and no subagent is recorded.
   */
  private deltaMissing = false;
  /** Turns whose rejected `idle` was replaced by a fresh one. */
  private readonly idleRetried = new Set<number>();
  /**
   * While set, records from this sequence on are not handed to `thread
   * append`: what was handed before it is waiting for its receipts, so that
   * everything Delta refused can be recorded again ahead of what follows.
   */
  private settleFrom: number | undefined;
  /** This producer's turn as Delta last reported it (watch `ready`, `producer.turn`). */
  private producerTurn: ProducerTurn | null = null;
  /** The current watch has reported that no turn is running in the thread. */
  private threadIdle = false;
  /** The current watch, not a stale one, has reported the thread's turn. */
  private threadSeen = false;
  /**
   * A watch whose view of the thread came before a refusal: its idle may
   * predate whatever turn caused the refusal, so it releases no guard, and
   * a new watch is started when a guard needs one (`refreshWatch`).
   */
  private staleWatch: ThreadWatch | undefined;
  /** The stale watch being replaced, so it is replaced once. */
  private replacingWatch: ThreadWatch | undefined;
  /**
   * Refused records whose `fenced` mark couldn't be written: nothing is
   * acknowledged from the first of them on until it is (`retryMarks`).
   */
  private readonly unmarked = new Set<number>();
  /** The highest sequence with a receipt from the current sender. */
  private receivedThrough = 0;
  private markRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private markFailures = 0;
  /**
   * Refused updates to tool calls outside this process's own run, by
   * sequence, with their turn: Delta also refuses an update to a call that
   * another turn stored, so whether one was refused for good is decided
   * once its turn's later records have receipts (`resolveKnownCalls`).
   */
  private readonly maybeKnown = new Map<number, number>();
  /** Per turn, the highest sequence Delta recorded in it, this process. */
  private readonly recordedIn = new Map<number, number>();
  /**
   * Records Delta answered `fenced`, this process: Delta certainly lacks
   * them. One marked for recording again and answered `duplicate` may be
   * stored or refused (`prepareSending`).
   */
  private readonly refusedSeen = new Set<number>();
  /** Stops the children an earlier, dead process left; connecting waits for it. */
  private ownOrphansStopped: Promise<void> = Promise.resolve();
  /**
   * The assistant message streaming now: the message ID given to each of its
   * blocks by a partial (its final record keeps it when it is of the same
   * kind), the kind and text last sent per block, when partials were last
   * considered and last sent, and whether it grew too long to stream.
   */
  private stream:
    | {
        ids: Map<number, string>;
        kinds: Map<number, StreamKind>;
        retired: Map<string, StreamKind>;
        sent: Map<number, string>;
        checkedAt: number;
        sentAt: number;
        off: boolean;
      }
    | undefined;
  private readonly announced = new Set<string>();
  private sessionName: string | undefined;
  private readonly notified = new Set<string>();
  private lastStatusLine: string | undefined | null = null;
  private ackWaiters: {done: () => boolean; resolve: (ok: boolean) => void}[] =
    [];

  /** Asks the parent's controller to look again (`onParentChanged`). */
  private readonly parentChanged = () =>
    this.guard(() => this.onParentChanged());

  private readonly exitBackstop = () => {
    // With whatever each started (a wrapper script's `delta`), listed with
    // `ps` only for a child still there.
    for (const part of [this.sender, this.watch, this.mount]) {
      try {
        part?.killNow();
      } catch {
        // exiting anyway
      }
    }
  };

  constructor(options: SessionOptions) {
    this.config = options.config;
    this.timing = {
      ...DEFAULT_TIMING,
      shutdownFlushMs: this.config.shutdownFlushMs,
      ...options.timing,
    };
    this.cwd = options.cwd;
    this.host = options.host;
    this.child = options.child;
    const recordSubagents = this.config.recordSubagents;
    this.subagentInfo = () =>
      recordSubagents ? {state: 'unavailable'} : {state: 'off_by_setting'};
    this.pid = options.pid ?? process.pid;
    this.ops = options.processOps ?? realProcessOps;
    this.nowFn = options.now ?? Date.now;
    this.stderr = options.stderr ?? ((line) => console.error(line));
    this.sessionName = options.sessionName || undefined;
    this.cli =
      options.cli ??
      createDeltaCli({
        binary: this.config.deltaBinary,
        source: this.config.source,
        acknowledge: this.config.acknowledge,
        participateName: this.config.participateName,
        // A subagent may work in a checkout of its own that pi removes when
        // it is cancelled, before its records are sent: its commands run
        // where its parent's do. Nothing of a subagent's needs its own.
        cwd: options.child ? options.child.parent.cwd : options.cwd,
      });
    this.store = new SessionStore(this.config.stateDir, options.sessionId);
    this.capture = new EditCapture({
      cli: this.cli,
      enabled: this.config.attributeEdits,
      ownerPid: this.pid,
      timing: this.timing,
      target: () => this.captureTarget(),
      onTurnedOff: (message) =>
        this.notifyOnce('capture-off', message, 'warning'),
      onStopOwed: (message) =>
        this.notifyOnce('capture-stop', message, 'warning'),
      now: this.nowFn,
    });
    this.modeReady = new Promise((resolve) => {
      this.resolveModeReady = resolve;
    });
    this.inbox = new Inbox({
      delivered: this.store.state.delivered,
      deliver: (batch) => this.deliverContext(batch),
      onChange: () => this.scheduleSave(),
      quietMs: this.timing.quietMs,
      now: this.nowFn,
    });

    for (const w of options.warnings ?? [])
      this.notifyOnce(w, `Delta: ${w}`, 'warning');

    // A subagent's session opened on its own. Its thread, if it has one, is
    // a child thread, which must not be recorded into as a top-level one,
    // nor mounted; and one that was never recorded must not get a thread
    // now. Decided before the lock or the state is touched, so a recorded
    // subagent's state stays exactly as its parent left it.
    this.subagentSession =
      !this.child && isSubagentSession(this.config.stateDir, options);
    if (this.subagentSession) {
      this.inert = true;
      this.ownerPid = undefined;
      this.conn = 'inactive';
      this.error = {
        message:
          "This is a subagent's session, so it isn't recorded on its own: a subagent is recorded only as part of the session that started it.",
      };
      this.resolveModeReady();
      this.refreshStatusLine();
      return;
    }

    let lock: {ok: boolean; ownerPid?: number};
    try {
      lock = this.store.acquireLock(this.pid, this.ops);
    } catch (err) {
      lock = {ok: false};
      this.error = {message: `Cannot use the Delta state directory: ${err}`};
    }
    if (!lock.ok) {
      this.inert = true;
      this.ownerPid = lock.ownerPid;
      this.conn = lock.ownerPid ? 'inactive' : 'error';
      if (!lock.ownerPid && !this.error) {
        this.error = {message: 'Could not take the Delta session lock'};
      }
      this.resolveModeReady();
      this.refreshStatusLine();
      return;
    }
    this.inert = false;
    this.ownerPid = undefined;

    const loaded = this.store.load();
    for (const problem of loaded.problems) {
      this.notifyOnce(problem, `Delta: ${problem}`, 'warning');
    }
    const state = this.store.state;
    if (this.child) {
      const parentSessionId = this.child.parent.store.sessionId;
      const known = state.child;
      state.child = known
        ? {...known, name: known.name || this.child.name}
        : {parentSessionId, name: this.child.name, shared: this.child.shared};
      this.child.parent.childListeners.add(this.parentChanged);
    }
    // Children of an earlier process stay listed until each is verified gone.
    const previous = state.owner;
    state.orphans = [
      ...(state.orphans ?? []),
      ...(previous && previous.pid !== this.pid ? previous.children : []),
    ].filter((c) => typeof c?.target === 'string');
    state.owner = {pid: this.pid, children: []};

    if (loaded.lost) {
      this.startGenerationNow('records were missing from its journal');
    }
    this.inbox.setDelivered(this.store.state.delivered);

    // A turn still open from a crashed process: close it before anything new.
    const open = this.store.state.openTurn;
    if (open) {
      if (!open.superseded) this.journal(idleUpdate(true), open.sequence);
      this.store.state.openTurn = undefined;
    }
    this.store.saveState();
    // Before anything connects: a `thread append` left running could still
    // deliver records, and a watch keeps the old turn running.
    this.ownOrphansStopped = this.stopOwnOrphans();
    // A subagent's children are stopped by the backstop of `subagents.ts`.
    if (!this.child) process.on('exit', this.exitBackstop);

    if (this.sessionName) this.recordTitle(this.sessionName);
    this.refreshStatusLine();

    this.init(options.detectCheckout ?? detectCheckout).catch((err) =>
      this.reportError('Delta setup failed', err),
    );
  }

  // -------------------------------------------------------------------------
  // Background setup

  private async init(detect: (cwd: string) => Promise<CheckoutInfo>) {
    if (this.child) {
      await this.initChild();
      return;
    }
    let checkout: CheckoutInfo;
    try {
      checkout = await detect(this.cwd);
    } catch {
      checkout = {
        hasRemote: false,
        mountable: false,
        reason: 'not a Git checkout',
      };
    }
    if (this.stopped) return;
    this.checkout = checkout;
    this.settings = checkout.root
      ? readRepoSettings(checkout.root)
      : {kind: 'absent'};
    this.mode = resolveMode(this.config, checkout.hasRemote, this.settings);
    this.announceMode();
    this.resolveModeReady();
    if (this.store.state.paused) this.setConn('paused');
    else if (this.journalBroken) this.refreshStatusLine();
    else this.setConn(this.sendingAllowed() ? 'idle' : 'manual');
    this.maybeConnect();
    if (!this.closing) await this.cleanup();
  }

  /**
   * A subagent's controller has no checkout and no mode of its own: it was
   * started because its parent syncs, and syncs until it is done.
   */
  private async initChild(): Promise<void> {
    this.mode = {mode: 'private', reason: 'a subagent of a session that syncs'};
    this.resolveModeReady();
    if (this.journalBroken) this.refreshStatusLine();
    else this.setConn('idle');
    // Records left by a pi that was killed, which Delta turned out to have
    // already: nothing to send, so it closes without connecting. A
    // subagent's own run starts in the same pi event that started this
    // controller, so this never closes one that is about to run.
    this.maybeDrained();
    this.maybeConnect();
    // Other sessions' leftovers are the parent's to stop (`cleanup`); its
    // own were stopped from the constructor.
  }

  /** The one-time notice about the repository's setting. */
  private announceMode(): void {
    const continuing = this.continuing();
    if (this.settings.kind === 'invalid') {
      this.notifyOnce(
        'settings',
        continuing
          ? `Delta: ${this.settings.reason}. New sessions here sync nothing automatically, but this session is still syncing because it already has a Delta thread; /delta pause stops it.`
          : `Delta: ${this.settings.reason}. Nothing is synced automatically; /delta share syncs this session.`,
        'warning',
      );
    } else if (continuing && this.checkout?.hasRemote) {
      this.notifyOnce(
        'settings',
        `Delta: new sessions here are manual (${this.mode?.reason}), but this session is still syncing because it already has a Delta thread; /delta pause stops it.`,
        'info',
      );
    }
  }

  /** Stops children left by dead pi processes, and deletes old journals. */
  private async cleanup(): Promise<void> {
    try {
      await this.ownOrphansStopped;
      if (this.stopped) return;
      await cleanupOrphans(
        this.config.stateDir,
        this.store.sessionId,
        this.pid,
        this.config.deltaBinary,
        this.ops,
        this.halt.signal,
      );
      if (this.stopped) return;
      removeStaleJournals(
        this.config.stateDir,
        this.store.sessionId,
        this.nowFn(),
        this.config.journalRetentionDays * DAY_MS,
        this.ops.isAlive,
      );
    } catch (err) {
      this.reportError('Delta cleanup failed', err);
    }
  }

  /** Stops the children an earlier, dead process left for this session. */
  private async stopOwnOrphans(): Promise<void> {
    try {
      const orphans = this.store.state.orphans ?? [];
      if (orphans.length > 0) {
        const {gone} = await stopOrphans(
          orphans,
          this.pid,
          this.config.deltaBinary,
          this.ops,
          this.halt.signal,
        );
        if (!this.stopped && gone.size > 0) {
          this.store.state.orphans = (this.store.state.orphans ?? []).filter(
            (c) => !gone.has(c.pid),
          );
          this.store.saveState();
        }
      }
    } catch (err) {
      this.reportError('Delta cleanup failed', err);
    }
  }

  // -------------------------------------------------------------------------
  // pi events (synchronous; never wait on delta)

  onAgentStart(): void {
    this.guard(() => {
      if (this.inert || this.stopped) return;
      this.runActive = true;
      if (this.store.state.openTurn) return; // a retry or queued message in the same run
      const sequence = this.journal(runningUpdate(), 'self');
      this.store.state.openTurn = {sequence, superseded: false};
      this.announced.clear();
      this.save();
      // A run of its own takes over whatever turn is running anyway, so
      // what waits to be recorded again goes ahead of it now.
      this.checkGuard();
    });
  }

  /**
   * An assistant message starts streaming. One that streamed and never
   * ended (pi replaces a run that failed with a message of its own) is
   * cleared from the thread: the pi session doesn't keep it.
   */
  onMessageStart(message: PiMessage): void {
    this.guard(() => {
      if (message.role !== 'assistant') return;
      this.clearStreamed(new Set());
      const now = this.nowFn();
      this.stream = {
        ids: new Map(),
        kinds: new Map(),
        retired: new Map(),
        sent: new Map(),
        checkedAt: now,
        sentAt: now,
        off: false,
      };
    });
  }

  /**
   * The streaming message so far. Fires for every token, so it returns at
   * once unless `streamIntervalMs` has passed since it last looked. Then,
   * if a partial can go out right now (`partialsAllowed`), each thinking or
   * text block that changed is journalled and sent again whole, under the
   * message ID it keeps to the end; otherwise nothing is queued. The
   * interval widens as the reply grows (`streamInterval`), and a reply
   * longer than `STREAM_MAX_CHARS` is sent only when it ends.
   */
  onMessageUpdate(message: PiMessage): void {
    const stream = this.stream;
    const base = this.config.streamIntervalMs;
    if (!stream || stream.off || base <= 0) return;
    const now = this.nowFn();
    if (now - stream.checkedAt < base) return;
    stream.checkedAt = now;
    this.guard(() => {
      if (message.role !== 'assistant' || !this.partialsAllowed()) return;
      const {blocks, length} = streamedBlocks(message);
      if (length > STREAM_MAX_CHARS) {
        stream.off = true;
        return;
      }
      if (now - stream.sentAt < streamInterval(base, length)) return;
      const turn = this.currentTurn();
      if (turn === undefined) return;
      for (const block of blocks) {
        const text =
          block.update.content[0]?.type === 'text'
            ? block.update.content[0].text
            : '';
        if (stream.sent.get(block.index) === text) continue;
        let id = stream.ids.get(block.index);
        // Thinking or text: `streamedBlocks` makes nothing else.
        const kind = block.update.sessionUpdate as StreamKind;
        const was = stream.kinds.get(block.index);
        if (id && was && was !== kind) {
          // No longer what it streamed as: cleared when the message ends.
          stream.retired.set(id, was);
          id = undefined;
        }
        if (!id) {
          id = `pi-m${this.store.takeMessageId()}`;
          stream.ids.set(block.index, id);
          stream.kinds.set(block.index, kind);
        }
        this.journal({...block.update, messageId: id}, turn, {partial: true});
        stream.sent.set(block.index, text);
        stream.sentAt = now;
      }
    });
  }

  /**
   * Ends the streaming message: each block that streamed, other than those
   * in `kept`, is removed from the thread (Delta removes an item whose
   * content is empty). Journalled as a final record, so it is sent and
   * recorded again like the rest of the reply.
   */
  private clearStreamed(kept: Set<number>): void {
    const stream = this.stream;
    this.stream = undefined;
    if (!stream) return;
    const turn = this.currentTurn();
    if (turn === undefined) return;
    const gone = new Map(stream.retired);
    for (const [index, id] of stream.ids) {
      if (!kept.has(index))
        gone.set(id, stream.kinds.get(index) ?? 'agent_message');
    }
    for (const [id, kind] of gone) {
      this.journal({sessionUpdate: kind, messageId: id, content: []}, turn);
    }
  }

  /**
   * Whether a partial can go out now, rather than wait: connected and
   * sending, not paused (nothing said while paused may leave this way), not
   * manual, nothing else waiting to be sent or acknowledged, and this
   * process's turn open in Delta.
   */
  private partialsAllowed(): boolean {
    if (this.inert || this.stopped || this.closing || this.journalBroken) {
      return false;
    }
    const state = this.store.state;
    if (state.paused || this.pausePending) return false;
    if (!this.mode || !this.sendingAllowed()) return false;
    if (this.conn !== 'connected' || !this.sender?.running) return false;
    if (this.settleFrom !== undefined || state.guardFrom !== undefined) {
      return false;
    }
    if (!this.store.drained) return false;
    return this.currentTurn() !== undefined && this.openLive();
  }

  onMessageEnd(message: PiMessage & {details?: unknown}): void {
    this.guard(() => {
      if (this.inert || this.stopped) return;
      switch (message.role) {
        case 'user': {
          // A subagent's prompts come from the session that started it.
          const update = userMessageUpdate(
            message,
            this.child?.parent.externalId(),
          );
          if (!update) return;
          // Until a superseded run settles, a message pi delivers belongs to
          // that run: it carries the old turn, so Delta fences it.
          const open = this.store.state.openTurn;
          if (open?.superseded && open.sequence <= 0) return;
          if (!this.store.state.titleSent && !this.sessionName) {
            const title = deriveTitle(messageText(message));
            if (title) this.recordTitle(title);
          }
          this.journal(update, open?.sequence);
          return;
        }
        case 'assistant': {
          // Agent output is only accepted inside the current turn; after a
          // takeover it would be fenced, so it is not journalled. A block
          // that streamed keeps the message ID its partials had, if it is
          // still of the same kind; what streamed and is now gone or empty
          // is cleared after the finished blocks.
          const stream = this.stream;
          const turn = this.currentTurn();
          if (turn === undefined) {
            this.stream = undefined;
            return;
          }
          const used = new Set<number>();
          for (const {index, update: block} of assistantBlocks(
            message,
            this.cwd,
          )) {
            const id = index === undefined ? undefined : stream?.ids.get(index);
            const reuse =
              id !== undefined &&
              index !== undefined &&
              isMessageUpdate(block) &&
              stream?.kinds.get(index) === block.sessionUpdate;
            if (reuse) used.add(index);
            const update = reuse ? {...block, messageId: id} : block;
            this.journal(update, turn);
            if (update.sessionUpdate === 'tool_call_update') {
              this.announced.add(update.toolCallId);
            }
          }
          this.clearStreamed(used);
          return;
        }
        case 'custom': {
          // Other extensions' custom messages are not recorded in this
          // version; ours only confirm delivery.
          if (message.customType !== CONTEXT_MESSAGE_TYPE) return;
          const details = message.details as {batchId?: unknown} | undefined;
          if (typeof details?.batchId === 'string') {
            this.inbox.confirm(details.batchId);
          }
          return;
        }
        default:
          // toolResult comes from tool_execution_end; system and the rest
          // (bash executions, summaries) are not recorded.
          return;
      }
    });
  }

  /**
   * `tool_call`. pi waits for what this returns before running the tool: for
   * `thread capture start`, up to `captureStartTimeoutMs`, and for a
   * subagent also for its thread's setup (`childToolCall`). It returns
   * nothing to wait for when the call isn't captured, and never throws or
   * rejects, since that would block the tool. `waitMs` is what is left of a
   * subagent's wait (`childConnectWaitMs`) when the recorder already spent
   * some of it.
   */
  onToolCall(event: ToolCallEvent, waitMs?: number): Promise<void> | undefined {
    try {
      // A nested call has no record to name; its parent's capture covers it.
      if (event.parentToolCallId) return undefined;
      if (this.child) {
        return this.childToolCall(
          event,
          waitMs ?? this.timing.childConnectWaitMs,
        );
      }
      // Each subagent captures its own calls (see SUBAGENT_TOOL).
      if (this.config.recordSubagents && event.toolName === SUBAGENT_TOOL) {
        return undefined;
      }
      return this.capture.start(event.toolCallId, event.toolName);
    } catch (err) {
      this.reportError('Delta extension error', err);
      return undefined;
    }
  }

  /**
   * A subagent sets up its thread when its first record is written, moments
   * before its first tool call: a call whose edits could be attributed
   * waits for that setup (the connection, and the parent's worktree being
   * attached to the thread), or the call's edits would go uncredited. The
   * setup and the capture's start together take at most `waitMs`. Other
   * calls never wait for the setup.
   */
  private childToolCall(
    event: ToolCallEvent,
    waitMs: number,
  ): Promise<void> | undefined {
    if (!this.capture.wouldCapture(event.toolName)) return undefined;
    if (this.currentTurn() === undefined) return undefined;
    if (!this.childSettingUp()) {
      return this.capture.start(event.toolCallId, event.toolName, waitMs);
    }
    const deadline = this.nowFn() + waitMs;
    return this.afterSetup(waitMs).then(
      () => {
        const left = deadline - this.nowFn();
        if (left <= 0 || this.stopped) return undefined;
        try {
          return this.capture.start(event.toolCallId, event.toolName, left);
        } catch (err) {
          this.reportError('Delta extension error', err);
          return undefined;
        }
      },
      () => undefined,
    );
  }

  /**
   * A subagent whose edits will sync once the setup under way now is done:
   * its connection is being made, or the parent's worktree is being
   * attached to its thread.
   */
  private childSettingUp(): boolean {
    if (!this.child || this.inert || this.stopped || this.closing) {
      return false;
    }
    if (!this.store.state.child?.shared) return false;
    if (this.conn !== 'connecting' && !this.connectQueued && !this.attaching) {
      return false;
    }
    return this.child.parent.filesSyncing();
  }

  /**
   * Resolves once the setup is no longer under way (`wakeWaiters`), or
   * after `waitMs`; never rejects.
   */
  private afterSetup(waitMs: number): Promise<void> {
    let waiter: (() => void) | undefined;
    const settled = new Promise<void>((resolve) => {
      waiter = resolve;
      this.connWaiters.add(resolve);
    });
    return raceTimeout(settled, waitMs, undefined).then(() => {
      if (waiter) this.connWaiters.delete(waiter);
    });
  }

  onToolStart(event: ToolStartEvent): void {
    this.guard(() => {
      if (this.inert || this.stopped) return;
      if (event.parentToolCallId) return; // nested calls are not in the transcript
      const turn = this.currentTurn();
      if (turn === undefined) return;
      const announced = this.announced.has(event.toolCallId);
      this.journal(
        toolStartUpdate(
          event.toolCallId,
          event.toolName,
          event.args,
          announced,
          this.cwd,
        ),
        turn,
      );
      this.announced.add(event.toolCallId);
    });
  }

  onToolEnd(event: ToolEndEvent): void {
    this.guard(() => {
      // Whatever else is true by now, a capture that was started is ended.
      this.capture.stop(event.toolCallId);
      if (this.inert || this.stopped) return;
      if (event.parentToolCallId) return;
      const turn = this.currentTurn();
      if (turn === undefined) return;
      this.journal(
        toolEndUpdate(
          event.toolCallId,
          event.result as PiToolResult | undefined,
          event.isError,
          this.config.toolOutputLimit,
        ),
        turn,
      );
    });
  }

  onAgentSettled(event: {aborted: boolean}): void {
    this.guard(() => {
      if (this.inert || this.stopped) return;
      this.runActive = false;
      void this.capture.endAll(); // none should be left; no call is running
      const open = this.store.state.openTurn;
      if (open) {
        if (!open.superseded)
          this.journal(idleUpdate(event.aborted), open.sequence);
        this.store.state.openTurn = undefined;
        this.save();
      }
      this.announced.clear();
      this.stream = undefined;
      // What Delta refused while this run was live is recorded again now.
      this.startSettle();
      this.inbox.runSettled();
      if (this.pausePending) this.pauseTakesEffect();
      this.refreshStatusLine();
      this.maybeDrained();
    });
  }

  onSessionName(name: string | undefined): void {
    this.guard(() => {
      if (this.inert || this.stopped) return;
      this.sessionName = name || undefined;
      if (this.sessionName) this.recordTitle(this.sessionName);
    });
  }

  // -------------------------------------------------------------------------
  // Subagents (`subagents.ts`)

  /**
   * Whether a subagent started now is recorded: yes while this session
   * syncs (it has a thread, or a mode or share that will get it one) and is
   * not paused, nor pausing; undefined until the mode is known
   * (`whenModeReady`). The answer holds for the subagent's whole run.
   */
  subagentPolicy(): 'record' | 'skip' | undefined {
    if (this.inert || this.stopped || this.closing) return 'skip';
    if (this.journalBroken || !this.config.recordSubagents) return 'skip';
    // `delta` can't be run here: nothing would be sent (S3.5).
    if (this.deltaMissing) return 'skip';
    const state = this.store.state;
    if (state.paused) return 'skip';
    if (state.threadId || state.shared) return 'record';
    if (!this.mode) return undefined;
    return this.mode.mode === 'manual' ? 'skip' : 'record';
  }

  /** Resolves once the mode is known (at once for an inactive controller). */
  whenModeReady(): Promise<void> {
    return this.modeReady;
  }

  /**
   * The checkout a subagent must work in to share this session's worktree:
   * one that can be mounted, whether or not it is mounted yet.
   */
  sharedCheckoutRoot(): string | undefined {
    const checkout = this.checkout;
    return checkout?.mountable && checkout.hasRemote
      ? checkout.root
      : undefined;
  }

  /** What `/delta status` says about subagents. */
  setSubagentStatus(info: () => SubagentStatus): void {
    this.subagentInfo = info;
  }

  /** Where a problem with a subagent's thread is reported (S11.6). */
  setSubagentProblem(report: (message: string) => void): void {
    this.subagentProblem = report;
  }

  /**
   * What resuming the session does for the records still unsent:
   * `resend` sends them; `never` can't, because Delta refused this thread
   * for good; `quiet` means nothing is said about them: `delta` can't be run
   * here (S3.5), for this controller or its parent, or the journal couldn't
   * be written, which was reported when it happened.
   */
  unsentOutlook(): 'resend' | 'never' | 'quiet' {
    if (this.journalBroken || this.deltaMissing) return 'quiet';
    if (this.child?.parent.deltaMissing) return 'quiet';
    return this.refusedForGood ? 'never' : 'resend';
  }

  /**
   * This controller does nothing for this pi process: another one holds the
   * session's lock, the lock couldn't be taken, or it is a subagent's
   * session opened on its own.
   */
  get dormant(): boolean {
    return this.inert;
  }

  /**
   * A subagent's thread: whether it exists, or whether the last try to
   * create it failed (it is tried again as any connection is).
   */
  get childThread(): 'exists' | 'failed' | 'none' {
    if (this.store.state.threadId !== undefined) return 'exists';
    return this.childCreateFailed ? 'failed' : 'none';
  }

  /** A run is open: between `agent_start` and `agent_settled`. */
  get running(): boolean {
    return this.runActive;
  }

  /** Records not yet in the thread. */
  get queued(): number {
    return this.store.queued;
  }

  /** Kills this controller's `delta` children at once; for `process` exit. */
  killProcessesNow(): void {
    this.exitBackstop();
  }

  // -------------------------------------------------------------------------
  // Capture

  /**
   * Whether edits made now would reach the thread through a mount. A
   * subagent's do through its parent's, once its thread has the parent's
   * worktree.
   */
  private filesSyncing(): boolean {
    if (this.child) {
      const info = this.store.state.child;
      return (
        this.conn === 'connected' &&
        !this.linkDown() &&
        !!info?.shared &&
        info.worktree !== undefined &&
        this.child.parent.filesSyncing()
      );
    }
    return (
      this.conn === 'connected' &&
      !this.linkDown() &&
      this.mount?.state === 'mounted' &&
      !this.holding()
    );
  }

  /**
   * Where to capture a tool call starting now: only a connected, unpaused
   * session with its checkout mounted, in a turn nobody has taken over (the
   * call is not recorded otherwise).
   */
  private captureTarget(): CaptureTarget | undefined {
    if (this.inert || this.stopped || this.closing) return undefined;
    const threadId = this.store.state.threadId;
    if (!threadId || !this.filesSyncing()) return undefined;
    if (this.currentTurn() === undefined) return undefined;
    return {threadId, externalId: this.externalId()};
  }

  // -------------------------------------------------------------------------
  // Journal

  private currentTurn(): number | undefined {
    const t = this.store.state.openTurn;
    return t && !t.superseded ? t.sequence : undefined;
  }

  private recordTitle(title: string): void {
    if (title === this.store.state.titleSent) return;
    // Titles go without a turn: a session_info_update is recorded either way.
    this.journal(titleUpdate(title), undefined);
    this.store.state.titleSent = title;
    this.save();
  }

  /** Whether a record journalled now is held back until resume. */
  private holding(): boolean {
    return this.store.state.paused && !this.pausePending;
  }

  /**
   * Numbers, journals and (if connected) sends a record. Synchronous. A
   * partial of a streaming reply is marked so in the journal.
   */
  private journal(
    update: AcpUpdate,
    turn: number | 'self' | undefined,
    options: {partial?: boolean} = {},
  ): number {
    const sequence = this.store.takeSequence();
    const record: DeltaRecord = {
      schemaVersion: 1,
      sequence,
      update: withMessageId(update, () => this.store.takeMessageId()),
    };
    if (turn === 'self') record.turnSequence = sequence;
    else if (turn !== undefined) record.turnSequence = turn;
    if (this.holding()) record.held = true;
    if (options.partial) record.partial = true;
    try {
      this.store.append(record);
    } catch (err) {
      // Not pending, so never sent. Its number stays used: the gap it leaves
      // makes the next load start a new generation.
      this.journalFailed(err);
      return sequence;
    }
    this.sender?.pump();
    this.maybeConnect();
    this.refreshStatusLine();
    return sequence;
  }

  private journalFailed(err: unknown): void {
    if (this.journalBroken) return;
    this.journalBroken = true;
    this.setConn('error', {
      message: `Cannot write the Delta journal, so nothing more is sent: ${err instanceof Error ? err.message : String(err)}`,
      fix: `Check the disk and the permissions of ${this.config.stateDir}, then reopen this session`,
    });
    this.nextConnectAt = Number.POSITIVE_INFINITY;
    this.queueTeardown();
  }

  /** Saves state; a failure is reported, not thrown into pi. */
  private save(): void {
    try {
      this.store.saveState();
    } catch (err) {
      this.reportError('Delta state write failed', err);
    }
  }

  // -------------------------------------------------------------------------
  // The operation queue

  /**
   * Runs `fn` after every operation queued before it. Operations never wait
   * on `serial` themselves; they call the `...Now` methods directly.
   */
  private serial<T>(
    label: string,
    fn: () => Promise<T>,
    fallback: T,
  ): Promise<T> {
    const run = this.opChain.then(fn);
    this.opChain = run.then(
      () => undefined,
      (err) => this.reportError(label, err),
    );
    return run.catch(() => fallback);
  }

  private queueTeardown(): void {
    void this.serial(
      'Delta teardown failed',
      () => this.teardownNow(),
      undefined,
    );
  }

  // -------------------------------------------------------------------------
  // Connecting

  private externalId(): string {
    return externalIdFor(this.store.sessionId, this.store.state.generation);
  }

  /** Whether this session may connect and send (pause aside, see below). */
  private sendingAllowed(): boolean {
    if (this.inert || this.stopped || this.journalBroken) return false;
    const s = this.store.state;
    if (s.paused && !this.pausePending && !this.pauseDraining) return false;
    if (s.threadId || s.shared) return true;
    return this.mode?.mode === 'private' || this.mode?.mode === 'organization';
  }

  /**
   * The repository's setting says manual (or is invalid), but this session
   * syncs anyway: any session that has a thread and is not paused is
   * syncing, however the thread came to exist (by an earlier setting, or
   * `/delta share`).
   */
  private continuing(): boolean {
    const s = this.store.state;
    return !!s.threadId && !s.paused && this.mode?.mode === 'manual';
  }

  private maybeConnect(): void {
    if (!this.mode || !this.sendingAllowed()) return;
    if (this.connectQueued) return;
    if (this.conn === 'connected' && this.sender?.canSend) return;
    if (this.nowFn() < this.nextConnectAt) return;
    if (this.store.queued === 0 && !this.store.state.threadId) return;
    this.connectQueued = true;
    void this.serial(
      'Delta connect failed',
      async () => {
        try {
          await this.connectNow();
        } finally {
          this.connectQueued = false;
          // A connect can give up without a new state.
          this.wakeWaiters();
        }
      },
      undefined,
    );
  }

  /** Creates the thread if needed and starts the watch, sender and mount. */
  connect(): Promise<boolean> {
    return this.serial('Delta connect failed', () => this.connectNow(), false);
  }

  /**
   * Thread, watch, the lost-state check, sender, and (unless `mount` is
   * false, as when a pause connects only to send) the mount.
   *
   * The sender starts only after the lost-state check has been made against
   * a value obtained from Delta: `thread status` in `ensureThread` when it
   * answers, and always the watch's `ready.producer.next_sequence`, which
   * arrives before the sender starts. Without that value nothing is sent.
   */
  private async connectNow(options: {mount?: boolean} = {}): Promise<boolean> {
    const mount = options.mount !== false;
    if (this.stopped) return false;
    if (this.conn === 'connected' && this.sender?.canSend) {
      if (mount && !this.mount) this.startMountInBackground();
      return true;
    }
    if (!this.mode || !this.sendingAllowed()) {
      this.settleIdleState();
      return false;
    }
    try {
      this.setConn('connecting');
      await this.ownOrphansStopped;
      if (this.stopped) return false;
      if (this.sender) await this.teardownNow(); // can't send: start afresh
      for (let attempt = 0; attempt < 3; attempt++) {
        if (!(await this.ensureThread())) return false;
        if (this.stopped || !this.sendingAllowed()) {
          this.settleIdleState();
          return false;
        }
        this.readyProducer = undefined;
        const watched = await this.startWatch(this.timing.oneShotAttempts);
        if (!watched.ok) {
          this.failConnect(watched.error, 'thread watch');
          return false;
        }
        if (this.stopped || !this.sendingAllowed()) {
          await this.teardownNow();
          this.settleIdleState();
          return false;
        }
        const producer = this.readyProducer as ProducerInfo | undefined;
        const serverNext = producer?.nextSequence;
        if (serverNext === undefined) {
          await this.teardownNow();
          this.failConnect(
            {
              code: 'no_producer_state',
              message:
                "Delta didn't say how much of this session it already has, so nothing was sent",
              retryable: true,
            },
            'thread watch',
          );
          return false;
        }
        if (this.serverAhead(serverNext)) {
          await this.newGenerationNow('its saved sequence state was lost');
          continue;
        }
        this.prepareSending();
        this.startSender();
        this.setConn('connected');
        void this.capture.retryOwed();
        if (mount) this.startMountInBackground();
        // A subagent left over from a pi that was killed may have nothing
        // left to send once Delta's own end of its turn is known.
        this.maybeDrained();
        return true;
      }
      this.setConn('error', {message: 'Could not settle on a Delta thread'});
      return false;
    } catch (err) {
      if (!this.stopped) {
        this.setConn('error', {message: `Delta connect failed: ${err}`});
      }
      return false;
    }
  }

  /** Delta has records this state never handed to it: state was lost. */
  private serverAhead(serverNext: number): boolean {
    const known = Math.max(
      this.store.ackedThrough,
      this.store.state.sentThrough,
    );
    return serverNext > known + 1;
  }

  private startMountInBackground(): void {
    this.startMount().catch((err) =>
      this.reportError('Delta mount failed', err),
    );
  }

  private settleIdleState(): void {
    if (this.stopped) return;
    if (this.journalBroken) return;
    if (this.store.state.paused && !this.pausePending) this.setConn('paused');
    else this.setConn(this.sendingAllowed() ? 'idle' : 'manual');
  }

  /** Retries a one-shot command on retryable errors (the app cold-starting). */
  private async call<T>(
    fn: () => Promise<CliResult<T>>,
  ): Promise<CliResult<T>> {
    let last: CliResult<T> | undefined;
    for (let i = 0; i < this.timing.oneShotAttempts; i++) {
      if (this.stopped) break;
      const r = await fn();
      if (r.ok || !r.error.retryable) return r;
      last = r;
      if (i + 1 < this.timing.oneShotAttempts) {
        await sleep(
          r.error.retryAfterMs ?? backoff(i + 1, this.timing),
          this.halt.signal,
        );
      }
    }
    return (
      last ?? {
        ok: false,
        error: {code: 'stopped', message: 'stopped', retryable: false},
      }
    );
  }

  private failConnect(error: DeltaError, step: string): void {
    if (this.stopped) return;
    if (error.code === 'not_installed' || error.code === 'spawn_failed') {
      // No notice: the extension is on by default, also on computers that
      // have no Delta, and saying so in every session would be noise.
      this.setConn('not_installed', {
        message: `Cannot run ${this.config.deltaBinary}`,
        fix: 'Install Delta (https://delta.dev) or set deltaBinary in delta.json',
      });
      this.nextConnectAt = this.nowFn() + this.timing.reconnectDelayMs * 10;
      return;
    }
    if (error.retryable) {
      this.setConn('offline', {message: `${step}: ${error.message}`});
      this.scheduleReconnect(this.reconnectDelay());
      return;
    }
    this.setConn('error', {message: `${step}: ${error.message}`});
    this.nextConnectAt = this.nowFn() + this.timing.reconnectDelayMs;
  }

  /**
   * Tries to connect again after `delayMs`, and not before: records
   * journalled meanwhile don't bring it forward (`maybeConnect`). Unref'd,
   * so it never keeps pi from exiting, and cleared at shutdown.
   */
  private scheduleReconnect(delayMs: number): void {
    if (this.closing || this.stopped) return;
    this.nextConnectAt = this.nowFn() + delayMs;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.guard(() => {
        this.nextConnectAt = 0;
        this.maybeConnect();
      });
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  /**
   * The wait before the next try to reconnect: it grows with each try,
   * up to `reconnectMaxMs`, until a connection has stayed up for
   * `stableMs` (`armWatchStable`) or the user runs /delta resume.
   */
  private reconnectDelay(): number {
    this.reconnectFailures++;
    return backoff(this.reconnectFailures, {
      ...this.timing,
      retryMaxMs: this.timing.reconnectMaxMs,
    });
  }

  /**
   * Delta can't be reached, in a way that can pass by itself: stop
   * everything, say so (the footer and /delta status, no notice), and try
   * to connect again later, for as long as the session runs. What is
   * queued is sent once that works.
   */
  private goOffline(message: string): void {
    if (this.stopped) return;
    this.setConn('offline', {message});
    this.queueTeardown();
    this.scheduleReconnect(this.reconnectDelay());
  }

  /**
   * Connected, but the watch or the sender has just lost Delta and not yet
   * heard from it again: shown as not connected.
   */
  private linkDown(): boolean {
    return (
      this.conn === 'connected' &&
      (this.watchLost || this.sender?.unreachable === true)
    );
  }

  /** What the footer and /delta status show as the connection. */
  private shownConn(): ConnectionState {
    if (this.conn === 'connecting' && this.outage) return 'offline';
    return this.linkDown() ? 'offline' : this.conn;
  }

  /** The visibility for a thread this session creates. */
  private newThreadVisibility(): 'private' | 'organization' {
    const chosen = this.store.state.visibilityChoice;
    if (chosen) return chosen;
    return this.mode?.mode === 'organization' ? 'organization' : 'private';
  }

  /** Contract, sign-in, organization, thread, lost-state check. */
  private async ensureThread(): Promise<boolean> {
    if (this.child) return this.ensureChildThread(this.child);
    if (!this.compatChecked) {
      const contract = await this.call(() => this.cli.contract());
      if (!contract.ok) {
        this.failConnect(contract.error, 'thread contract');
        return false;
      }
      if (contract.value.max < CONTRACT_VERSION) {
        this.setConn('incompatible', {
          message: `Delta speaks recording contract ${contract.value.min}-${contract.value.max}; this extension needs ${CONTRACT_VERSION}`,
          fix: 'Update Delta',
        });
        this.nextConnectAt = Number.POSITIVE_INFINITY;
        return false;
      }
      if (contract.value.min > CONTRACT_VERSION) {
        this.setConn('incompatible', {
          message: `Delta no longer speaks recording contract ${CONTRACT_VERSION} (it speaks ${contract.value.min}-${contract.value.max})`,
          fix: 'Update the pi Delta extension',
        });
        this.nextConnectAt = Number.POSITIVE_INFINITY;
        return false;
      }
      this.compatChecked = true;
    }

    const auth = await this.call(() => this.cli.authStatus());
    if (!auth.ok) {
      this.failConnect(auth.error, 'auth status');
      return false;
    }
    if (!auth.value.signedIn) {
      this.setConn('signed_out', {
        message: 'Not signed in to Delta',
        fix: 'Run `delta auth login`, then /delta resume',
      });
      this.nextConnectAt = this.nowFn() + this.timing.reconnectDelayMs;
      return false;
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.stopped) return false;
      const state = this.store.state;
      let organization =
        (this.settings.kind === 'valid'
          ? this.settings.organization
          : undefined) ?? state.organizationId;
      if (!organization) {
        const org = await this.call(() => this.cli.orgCurrent());
        if (!org.ok) {
          this.failConnect(org.error, 'org current');
          return false;
        }
        organization = org.value.id;
      }
      const externalId = this.externalId();
      const visibility = this.newThreadVisibility();
      const created = await this.call(() =>
        this.cli.threadCreate({externalId, organization, visibility}),
      );
      if (!created.ok) {
        this.failConnect(created.error, 'thread create');
        return false;
      }
      if (this.stopped) return false;
      state.threadId = created.value.threadId;
      state.organizationId = organization;
      if (created.value.created) {
        state.createdVisibility = visibility;
        state.audience = visibility;
      }
      this.save();
      this.refreshStatusLine();
      this.notifyChildren();

      const status = await this.call(() =>
        this.cli.threadStatus(created.value.threadId, externalId),
      );
      // An early lost-state check; the watch's `ready` is the one relied on.
      if (status.ok) {
        this.applyThreadStatus(status.value);
        const serverNext = status.value.producer?.nextSequence;
        if (serverNext !== undefined && this.serverAhead(serverNext)) {
          await this.newGenerationNow('its saved sequence state was lost');
          continue;
        }
      }
      return true;
    }
    this.setConn('error', {message: 'Could not settle on a Delta thread'});
    return false;
  }

  /**
   * A subagent's thread: a child of the parent's thread, created once the
   * parent has one, with no audience of its own (it follows the parent's).
   * A subagent working in the parent's checkout shares the parent's
   * worktree: copied at creation if the parent had attached it by then,
   * attached afterwards otherwise. Contract and sign-in were checked by the
   * parent, in this process, before it had a thread.
   */
  private async ensureChildThread(child: ChildOptions): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.stopped) return false;
      const info = this.store.state.child as ChildThreadState;
      // A child stays under the thread it was created under, also after
      // the parent moved to a new thread (a new generation): Delta binds a
      // child's identity to one parent for good.
      const parentThread =
        info.parentThread ?? child.parent.store.state.threadId;
      if (!parentThread) {
        this.setConn('idle'); // connects when the parent's thread exists
        return false;
      }
      const externalId = this.externalId();
      const worktree = child.parent.parentWorktree();
      const created = await this.call(() =>
        this.cli.threadCreate({
          externalId,
          parent: parentThread,
          name: info.name || 'Subagent',
          sharedWorktrees: info.shared,
        }),
      );
      this.childCreateFailed = !created.ok;
      if (!created.ok) {
        if (created.error.reason === 'identity_mismatch') {
          // A child's identity belongs to one parent for good.
          this.refusedForGood = true;
          this.setConn('error', {
            message: `Delta refused the subagent's thread: ${created.error.message}`,
          });
          this.nextConnectAt = Number.POSITIVE_INFINITY;
          return false;
        }
        this.failConnect(created.error, 'thread create');
        return false;
      }
      if (this.stopped) return false;
      // The reference, as Delta's docs say, for everything but `show` and
      // `tree`. Its text can change between creations; both keep working.
      const target = created.value.reference ?? created.value.threadId;
      this.store.state.threadId = target;
      info.id = created.value.threadId;
      info.parentThread = parentThread;
      if (created.value.created && info.shared && worktree) {
        info.worktree = worktree;
      }
      this.save();
      // Before the connection is up: a tool call waiting for it is then
      // captured against a thread that sees the checkout.
      if (info.shared && info.worktree === undefined) {
        await this.attachParentWorktree();
      }
      const status = await this.call(() =>
        this.cli.threadStatus(target, externalId),
      );
      if (status.ok) {
        this.applyThreadStatus(status.value);
        const serverNext = status.value.producer?.nextSequence;
        if (serverNext !== undefined && this.serverAhead(serverNext)) {
          await this.newGenerationNow('its saved sequence state was lost');
          continue;
        }
      }
      return true;
    }
    this.setConn('error', {message: 'Could not settle on a Delta thread'});
    return false;
  }

  /**
   * Gives a subagent's thread the parent's worktree when it was created
   * before the parent attached it (`--shared-worktrees` copies only what
   * the parent has at that moment). Once, when both are known.
   */
  private async attachParentWorktree(): Promise<void> {
    const info = this.store.state.child;
    const target = this.store.state.threadId;
    if (!this.child || !info?.shared || info.worktree !== undefined) return;
    if (!target || this.attaching || this.stopped || this.closing) return;
    const reference = this.child.parent.parentWorktree();
    if (!reference) return; // again when the parent attaches it
    this.attaching = true;
    try {
      const attached = await this.call(() =>
        this.cli.worktreeAttach(reference, target),
      );
      if (this.stopped || this.store.state.threadId !== target) return;
      if (attached.ok) {
        info.worktree = reference;
        this.save();
      } else {
        this.notifyOnce(
          'child-attach',
          `Delta: a subagent's thread could not get the session's worktree (${attached.error.message}), so its file edits are not attributed to it.`,
          'warning',
        );
      }
    } catch (err) {
      this.reportError('Delta worktree attach failed', err);
    } finally {
      this.attaching = false;
      this.wakeWaiters();
      this.maybeDrained();
    }
  }

  /** The parent got a thread, attached its worktree, or paused. */
  private onParentChanged(): void {
    // A tool call waiting for this thread's setup waits for nothing once the
    // parent's files no longer sync.
    if (!this.child?.parent.filesSyncing()) this.releaseConnWaiters();
    if (this.stopped || this.closing) return;
    if (this.store.state.threadId) void this.attachParentWorktree();
    else this.maybeConnect();
  }

  /** Tells subagents' controllers that this thread or its worktree changed. */
  private notifyChildren(): void {
    for (const listener of [...this.childListeners]) listener();
    this.attachFinishedChildren();
  }

  /** Gives finished subagents' threads this session's worktree, once known. */
  private attachFinishedChildren(): void {
    const reference = this.parentWorktree();
    if (!reference || this.stopped) return;
    for (const target of this.childAttaches) {
      this.childAttaches.delete(target);
      void this.call(() => this.cli.worktreeAttach(reference, target)).then(
        (r) => {
          if (r.ok || r.error.code === 'stopped') return;
          const message = `the session's worktree could not be attached to it: ${r.error.message}`;
          if (this.subagentProblem) this.subagentProblem(message);
          else {
            this.notifyOnce(
              'child-attach',
              `Delta: a subagent's thread could not get the session's worktree (${r.error.message}).`,
              'warning',
            );
          }
        },
        (err) => this.reportError('Delta worktree attach failed', err),
      );
    }
  }

  /** The worktree attached to this session's thread, when it is known to be. */
  private parentWorktree(): string | undefined {
    const threadId = this.store.state.threadId;
    if (!threadId) return undefined;
    if (this.mount?.attached) return this.mount.attached;
    const saved = this.store.state.worktree;
    return saved?.attachedTo.includes(threadId) ? saved.reference : undefined;
  }

  /**
   * A subagent's controller is done once its run has settled and Delta has
   * everything it journalled, `idle` included.
   */
  private maybeDrained(): void {
    const child = this.child;
    if (!child || this.runActive || this.closing || this.stopped) return;
    const target = this.store.state.threadId;
    // Shutting down would kill a running `worktree attach`; it calls again.
    if (!target || this.store.queued > 0 || this.attaching) return;
    const info = this.store.state.child;
    if (info?.shared && info.worktree === undefined) {
      // Created before the parent attached its worktree, which may still
      // come: the parent attaches it then.
      child.parent.childAttaches.add(target);
      child.parent.attachFinishedChildren();
    }
    child.onDrained();
  }

  private applyThreadStatus(status: {
    url?: string | null;
    visibility?: string | null;
    upload?: {state?: string} | null;
    access?: {state?: string} | null;
  }): void {
    const state = this.store.state;
    if (status.url) state.url = status.url;
    if (status.visibility) state.visibility = status.visibility;
    if (
      status.visibility === 'private' ||
      status.visibility === 'organization'
    ) {
      state.audience = status.visibility;
    }
    this.upload = status.upload?.state ?? this.upload;
    this.access = status.access?.state ?? this.access;
    this.scheduleSave();
    this.refreshStatusLine();
  }

  /** Stops everything, then moves the backlog to a new generation. */
  private async newGenerationNow(reason: string): Promise<void> {
    await this.teardownNow();
    this.startGenerationNow(reason);
  }

  /** Renumbers the backlog into a new generation. Nothing may be running. */
  private startGenerationNow(reason: string): void {
    const state = this.store.state;
    const wasSuperseded = state.openTurn?.superseded === true;
    const oldTurn = state.openTurn?.sequence;
    const open = state.openTurn && !wasSuperseded ? oldTurn : undefined;
    const renumbered = renumberRecords(
      [
        ...this.store.fencedRecords(),
        ...this.store
          .unacked()
          .filter((r) => !this.store.isPartial(r.sequence)),
      ],
      open,
      state.titleSent,
    );
    const child = state.child;
    if (child) {
      // A new producer is a new child thread, under the parent's thread of
      // now and without the old one's worktree: forgotten in the same save
      // that starts the generation.
      child.id = undefined;
      child.worktree = undefined;
      child.parentThread = undefined;
    }
    this.store.startGeneration(
      state.generation + 1,
      renumbered.records,
      renumbered.openTurn,
    );
    if (wasSuperseded && this.runActive) {
      // Still settling: late messages carry the old turn's new number (0
      // when none of its records were carried, and they are dropped).
      const mapped =
        oldTurn === undefined ? undefined : renumbered.turns.get(oldTurn);
      this.store.state.openTurn = {sequence: mapped ?? 0, superseded: true};
      this.save();
    }
    this.idleRetried.clear();
    this.settleFrom = undefined;
    // What Delta said about the old producer says nothing about the new one.
    this.readyProducer = undefined;
    this.producerTurn = null;
    // Carried into the new generation unmarked, as records to send.
    this.unmarked.clear();
    clearTimeout(this.markRetryTimer);
    this.markRetryTimer = undefined;
    this.maybeKnown.clear();
    this.recordedIn.clear();
    this.refusedSeen.clear();
    this.inbox.setDelivered(this.store.state.delivered);
    this.notifyOnce(
      `generation-${this.store.state.generation}`,
      `Delta: this session continues in a new thread, because ${reason}.`,
      'warning',
    );
    this.refreshStatusLine();
  }

  /** Turns someone else took over while this process ran them. */
  private takenOverTurns(): Set<number> {
    const turns = new Set(this.store.state.supersededTurns ?? []);
    const open = this.store.state.openTurn;
    if (open?.superseded) turns.add(open.sequence);
    return turns;
  }

  /**
   * Whether Delta has ended turn `t` without it being taken over from this
   * process: Delta has the turn's start (acknowledged, or a later turn of
   * this producer exists), the turn isn't running, and nobody took it over
   * while this process ran it. Such a turn ended because pi exited.
   */
  private turnEnded(t: number): boolean {
    const delta = this.producerTurn;
    const known =
      t <= this.store.ackedThrough || (delta !== null && delta.sequence >= t);
    const running = delta?.sequence === t && delta.status === 'running';
    return known && !running && !this.takenOverTurns().has(t);
  }

  /** This process's run is open in Delta: its `running` was handed. */
  private openLive(): boolean {
    const open = this.store.state.openTurn;
    return (
      !!open &&
      !open.superseded &&
      open.sequence <= this.store.state.sentThrough
    );
  }

  /**
   * Before the sender starts. Records handed to an earlier `thread append`
   * but not acknowledged are sent again unchanged, since Delta may have
   * them. Those that are agent output (messages, thinking, tool calls and
   * their results) of a turn Delta has ended are marked for recording again
   * first, which a crash can't undo: Delta answers `duplicate` to a record
   * it stored and to one it refused alike, so either may be the case, and
   * recording one again is harmless where Delta has it (a message replaces
   * itself; an update to a tool call it has is refused). Nothing after them
   * is handed until all of them have receipts; then whatever was refused is
   * recorded again ahead of the rest (`reopenEndedTurns`). A user message is
   * not marked: Delta records one whatever turn it names. Turns Delta
   * doesn't have wait for the guard too (`guardBacklog`, also when the
   * sender starts).
   */
  private prepareSending(): void {
    this.settleFrom = undefined;
    const state = this.store.state;
    if (state.sentThrough <= this.store.ackedThrough) {
      this.reopenEndedTurns();
      this.guardBacklog();
      return;
    }
    try {
      for (const r of this.store.unacked()) {
        if (r.sequence > state.sentThrough) break;
        const t = r.turnSequence;
        if (t === undefined || !isAgentOutput(r)) continue;
        if (this.store.isPartial(r.sequence)) continue;
        if (this.turnEnded(t)) this.store.markFenced(r.sequence);
      }
    } catch (err) {
      this.journalFailed(err);
      return;
    }
    this.settleFrom = state.sentThrough + 1;
    this.guardBacklog();
  }

  /**
   * A turn whose `running` Delta doesn't have and that isn't pi's run now
   * (left by an earlier pi process, journalled while offline, or handed to a
   * `thread append` that failed before answering) takes over whatever turn
   * is running in the thread when it is sent, so it waits for the guard like
   * a turn recorded again. pi's own run, which takes over anyway, releases
   * it (`checkGuard`). `from` is the first record that may be one Delta
   * doesn't have: by default the first not yet handed to the sender that
   * runs now, and for a sender that starts (`deltaHasThrough`) the first
   * Delta isn't known to have.
   */
  private guardBacklog(
    from = Math.max(this.store.state.sentThrough, this.store.ackedThrough) + 1,
  ): void {
    const state = this.store.state;
    const open = state.openTurn;
    const own = open && !open.superseded ? open.sequence : undefined;
    const first = this.store
      .unacked()
      .find(
        (r) =>
          r.sequence >= from &&
          r.sequence !== own &&
          isRunningRecord(r) &&
          !this.store.isHeld(r.sequence),
      );
    if (!first) return;
    if (state.guardFrom === undefined || first.sequence < state.guardFrom) {
      state.guardFrom = first.sequence;
      this.save();
    }
    this.checkGuard();
  }

  /**
   * The last record Delta is known to have: acknowledged, below the
   * `next_sequence` the watch's `ready` reported, or the start of the
   * producer's turn Delta last reported. A record handed without an answer
   * may or may not be there.
   */
  private deltaHasThrough(): number {
    return Math.max(
      this.store.ackedThrough,
      (this.readyProducer?.nextSequence ?? 1) - 1,
      this.producerTurn?.sequence ?? 0,
    );
  }

  /**
   * After a run settles: anything Delta refused while it was live is
   * recorded again once everything handed so far has its receipt.
   */
  private startSettle(): void {
    if (!this.sender || this.settleFrom !== undefined) return;
    if (this.store.fencedRecords().length === 0) return;
    this.settleFrom = this.store.state.sentThrough + 1;
    this.finishSettle();
  }

  /** Ends the wait for receipts once everything handed has one. */
  private finishSettle(): void {
    const from = this.settleFrom;
    if (from === undefined || this.store.ackedThrough < from - 1) return;
    this.settleFrom = undefined;
    this.reopenEndedTurns();
    this.sender?.pump();
  }

  /**
   * Decides, for each refused update to a tool call outside this process's
   * own run, whether to record it again. Delta refuses an update to a call
   * that another, ended turn stored even while the update's own turn runs,
   * and writes nothing; it refuses every record of a turn that was taken
   * over. A record of the same turn after the update that Delta recorded
   * shows that the turn was still running, so the call is one Delta already
   * has: its mark is taken off and it is dropped. Otherwise (the later
   * records were refused too, at least the turn's `idle`) the turn was
   * taken over, and the update is recorded again. Called once everything
   * handed has its receipt.
   */
  private resolveKnownCalls(): void {
    if (this.maybeKnown.size === 0) return;
    const known: number[] = [];
    for (const [sequence, turn] of this.maybeKnown) {
      if ((this.recordedIn.get(turn) ?? 0) > sequence) known.push(sequence);
    }
    this.maybeKnown.clear();
    try {
      this.store.unmarkFenced(known);
    } catch (err) {
      // Still marked: recorded again, refused again, and decided again.
      this.reportError('Delta journal write failed', err);
    }
  }

  /**
   * Records Delta refused as `fenced` (kept in the journal, see
   * `markFenced`), and records never handed to `thread append` that belong
   * to a turn Delta has already ended (pi exited mid-turn, and Delta ended
   * the turn once nothing was left to continue it), would be lost. They move
   * into a fresh turn instead: a new `running` record goes ahead of them and
   * their `turnSequence` is rewritten, in order and with their message and
   * tool-call IDs, renumbering only never-handed records and giving the
   * refused ones new numbers, in one atomic journal rewrite. A turn with
   * nothing left but its `idle` is over already, so that `idle` is dropped.
   * A turn someone else took over while this process ran it keeps its
   * records' turn: its late output is refused and dropped, as Delta intends.
   *
   * Starting a turn takes over the turn running in the thread, whoever's it
   * is, so the fresh turn waits (`guardFrom`) until the watch reports no
   * turn running, or until pi starts a run of its own. While this process's
   * own run is live in Delta nothing is moved: a fresh turn would take it
   * over. That waits until the run settles.
   */
  private reopenEndedTurns(): void {
    if (this.openLive()) return;
    this.resolveKnownCalls();
    const state = this.store.state;
    const from = Math.max(state.sentThrough, this.store.ackedThrough) + 1;
    const refused = this.store
      .fencedRecords()
      .filter((r) => r.turnSequence !== undefined && !isRunningRecord(r));
    // A partial never handed to Delta is dropped by the rewrite: whatever
    // it carried, a later record of the same message carries too.
    const tail = this.store
      .unacked()
      .filter((r) => r.sequence >= from && !this.store.isPartial(r.sequence));
    if (tail.length === 0 && refused.length === 0) return;
    const open = state.openTurn;
    const startedInTail = new Set(
      tail.filter(isRunningRecord).map((r) => r.sequence),
    );
    const ended = new Set(refused.map((r) => r.turnSequence as number));
    const keep = new Set<number>();
    for (const r of tail) {
      const t = r.turnSequence;
      if (t === undefined || startedInTail.has(t) || ended.has(t)) continue;
      if (this.turnEnded(t)) ended.add(t);
      else keep.add(t);
    }
    if (ended.size === 0) return;
    const records = [...refused, ...tail];
    const withContent = new Set(
      records
        .filter((r) => r.turnSequence !== undefined && !isIdleRecord(r))
        .map((r) => r.turnSequence as number),
    );
    const moved = records.filter(
      (r) =>
        r.turnSequence === undefined ||
        !ended.has(r.turnSequence) ||
        withContent.has(r.turnSequence),
    );
    const openSeq = open && !open.superseded ? open.sequence : undefined;
    if (
      openSeq !== undefined &&
      !ended.has(openSeq) &&
      !startedInTail.has(openSeq)
    ) {
      keep.add(openSeq);
    }
    const renumbered = renumberRecords(moved, openSeq, undefined, {
      start: from,
      keepTurns: keep,
    });
    const restarted = [...ended].some((t) => withContent.has(t));
    // Delta certainly lacks a record it refused, or one never handed to it.
    const lacked = moved.some(
      (r) =>
        r.turnSequence !== undefined &&
        ended.has(r.turnSequence) &&
        !isIdleRecord(r) &&
        (r.sequence >= from || this.refusedSeen.has(r.sequence)),
    );
    if (restarted) {
      // Saved before the rewrite, so the fresh turn is never sent unguarded.
      state.guardFrom = Math.min(state.guardFrom ?? from, from);
      this.store.saveState();
    }
    this.store.rewriteTail(
      from,
      renumbered.records,
      this.store.fencedRecords().map((r) => r.sequence),
    );
    if (openSeq !== undefined && renumbered.openTurn !== undefined) {
      state.openTurn = {sequence: renumbered.openTurn, superseded: false};
    }
    this.save();
    // The sequences recorded again are new ones now.
    this.refusedSeen.clear();
    if (restarted) {
      this.notifyOnce(
        `reopened-${from}`,
        lacked
          ? 'Delta: Delta had ended a turn before all of it was recorded, so the rest is recorded as a new turn.'
          : "Delta: part of a turn that has ended may not have reached Delta (pi can't tell), so it is recorded again as a new turn.",
        'info',
      );
    }
    // Turns kept as they were, numbered anew, still start a turn.
    this.guardBacklog();
    this.checkGuard();
    this.refreshStatusLine();
  }

  /**
   * Opens the wait set by `reopenEndedTurns` or `guardBacklog` once nobody
   * else's turn can be taken over: the watch reports no turn running, or
   * pi's own run (which takes over anyway) comes after the records waiting.
   * After a refusal only a watch started since counts: the one running then
   * may not have reported the turn that caused it yet, and is replaced.
   */
  private checkGuard(): void {
    const state = this.store.state;
    const from = state.guardFrom;
    if (from === undefined) return;
    const open = state.openTurn;
    const ownRun = !!open && !open.superseded && open.sequence >= from;
    if (!ownRun) {
      if (this.watch && this.watch === this.staleWatch) {
        this.refreshWatch();
        return;
      }
      if (!this.threadIdle) return;
    }
    state.guardFrom = undefined;
    this.save();
    this.sender?.pump();
    this.refreshStatusLine();
  }

  /**
   * Records that waiting can get sent: not held, not partials, and not
   * refused records while a run is still live (they are recorded again only
   * once it settles). Records waiting on the guard count only until a fresh
   * watch has reported a turn running in the thread: until then the guard
   * may well open.
   */
  private flushable(): number {
    const from = this.store.state.guardFrom;
    const blocked = from !== undefined && this.threadSeen && !this.threadIdle;
    const n = this.store.sendableBelow(
      blocked ? from : Number.POSITIVE_INFINITY,
    );
    return this.openLive() ? n - this.store.fencedRecords().length : n;
  }

  private async startWatch(attempts: number): Promise<CliResult<void>> {
    let last: CliResult<void> = {
      ok: false,
      error: {code: 'stopped', message: 'stopped', retryable: false},
    };
    const threadId = this.store.state.threadId;
    if (!threadId) return last;
    for (let i = 0; i < attempts; i++) {
      if (this.stopped) return last;
      const watch: ThreadWatch = new ThreadWatch(
        this.cli,
        threadId,
        this.externalId(),
        {
          onEvent: (event) => this.guard(() => this.onWatchEvent(watch, event)),
          onExit: (info) =>
            this.guard(() => this.onWatchExit(watch, info.error)),
        },
      );
      this.watch = watch;
      this.threadIdle = false;
      this.threadSeen = false;
      this.inbox.reset();
      const started = watch.start(this.timing.watchReadyTimeoutMs);
      this.recordChildren(); // spawned: listed before it is ready
      last = await started;
      if (last.ok) {
        this.armWatchStable(watch);
        return last;
      }
      if (this.watch === watch) this.watch = undefined;
      this.recordChildren();
      if (!last.error.retryable) return last;
      if (i + 1 < attempts) {
        await sleep(
          last.error.retryAfterMs ?? backoff(i + 1, this.timing),
          this.halt.signal,
        );
      }
    }
    return last;
  }

  /** The watch's failures reset only once it has stayed up for a while. */
  private armWatchStable(watch: ThreadWatch): void {
    clearTimeout(this.watchStableTimer);
    this.watchStableTimer = setTimeout(() => {
      if (this.watch !== watch) return;
      this.watchFailures = 0;
      this.reconnectFailures = 0;
    }, this.timing.stableMs);
    this.watchStableTimer.unref?.();
  }

  private onWatchEvent(watch: ThreadWatch, event: WatchEvent): void {
    if (watch !== this.watch) return;
    const remote = this.config.remoteActivity === 'context';
    switch (event.type) {
      case 'ready': {
        this.readyProducer = event.producer ?? undefined;
        if (this.watchLost) {
          this.watchLost = false;
          this.refreshStatusLine();
        }
        const turn = event.producer?.turn;
        this.producerTurn = turn ?? null;
        if (turn && turn.status === 'superseded') this.takeover(turn.sequence);
        return;
      }
      case 'producer.turn':
        this.producerTurn = {sequence: event.sequence, status: event.status};
        if (event.status === 'superseded') this.takeover(event.sequence);
        return;
      case 'item':
        if (remote) this.inbox.item(event.item);
        return;
      case 'item.append':
        if (remote) this.inbox.append(event.id, event.text);
        return;
      case 'remove':
        this.inbox.remove(event.id);
        return;
      case 'turn':
        if (watch !== this.staleWatch) {
          this.threadIdle = event.state === 'idle';
          this.threadSeen = true;
        } else if (event.state !== 'idle') this.threadIdle = false;
        this.checkGuard();
        if (remote) this.inbox.turn(event.state);
        return;
      default:
        return;
    }
  }

  private onWatchExit(watch: ThreadWatch, error?: DeltaError): void {
    if (watch !== this.watch) return;
    this.watch = undefined;
    // What it said about the thread is no longer kept up to date.
    this.threadIdle = false;
    this.threadSeen = false;
    clearTimeout(this.watchStableTimer);
    this.recordChildren();
    if (this.stopped || this.conn !== 'connected') return;
    this.watchLost = true;
    this.refreshStatusLine();
    this.scheduleWatchRestart(error);
  }

  /**
   * Starts the watch again, after a growing wait. A refusal Delta marks as
   * not retryable needs the user; otherwise, once the tries are used up,
   * the session goes offline and keeps trying to reconnect (`goOffline`).
   */
  private scheduleWatchRestart(error?: DeltaError): void {
    if (this.stopped) return;
    this.watchFailures++;
    if (error && !error.retryable) {
      this.setConn('error', {
        message: `delta thread watch: ${error.message}`,
        fix: '/delta resume tries again',
      });
      this.nextConnectAt = this.nowFn() + this.timing.reconnectDelayMs;
      this.queueTeardown();
      return;
    }
    if (this.watchFailures > this.timing.maxConsecutiveFailures) {
      this.goOffline(
        `delta thread watch keeps exiting${error ? ` (${error.message})` : ''}`,
      );
      return;
    }
    clearTimeout(this.watchRestartTimer);
    this.watchRestartTimer = setTimeout(
      () => {
        this.watchRestartTimer = undefined;
        void this.serial(
          'Delta watch failed',
          async () => {
            if (this.stopped || this.conn !== 'connected' || this.watch) return;
            const r = await this.startWatch(1);
            if (!r.ok && !this.stopped && this.conn === 'connected') {
              this.scheduleWatchRestart(r.error);
            }
          },
          undefined,
        );
      },
      backoff(this.watchFailures, this.timing),
    );
    this.watchRestartTimer.unref?.();
  }

  /**
   * Replaces a stale watch (see `staleWatch`) with a new one, whose view of
   * the thread comes after the refusal. Once per stale watch.
   */
  private refreshWatch(): void {
    const stale = this.watch;
    if (!stale || this.replacingWatch === stale || this.stopped) return;
    this.replacingWatch = stale;
    void this.serial(
      'Delta watch failed',
      async () => {
        if (this.stopped || this.conn !== 'connected') return;
        if (this.watch !== stale) return;
        this.watch = undefined;
        clearTimeout(this.watchStableTimer);
        await stale.stop(this.timing.killGraceMs);
        this.recordChildren();
        if (this.stopped || this.conn !== 'connected' || this.watch) return;
        const r = await this.startWatch(this.timing.oneShotAttempts);
        if (!r.ok && !this.stopped && this.conn === 'connected') {
          this.watchLost = true;
          this.refreshStatusLine();
          this.scheduleWatchRestart(r.error);
        }
      },
      undefined,
    );
  }

  private startSender(): void {
    const threadId = this.store.state.threadId;
    if (!threadId || this.sender) return;
    const sender: Sender = new Sender({
      cli: this.cli,
      threadId,
      externalId: this.externalId(),
      source: {
        ackedThrough: () => this.store.ackedThrough,
        get: (sequence) => {
          if (this.journalBroken || this.store.isHeld(sequence)) {
            return undefined;
          }
          if (this.settleFrom !== undefined && sequence >= this.settleFrom) {
            return undefined;
          }
          const guard = this.store.state.guardFrom;
          if (guard !== undefined && sequence >= guard) return undefined;
          return this.store.get(sequence);
        },
        markSent: (sequence) => {
          try {
            this.store.markSent(sequence);
            return true;
          } catch (err) {
            this.journalFailed(err);
            return false;
          }
        },
        // What an earlier `thread append` was handed without answering may
        // not be in Delta: a turn it starts waits like a backlog's (S6.6).
        starting: () =>
          this.guard(() => this.guardBacklog(this.deltaHasThrough() + 1)),
      },
      timing: this.timing,
      hooks: {
        onReceipt: (receipt) =>
          this.guard(() => {
            this.onReceipt(receipt);
            this.refreshStatusLine(); // Delta answered: reachable again
          }),
        onRejected: (sequence, error) => {
          try {
            return this.onRejected(sender, sequence, error);
          } catch (err) {
            // Typically the journal could not be written to record the
            // replacement. The record is still the original, so a retry
            // after /delta resume is safe.
            this.guard(() =>
              this.stopSending({
                message: `Could not handle Delta's rejection of record ${sequence}: ${err instanceof Error ? err.message : String(err)}`,
                fix: `Check ${this.config.stateDir}, then /delta resume`,
              }),
            );
            return 'stop';
          }
        },
        onSequenceGap: () =>
          this.guard(() => {
            if (this.sender !== sender) return;
            this.restartInNewGeneration('Delta reported a sequence gap');
          }),
        onHalted: () =>
          this.guard(() => {
            // The net under every path above: a sender that can no longer
            // send must not be reported as connected.
            if (this.sender !== sender || this.stopped) return;
            if (this.conn !== 'connected') return; // already handled
            this.stopSending({
              message: 'Sending to Delta stopped',
              fix: '/delta resume tries again',
            });
          }),
        onFatal: (error) =>
          this.guard(() => {
            if (this.sender !== sender) return;
            if (error.retryable) {
              this.goOffline(`delta thread append: ${error.message}`);
              return;
            }
            this.setConn('error', {
              message: `Sending to Delta failed: ${error.message}`,
              fix: 'Check that `delta` works, then /delta resume',
            });
            this.nextConnectAt = this.nowFn() + this.timing.reconnectDelayMs;
            this.queueTeardown();
          }),
        onPid: () =>
          this.guard(() => {
            this.recordChildren();
            this.refreshStatusLine();
          }),
      },
    });
    this.sender = sender;
    this.receivedThrough = this.store.ackedThrough;
    sender.start();
  }

  private restartInNewGeneration(reason: string): void {
    this.setConn('connecting');
    void this.serial(
      'Delta could not start a new thread',
      async () => {
        await this.newGenerationNow(reason);
        if (this.stopped) return;
        this.conn = 'idle';
        this.nextConnectAt = 0;
        await this.connectNow();
      },
      undefined,
    );
  }

  /**
   * A receipt. A refusal is acknowledged only once its mark is in the
   * journal; while a mark can't be written, nothing from that record on is
   * acknowledged, and the refusal is kept in memory, since a resend would
   * come back `duplicate`.
   */
  private onReceipt(receipt: Receipt): void {
    const sequence = receipt.sequence;
    if (receipt.disposition === 'fenced') this.refusedSeen.add(sequence);
    if (!this.unmarked.has(sequence)) this.onFenced(receipt);
    const turn = receipt.turnSequence;
    if (receipt.disposition === 'recorded' && turn !== null) {
      this.recordedIn.set(
        turn,
        Math.max(this.recordedIn.get(turn) ?? 0, sequence),
      );
    }
    this.receivedThrough = Math.max(this.receivedThrough, sequence);
    this.retryMarks();
    this.acknowledge();
  }

  /** Acknowledges what has receipts, up to the first refusal not yet marked. */
  private acknowledge(): void {
    const first = Math.min(...this.unmarked);
    const through = Math.min(this.receivedThrough, first - 1);
    if (through <= this.store.ackedThrough) return;
    this.store.ack(through);
    if (this.store.shouldCompact()) {
      try {
        this.store.compact();
      } catch (err) {
        this.reportError('Delta journal compaction failed', err);
      }
    } else {
      this.scheduleSave();
    }
    this.finishSettle();
    this.ackWaiters = this.ackWaiters.filter((w) => {
      if (!w.done()) return true;
      w.resolve(true);
      return false;
    });
    this.refreshStatusLine();
    this.maybeDrained();
  }

  /** Writes the marks that failed before, in order; keeps trying until they are written. */
  private retryMarks(): void {
    if (this.unmarked.size === 0) return;
    for (const sequence of [...this.unmarked].sort((a, b) => a - b)) {
      try {
        this.store.markFenced(sequence);
      } catch {
        this.scheduleMarkRetry();
        return;
      }
      this.unmarked.delete(sequence);
    }
    this.markFailures = 0;
    clearTimeout(this.markRetryTimer);
    this.markRetryTimer = undefined;
  }

  private scheduleMarkRetry(): void {
    if (this.markRetryTimer || this.stopped) return;
    this.markFailures++;
    this.markRetryTimer = setTimeout(
      () => {
        this.markRetryTimer = undefined;
        this.guard(() => {
          this.retryMarks();
          this.acknowledge();
        });
      },
      backoff(this.markFailures, this.timing),
    );
    this.markRetryTimer.unref?.();
  }

  /**
   * A record Delta refused as `fenced` wrote nothing. If someone took its
   * turn over while this process ran it, that is the end of it (late output
   * of a taken-over turn stays out, as Delta intends). Otherwise it is
   * marked, before it is acknowledged, to be recorded again in a new turn;
   * a record marked earlier comes back `duplicate`, and is kept the same.
   * The watch's view of the thread is no longer trusted to release the
   * guard: it may not have reported the turn that caused the refusal yet.
   */
  private onFenced(receipt: Receipt): void {
    const sequence = receipt.sequence;
    if (this.store.isFenced(sequence)) return;
    if (receipt.disposition !== 'fenced') return;
    const turn = receipt.turnSequence;
    if (turn !== null) this.takeover(turn);
    // A partial is superseded by its message's final record, which is the
    // one that is recorded again if need be.
    if (this.store.isPartial(sequence)) return;
    const record = this.store.getRecord(sequence);
    if (!record) return;
    if (turn === null || this.takenOverTurns().has(turn)) {
      const u = record.update.sessionUpdate;
      if (u !== 'state_update' && u !== 'session_info_update') {
        this.notifyOnce(
          `dropped-${turn}`,
          'Delta: someone else took over a turn before all of it reached the thread, so the rest of that turn is not in the thread. The pi session still has it.',
          'warning',
        );
      }
      return;
    }
    this.threadIdle = false;
    this.threadSeen = false;
    this.staleWatch = this.watch;
    try {
      this.store.markFenced(sequence);
    } catch (err) {
      this.unmarked.add(sequence);
      this.notifyOnce(
        'fence-mark',
        `Delta: Cannot write the Delta journal (${err instanceof Error ? err.message : String(err)}). What Delta refused is kept and the journal is tried again; if pi exits first, resuming the session sends it again.`,
        'error',
      );
    }
    // Possibly an update to a call Delta already has (`resolveKnownCalls`).
    // pi's own run never updates a call another turn stored, so there it
    // was a takeover, handled above.
    let until = this.store.state.sentThrough + 1;
    if (
      record.update.sessionUpdate === 'tool_call_update' &&
      turn !== this.currentTurn()
    ) {
      this.maybeKnown.set(sequence, turn);
      for (const r of this.store.unacked()) {
        if (r.turnSequence === turn) until = Math.max(until, r.sequence + 1);
      }
    }
    // Nothing more is handed until what was handed (and the rest of that
    // turn) has its receipts, so the refused records are recorded again
    // ahead of what follows.
    if (!this.openLive()) {
      this.settleFrom = Math.max(this.settleFrom ?? 0, until);
    }
  }

  private onRejected(
    sender: Sender,
    sequence: number,
    error: DeltaError,
  ): 'restart' | 'stop' {
    if (this.sender !== sender) return 'stop';
    const line = this.store.get(sequence);
    if (line !== undefined) this.store.writeRejected(line, error);
    if (THREAD_LEVEL_CODES.has(error.code) || line === undefined) {
      if (error.code === 'not_shared' && !this.repairTried) {
        // Creating again with the organization and visibility repairs it.
        this.repairTried = true;
        this.setConn('connecting');
        void this.serial(
          'Delta reconnect failed',
          async () => {
            await this.teardownNow();
            if (this.stopped) return;
            this.conn = 'idle';
            this.nextConnectAt = 0;
            await this.connectNow();
          },
          undefined,
        );
        return 'stop';
      }
      this.stopSending({
        message: `Delta refused the thread: ${error.message}`,
        fix:
          error.code === 'reload_required'
            ? 'Open the thread in the Delta app and choose Fork & Restore or Discard Changes, then /delta resume'
            : 'Then /delta resume',
      });
      return 'stop';
    }
    const record = JSON.parse(line) as DeltaRecord;
    if (this.store.isPartial(sequence)) {
      // A partial changes nothing about the turn: skip it quietly. Its
      // message's final record follows, and is reported if it fails too.
      this.store.replace({
        schemaVersion: 1,
        sequence,
        update: titleUpdate(this.store.state.titleSent),
      });
      return 'restart';
    }
    if (isRunningRecord(record)) {
      // Later records reference this turn; tombstoning it would break them.
      this.stopSending({
        message: `Delta rejected the start of a turn (record ${sequence}): ${error.message}`,
        fix: `See ${this.store.rejectedFile}; /delta resume retries`,
      });
      return 'stop';
    }
    const turn = record.turnSequence;
    if (
      isIdleRecord(record) &&
      turn !== undefined &&
      this.idleRetried.has(turn)
    ) {
      this.stopSending({
        message: `Delta rejected the end of a turn twice (record ${sequence}): ${error.message}`,
        fix: `See ${this.store.rejectedFile}; /delta resume retries`,
      });
      return 'stop';
    }
    // Keep the numbering intact with a record that is always accepted and
    // has no visible effect.
    this.store.replace({
      schemaVersion: 1,
      sequence,
      update: titleUpdate(this.store.state.titleSent),
    });
    if (isIdleRecord(record) && turn !== undefined) {
      // Without an idle the turn would stay running in Delta: end it again
      // with the plainest idle there is.
      this.idleRetried.add(turn);
      this.journal({sessionUpdate: 'state_update', state: 'idle'}, turn);
    }
    this.notifyOnce(
      'rejected',
      `Delta rejected a record (${error.message}); it was skipped and saved to ${this.store.rejectedFile}.`,
      'warning',
    );
    return 'restart';
  }

  /** An error that waiting won't fix: stop until /delta resume. */
  private stopSending(error: StatusError): void {
    this.setConn('error', error);
    this.nextConnectAt = Number.POSITIVE_INFINITY;
    this.queueTeardown();
  }

  private async startMount(): Promise<void> {
    const threadId = this.store.state.threadId;
    const checkout = this.checkout;
    if (!threadId || !checkout || this.mount || this.stopped) return;
    const mount = new MountManager({
      cli: this.cli,
      checkout,
      organization: this.store.state.organizationId,
      binding: {
        get: () => this.store.state.worktree,
        set: (binding) => {
          if (this.stopped || this.mount !== mount) return;
          this.store.state.worktree = binding;
          this.save();
        },
        candidate: () => this.store.state.worktreeCandidate,
        setCandidate: (reference) => {
          if (this.stopped || this.mount !== mount) return;
          this.store.state.worktreeCandidate = reference;
          this.save();
        },
      },
      timing: this.timing,
      onChange: () =>
        this.guard(() => {
          if (this.mount !== mount) return;
          this.lastMount = {state: mount.state, reason: mount.reason};
          if (mount.state === 'mounted') this.mountRestarts = 0;
          const passing = mount.state === 'failed' && mount.mayPass;
          if (passing) this.scheduleMountRestart(mount);
          // While Delta is shown as out of reach, that says it already.
          if (this.shownConn() !== 'offline') {
            this.announceFileSync(mount.state, mount.reason, passing);
          }
          this.refreshStatusLine();
        }),
      onPid: () => this.guard(() => this.recordChildren()),
      onAttached: () =>
        this.guard(() => {
          if (this.mount === mount) this.notifyChildren();
        }),
    });
    this.mount = mount;
    await mount.start(threadId);
  }

  /**
   * Starts a mount that failed in a way that can pass by itself again,
   * after the same growing wait as a reconnect, for as long as the session
   * stays connected.
   */
  private scheduleMountRestart(mount: MountManager): void {
    if (this.stopped || this.closing) return;
    this.mountRestarts++;
    const delay = backoff(this.mountRestarts, {
      ...this.timing,
      retryMaxMs: this.timing.reconnectMaxMs,
    });
    clearTimeout(this.mountRestartTimer);
    // Cleared by `teardownNow` and at shutdown.
    this.mountRestartTimer = setTimeout(() => {
      this.mountRestartTimer = undefined;
      void this.serial(
        'Delta mount failed',
        async () => {
          if (this.stopped || this.closing || this.mount !== mount) return;
          if (mount.state !== 'failed' || this.conn !== 'connected') return;
          this.mount = undefined;
          await mount.stop();
          this.recordChildren();
          if (this.stopped || this.closing || this.mount) return;
          if (this.conn !== 'connected') return;
          this.startMountInBackground();
        },
        undefined,
      );
    }, delay);
    this.mountRestartTimer.unref?.();
  }

  /** Whether file sync is off in a checkout that could have had it. */
  private fileSyncOff(): boolean {
    const state = this.mount?.state ?? this.lastMount.state;
    return (
      this.checkout?.hasRemote === true &&
      (state === 'failed' || state === 'unavailable')
    );
  }

  private announceFileSync(
    state: MountState,
    reason: string | undefined,
    passing = false,
  ) {
    if (!this.checkout?.hasRemote) return;
    if (state !== 'failed' && state !== 'unavailable') return;
    this.notifyOnce(
      'file-sync',
      `Delta: file sync is off (${reason ?? 'the mount failed'})${passing ? '; pi keeps trying to start it' : ''}. The conversation still syncs.`,
      'warning',
    );
  }

  private recordChildren(): void {
    if (this.inert) return;
    const children: ChildRecord[] = [];
    const watch = this.watch;
    if (watch?.pid) {
      children.push({pid: watch.pid, kind: 'watch', target: watch.threadId});
    }
    const appendPid = this.sender?.pid;
    const threadId = this.store.state.threadId;
    if (appendPid && threadId) {
      children.push({pid: appendPid, kind: 'append', target: threadId});
    }
    const mounted = this.mount?.childInfo;
    if (mounted) {
      children.push({
        pid: mounted.pid,
        kind: 'mount',
        target: mounted.reference,
      });
    }
    this.store.state.owner = {pid: this.pid, children};
    this.save();
  }

  /** Stops the sender first (its last receipts arrive), then watch and mount. */
  private async teardownNow(): Promise<void> {
    const {sender, watch, mount} = this;
    this.sender = undefined;
    this.watch = undefined;
    this.mount = undefined;
    this.settleFrom = undefined;
    this.threadIdle = false;
    this.watchLost = false;
    clearTimeout(this.watchRestartTimer);
    this.watchRestartTimer = undefined;
    clearTimeout(this.mountRestartTimer);
    this.mountRestartTimer = undefined;
    clearTimeout(this.watchStableTimer);
    // Ended while the mount is still up, so the edits already made land.
    const captures = this.capture.endAll();
    if (sender) await sender.stop(this.timing.killGraceMs);
    await captures;
    await Promise.all([watch?.stop(this.timing.killGraceMs), mount?.stop()]);
    if (mount) {
      this.lastMount = {
        state:
          mount.state === 'mounted' || mount.state === 'starting'
            ? 'off'
            : mount.state,
        reason: mount.reason,
      };
    }
    this.recordChildren();
    this.refreshStatusLine();
  }

  // -------------------------------------------------------------------------
  // Takeover

  private takeover(turnSequence: number): void {
    const open = this.store.state.openTurn;
    if (!open || open.superseded || open.sequence !== turnSequence) return;
    open.superseded = true;
    // A tool may take a while to stop, and its edits are no longer this turn's.
    void this.capture.endAll();
    this.store.state.supersededTurns = [
      ...(this.store.state.supersededTurns ?? []),
      turnSequence,
    ].slice(-20);
    this.save();
    if (this.runActive) {
      this.withHost((host) => {
        if (!host.isIdle()) host.abort();
      });
    }
    this.notifyOnce(
      `takeover-${turnSequence}`,
      'Delta: someone else took over this turn in the shared thread, so pi stopped.',
      'warning',
    );
    this.refreshStatusLine();
  }

  // -------------------------------------------------------------------------
  // Remote activity

  private deliverContext(batch: ContextBatch): Delivery {
    const host = this.host;
    if (!host || this.stopped) return 'deferred';
    try {
      if (this.runActive) {
        // Held until the run settles, then appended. Steering it into the run
        // would make the model answer it, and Delta's rule is that remote
        // activity never starts work here; a run being aborted after a
        // takeover would also swallow a steer.
        this.notifyOnce(
          `held-${this.store.state.openTurn?.sequence ?? 'run'}`,
          'Delta: activity from the shared thread arrived. It is added to the transcript when this run finishes.',
          'info',
        );
        return 'deferred';
      }
      if (host.isIdle()) {
        host.sendContext(batch, 'append');
        return 'append';
      }
      return 'deferred'; // compacting, or between prompt and agent_start
    } catch {
      return 'deferred';
    }
  }

  // -------------------------------------------------------------------------
  // Controller API for /delta (plain results; never touches UI)

  pause(): ActionResult {
    if (this.inert) return this.inactiveResult();
    const state = this.store.state;
    if (state.paused) return {ok: true, message: 'Delta is already paused.'};
    state.paused = true;
    this.save();
    if (this.runActive && state.openTurn) {
      this.pausePending = true;
      this.refreshStatusLine();
      return {
        ok: true,
        message: 'Delta will pause when the current turn finishes.',
      };
    }
    this.pauseTakesEffect();
    return {
      ok: true,
      message: 'Delta paused.',
    };
  }

  /**
   * From now on records are journalled held. Then (in the queue) sends what
   * came before, bounded, and stops the sender, watch and mount.
   */
  private pauseTakesEffect(): void {
    this.pausePending = false;
    void this.serial('Delta pause failed', () => this.pauseNow(), undefined);
    this.refreshStatusLine();
    // Subagents' edits no longer sync: none of their tool calls waits.
    this.notifyChildren();
  }

  private async pauseNow(): Promise<void> {
    if (!this.store.state.paused || this.stopped) return;
    if (this.flushable() > 0) {
      // What came before the pause still goes, so the open turn reads
      // finished. This connection sends; it never mounts the checkout.
      this.pauseDraining = true;
      try {
        if (!this.sender && this.mode) {
          await this.connectNow({mount: false});
        }
        if (this.sender && this.store.state.paused && !this.stopped) {
          await this.waitUntil(
            () => this.flushable() === 0,
            this.timing.pauseDrainMs,
          );
        }
      } finally {
        this.pauseDraining = false;
      }
    }
    if (!this.store.state.paused || this.stopped) return; // resumed meanwhile
    await this.teardownNow();
    if (this.store.state.paused && !this.stopped) this.setConn('paused');
  }

  resume(): ActionResult {
    if (this.inert) return this.inactiveResult();
    const state = this.store.state;
    const wasPaused = state.paused;
    state.paused = false;
    this.pausePending = false;
    this.save();
    if (this.journalBroken) {
      return {
        ok: false,
        message:
          `${this.error?.message ?? 'The Delta journal cannot be written'}. ${this.error?.fix ?? ''}`.trim(),
      };
    }
    try {
      this.store.releaseHeld();
    } catch (err) {
      this.journalFailed(err);
      return {
        ok: false,
        message:
          `${this.error?.message ?? 'The Delta journal cannot be written'}. ${this.error?.fix ?? ''}`.trim(),
      };
    }
    this.nextConnectAt = 0;
    this.compatChecked = false;
    this.repairTried = false;
    this.watchFailures = 0;
    this.reconnectFailures = 0;
    clearTimeout(this.reconnectTimer);
    // A sender that can't send, or a connection that has lost Delta, is
    // replaced at once, whatever the connection says.
    const broken =
      (this.sender !== undefined && !this.sender.canSend) || this.linkDown();
    if (broken) this.queueTeardown();
    if (
      (broken || !(this.conn === 'connected' && this.sender?.canSend)) &&
      this.conn !== 'connecting'
    ) {
      this.error = undefined;
      this.settleIdleState();
    }
    // Records that were held, if the sender is still up.
    this.sender?.pump();
    // Queued after any pause still tearing down, so it reconnects after it.
    void this.connect();
    this.refreshStatusLine();
    return {
      ok: true,
      message: wasPaused
        ? 'Delta resumed.'
        : 'Delta is not paused; retrying the connection.',
    };
  }

  async share(target: ShareTarget): Promise<ActionResult> {
    if (this.inert) return this.inactiveResult();
    if (target.kind === 'emails' && target.emails.length === 0) {
      return {ok: false, message: 'No email addresses given.'};
    }
    const state = this.store.state;
    if (target.kind !== 'emails') {
      // Kept for every thread this session creates from now on.
      state.visibilityChoice =
        target.kind === 'private' ? 'private' : 'organization';
      this.save();
    }
    await this.modeReady;
    state.shared = true;
    this.save();
    if (!state.threadId) {
      this.nextConnectAt = 0;
      if (state.paused) {
        await this.serial(
          'Delta thread creation failed',
          () => this.ensureThread(),
          false,
        );
      } else await this.connect();
    } else {
      this.maybeConnect();
    }
    const threadId = this.store.state.threadId;
    if (!threadId) {
      return {
        ok: false,
        message: this.error
          ? `${this.error.message}${this.error.fix ? `. ${this.error.fix}` : ''}`
          : 'Could not create the Delta thread.',
      };
    }
    let result: CliResult<Record<string, unknown>> | undefined;
    if (target.kind === 'organization') {
      // From here on it may be visible to the organization.
      this.store.state.audience = 'organization';
      this.save();
      this.refreshStatusLine();
      result = await this.call(() => this.cli.threadShare(threadId));
    } else if (target.kind === 'emails') {
      result = await this.call(() =>
        this.cli.threadInvite(threadId, target.emails),
      );
    } else {
      const made = await this.makePrivate(threadId, '/delta share private');
      if (!made.ok) {
        return {
          ok: false,
          message: made.message,
          url: this.store.state.url,
          visibility: this.store.state.visibility,
          details: made.details,
        };
      }
    }
    if (result && !result.ok) {
      await this.refreshStatus();
      const what =
        target.kind === 'organization'
          ? 'share the thread with your organization'
          : 'send the invitation';
      const again = result.error.retryable
        ? ` Run /delta share again when Delta can be reached.`
        : '';
      return {
        ok: false,
        message: `Delta could not ${what} (${result.error.message}).${again} /delta status says who can see the thread.`,
        details: result.error,
      };
    }
    // The link exists only once the first upload has finished.
    await this.waitForLink();
    const visibility = this.store.state.visibility;
    if (target.kind === 'private' && visibility === 'organization') {
      return {
        ok: false,
        message:
          'Delta still reports the thread as visible to your organization. Try /delta unshare.',
        url: this.store.state.url,
        visibility,
      };
    }
    const invited =
      target.kind === 'emails'
        ? describeInvite(target.emails, result?.ok ? result.value : undefined)
        : undefined;
    const message =
      target.kind === 'organization'
        ? 'Shared with your organization.'
        : (invited?.message ?? 'Syncing privately.');
    return {
      ok: invited?.ok ?? true,
      message,
      url:
        this.store.state.url ?? pickUrl(result?.ok ? result.value : undefined),
      visibility,
      details: result?.ok ? result.value : undefined,
    };
  }

  /** Refreshes status until the thread has a link, for up to `shareLinkWaitMs`. */
  private async waitForLink(): Promise<void> {
    const deadline = this.nowFn() + this.timing.shareLinkWaitMs;
    for (;;) {
      await this.refreshStatus();
      const left = deadline - this.nowFn();
      if (this.store.state.url || this.stopped || left <= 0) return;
      await sleep(Math.min(250, left), this.halt.signal);
    }
  }

  async unshare(): Promise<ActionResult> {
    if (this.inert) return this.inactiveResult();
    this.store.state.visibilityChoice = 'private';
    this.save();
    const threadId = this.store.state.threadId;
    if (!threadId)
      return {ok: false, message: 'This session has no Delta thread.'};
    // Reported as `makePrivate` found it, with no read after.
    const made = await this.makePrivate(threadId, '/delta unshare');
    if (!made.ok) {
      return {ok: false, message: made.message, details: made.details};
    }
    return {
      ok: true,
      message:
        'The thread is private again. Invited people keep access, and syncing continues.',
      url: this.store.state.url,
      visibility: this.store.state.visibility,
      details: made.details,
    };
  }

  /**
   * Makes the thread private, deciding only by what Delta says now, never by
   * what this session remembers: the thread can have been shared from the
   * Delta app or another session. It is private when `thread status` says so;
   * when this session created it private and Delta shows it has no Cloud
   * record yet (local only, or its upload still queued), so nobody can have
   * shared it; or once `thread unshare` succeeded and a status read after it
   * doesn't say `organization`. Otherwise it is unshared once Delta reports
   * it uploaded (Delta refuses `unshare` before its Cloud record exists),
   * waiting up to `uploadWaitMs` for that. A status that doesn't give the
   * visibility of an uploaded thread proves nothing. Success is never
   * reported unless it is known.
   */
  private async makePrivate(
    threadId: string,
    retry: string,
  ): Promise<
    | {ok: true; details?: unknown}
    | {ok: false; message: string; details?: unknown}
  > {
    const state = this.store.state;
    const created = state.createdVisibility === 'private';
    const read = () =>
      this.call(() => this.cli.threadStatus(threadId, this.externalId()));
    const isPrivate = (details?: unknown) => {
      state.audience = 'private';
      this.save();
      this.refreshStatusLine();
      return {ok: true as const, details};
    };
    // Every failure says so: whatever this session remembers, the thread
    // can have been shared from the Delta app or another session.
    const unconfirmed = (why: string, details?: unknown, again = true) => ({
      ok: false as const,
      message: `${why}, so the thread may still be visible to your organization.${again ? ` Run ${retry} again in a minute.` : ''}`,
      details,
    });
    const shuttingDown = () =>
      unconfirmed(
        'pi is shutting down before Delta confirmed the thread private',
        undefined,
        false,
      );
    const deadline = this.nowFn() + this.timing.uploadWaitMs;
    for (let first = true; ; first = false) {
      const status = await read();
      if (this.stopped) return shuttingDown();
      if (status.ok) {
        this.applyThreadStatus(status.value);
        const v = status.value;
        if (v.visibility === 'private') return isPrivate();
        const noCloudRecord =
          v.visibility !== 'organization' &&
          (v.access?.state === 'local_only' || v.upload?.state === 'queued');
        if (created && noCloudRecord) return isPrivate();
        if (v.upload?.state === 'uploaded') break;
      } else if (first) {
        return unconfirmed(
          `Delta could not be asked whether this thread is private (${status.error.message})`,
          status.error,
        );
      }
      const left = deadline - this.nowFn();
      if (left <= 0) {
        return unconfirmed(
          "This thread could not be confirmed private, because Delta hasn't finished uploading it",
        );
      }
      await sleep(Math.min(250, left), this.halt.signal);
    }
    const result = await this.call(() => this.cli.threadUnshare(threadId));
    if (this.stopped) return shuttingDown();
    if (!result.ok) {
      const noRecord =
        result.error.code === 'not_shared' ||
        /no Cloud record/i.test(result.error.message);
      // Created private, and Delta says it has no Cloud record: private.
      if (noRecord && created) return isPrivate();
      return unconfirmed(
        `Delta did not make the thread private (${result.error.message})`,
        result.error,
        result.error.retryable,
      );
    }
    // Confirm: the visibility seen before the unshare is stale now.
    state.visibility = undefined;
    const confirmed = await read();
    if (this.stopped) return shuttingDown();
    if (!confirmed.ok) {
      return unconfirmed(
        `Delta accepted the unshare, but could not be asked to confirm that the thread is private (${confirmed.error.message})`,
        confirmed.error,
      );
    }
    this.applyThreadStatus(confirmed.value);
    if (confirmed.value.visibility === 'organization') {
      return {
        ok: false,
        message: `Delta still reports the thread as visible to your organization. Run ${retry} again.`,
      };
    }
    return isPrivate(result.value);
  }

  /** Asks Delta for the thread's URL, visibility and upload state. */
  async refreshStatus(): Promise<StatusSnapshot> {
    const threadId = this.store.state.threadId;
    if (threadId && !this.inert && !this.stopped) {
      const status = await this.cli.threadStatus(threadId, this.externalId());
      if (status.ok && !this.stopped) this.applyThreadStatus(status.value);
    }
    return this.status();
  }

  status(): StatusSnapshot {
    const state = this.store.state;
    return {
      enabled: true,
      mode: this.mode?.mode,
      modeReason: this.mode?.reason,
      continuing: !this.inert && this.continuing(),
      connection: this.shownConn(),
      error: this.error,
      threadId: state.threadId,
      externalId: this.externalId(),
      generation: state.generation,
      url: state.url,
      visibility: state.visibility,
      upload: this.upload,
      access: this.access,
      queued: this.store.queued,
      // While Delta can't be reached, that is what the records wait for.
      waitingForTurn:
        state.guardFrom !== undefined && this.shownConn() === 'connected',
      mount: {
        state: this.mount?.state ?? this.lastMount.state,
        reason: this.mount?.reason ?? this.lastMount.reason,
        reference: this.mount?.reference ?? state.worktree?.reference,
      },
      hasCheckout: this.checkout?.hasRemote === true,
      attribution: this.capture.attribution(!this.inert && this.filesSyncing()),
      subagents: this.subagentInfo(),
      paused: state.paused,
      pausePending: this.pausePending,
      openTurn: state.openTurn ? {...state.openTurn} : undefined,
      ownedElsewhere: this.ownerPid !== undefined,
      ownerPid: this.ownerPid,
      subagentSession: this.subagentSession,
      remoteActivity: this.config.remoteActivity,
      pendingRemoteItems: this.inbox.pendingCount(),
    };
  }

  /** A short string for the footer indicator. */
  /**
   * The footer text: the mark, then the state as one symbol or in words (the
   * `footer` setting), then the count of records waiting to be sent when
   * that is worth showing. `/delta status` has the detail.
   */
  statusLine(): string | undefined {
    if (this.stopped) return undefined;
    const queued = this.store.queued;
    let state: FooterState;
    let waiting = 0;
    if (this.ownerPid !== undefined) state = 'elsewhere';
    else if (this.store.state.paused) {
      state = this.pausePending ? 'pausing' : 'paused';
      if (!this.pausePending) waiting = queued;
    } else {
      switch (this.shownConn()) {
        case 'manual':
          state = 'manual';
          break;
        case 'idle':
          state = 'idle';
          break;
        case 'not_installed':
          state = 'notInstalled';
          break;
        case 'connecting':
          state = 'connecting';
          break;
        case 'connected':
          // `audience` is what the session last learned: it also turns to
          // organization when a share is only under way, and misses a
          // share made elsewhere until Delta is next asked.
          if (this.store.state.audience === 'organization') {
            state = this.fileSyncOff()
              ? 'conversationOnlyOrganization'
              : 'syncedOrganization';
          } else state = this.fileSyncOff() ? 'conversationOnly' : 'synced';
          if (queued >= 10) waiting = queued;
          break;
        case 'offline':
          state = 'offline';
          waiting = queued;
          break;
        case 'signed_out':
          state = 'signedOut';
          break;
        case 'incompatible':
          state = 'incompatible';
          break;
        case 'error':
          state = 'error';
          break;
        default:
          return undefined;
      }
    }
    if (this.config.footer === 'words') {
      const count = waiting > 0 ? ` (${waiting} queued)` : '';
      return `${FOOTER_MARK} ${FOOTER_WORDS[state]}${count}`;
    }
    return FOOTER_MARK + FOOTER_SYMBOL[state] + (waiting > 0 ? waiting : '');
  }

  private inactiveResult(): ActionResult {
    return {
      ok: false,
      message: this.ownerPid
        ? `Another pi process (PID ${this.ownerPid}) is syncing this session to Delta.`
        : (this.error?.message ?? 'Delta is not active in this session.'),
    };
  }

  // -------------------------------------------------------------------------
  // Shutdown

  async shutdown(): Promise<void> {
    if (this.stopped || this.closing) return;
    this.closing = true;
    try {
      this.inbox.close();
      clearTimeout(this.reconnectTimer);
      if (!this.inert) {
        await this.capture.close(); // before `cli.close` would kill its `stop`
        await this.flushForShutdown(this.nowFn() + this.timing.shutdownFlushMs);
        // Nothing is said where `delta` can't be run (S3.5).
        const report =
          !this.journalBroken && !this.deltaMissing && this.sendingAllowed();
        this.markStopped();
        this.cli.close();
        // Let a running operation notice; then stop whatever is left.
        await raceTimeout(this.opChain, this.timing.killGraceMs, undefined);
        await this.teardownNow();
        clearTimeout(this.saveTimer);
        const unsent = this.store.queued;
        if (report && unsent > 0) {
          const waiting = this.store.state.guardFrom !== undefined;
          try {
            this.stderr(
              `Delta: ${unsent} record${unsent === 1 ? '' : 's'} of this session ${unsent === 1 ? 'was' : 'were'} not sent. Resuming the session sends ${unsent === 1 ? 'it' : 'them'}${waiting ? ', once nobody else is running a turn in the thread' : ''}; what belongs to a turn Delta has closed since is recorded as a new turn.`,
            );
          } catch {
            // nowhere to report it
          }
        }
        try {
          this.store.state.owner = {pid: this.pid, children: []};
          this.store.compact();
        } catch (err) {
          this.reportError('Delta state write failed', err);
        }
        this.store.freeze();
        this.store.releaseLock();
      }
    } finally {
      this.markStopped();
      clearTimeout(this.reconnectTimer);
      clearTimeout(this.saveTimer);
      for (const w of this.ackWaiters) w.resolve(false);
      this.ackWaiters = [];
      process.off('exit', this.exitBackstop);
      this.child?.parent.childListeners.delete(this.parentChanged);
      this.withHost((host) => host.setStatus(undefined));
      this.host = undefined;
    }
  }

  /**
   * Waits, until `deadline`, until nothing sendable (everything but held
   * records) is unacknowledged, connecting first if a connection is due.
   * Checked afresh each time round: a replaced `idle` or a new generation
   * adds records. Returns early when waiting can't help.
   */
  private async flushForShutdown(deadline: number): Promise<void> {
    const left = () => deadline - this.nowFn();
    if (left() > 0) await raceTimeout(this.modeReady, left(), undefined);
    for (;;) {
      if (this.flushable() === 0) return;
      if (left() <= 0 || this.shutdownGivesUp()) return;
      this.maybeConnect();
      await this.waitUntil(() => this.flushable() === 0, Math.min(50, left()));
    }
  }

  private shutdownGivesUp(): boolean {
    if (this.journalBroken) return true;
    // A refusal whose mark can't be written holds back every acknowledgement
    // after it; resuming the session sends it again.
    this.retryMarks();
    if (this.unmarked.size > 0) return true;
    const child = this.child;
    // Where the parent can't send, its subagents can't either.
    if (child && GIVE_UP_STATES.has(child.parent.conn)) return true;
    if (child && !this.store.state.threadId) {
      // Waiting for the parent's thread helps only while the parent waits.
      const parent = child.parent;
      if (
        !parent.store.state.threadId &&
        (parent.stopped || parent.shutdownGivesUp())
      ) {
        return true;
      }
    }
    const state = this.store.state;
    if (state.paused && !this.pausePending) return !this.sender;
    if (!this.mode) return true;
    if (!this.sendingAllowed()) return true;
    if (GIVE_UP_STATES.has(this.conn)) return true;
    if (this.sender && this.sender.consecutiveFailures >= 2) return true;
    if (
      !this.sender &&
      !this.connectQueued &&
      this.nowFn() < this.nextConnectAt
    ) {
      return true;
    }
    return false;
  }

  /** Resolves true once `done()` holds after a receipt, false at the timeout. */
  private waitUntil(done: () => boolean, timeoutMs: number): Promise<boolean> {
    if (done()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const waiter = {
        done,
        resolve: (ok: boolean) => {
          clearTimeout(timer);
          resolve(ok);
        },
      };
      // Cleared when the waiter resolves; shutdown resolves every waiter.
      const timer = setTimeout(() => {
        this.ackWaiters = this.ackWaiters.filter((w) => w !== waiter);
        resolve(false);
      }, timeoutMs);
      this.ackWaiters.push(waiter);
    });
  }

  // -------------------------------------------------------------------------
  // Plumbing

  private markStopped(): void {
    this.stopped = true;
    clearTimeout(this.markRetryTimer);
    this.markRetryTimer = undefined;
    clearTimeout(this.mountRestartTimer);
    this.mountRestartTimer = undefined;
    this.halt.abort();
    // Nothing is set up any more: no tool call waits for it.
    this.releaseConnWaiters();
  }

  private setConn(conn: ConnectionState, error?: StatusError): void {
    const retrying = conn === 'connecting' && this.outage;
    this.conn = conn;
    // A try to reconnect keeps saying why Delta couldn't be reached.
    if (!retrying) this.error = error;
    if (conn === 'offline') this.outage = true;
    else if (conn !== 'connecting') this.outage = false;
    if (conn === 'not_installed') this.deltaMissing = true;
    else if (conn === 'connected') this.deltaMissing = false;
    this.wakeWaiters();
    if (
      error &&
      (conn === 'error' || conn === 'signed_out' || conn === 'incompatible')
    ) {
      this.notifyOnce(
        `conn-${conn}-${error.message}`,
        `Delta: ${error.message}${error.fix ? `. ${error.fix}` : ''}`,
        conn === 'error' ? 'error' : 'warning',
      );
    }
    this.refreshStatusLine();
  }

  /** Wakes the tool calls waiting for a subagent's setup, once it is over. */
  private wakeWaiters(): void {
    if (!this.childSettingUp()) this.releaseConnWaiters();
  }

  private releaseConnWaiters(): void {
    if (this.connWaiters.size === 0) return;
    const waiters = [...this.connWaiters];
    this.connWaiters.clear();
    for (const waiter of waiters) waiter();
  }

  private refreshStatusLine(): void {
    const line = this.statusLine();
    if (line === this.lastStatusLine) return;
    this.lastStatusLine = line;
    this.withHost((host) => host.setStatus(line));
  }

  private scheduleSave(): void {
    if (this.inert || this.saveTimer || this.stopped) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      if (!this.stopped) this.save();
    }, this.timing.saveDelayMs);
    this.saveTimer.unref?.();
  }

  private withHost(fn: (host: Host) => void): void {
    const host = this.host;
    if (!host) return;
    try {
      fn(host);
    } catch {
      // A stale ctx after /new, /resume, /fork or /reload throws.
    }
  }

  private notifyOnce(
    key: string,
    message: string,
    level: 'info' | 'warning' | 'error',
  ): void {
    if (this.notified.has(key)) return;
    this.notified.add(key);
    this.withHost((host) => host.notify(message, level));
  }

  private reportError(context: string, err: unknown): void {
    this.notifyOnce(
      `err-${context}`,
      `${context}: ${err instanceof Error ? err.message : String(err)}`,
      'error',
    );
  }

  private guard(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.reportError('Delta extension error', err);
    }
  }
}

/**
 * What `thread invite` did, address by address. The command exits 0 and
 * prints `"operation":"invited"` even when it invited nobody; only its
 * `results` say who was invited, in no particular order.
 */
export function describeInvite(
  emails: readonly string[],
  value: Record<string, unknown> | undefined,
): {ok: boolean; message: string} {
  const results = Array.isArray(value?.results) ? value.results : undefined;
  if (!results) {
    return {
      ok: true,
      message: `Asked Delta to invite ${emails.join(', ')}. It didn't say who was invited, so check in Delta.`,
    };
  }
  const invited: string[] = [];
  const failed: string[] = [];
  const seen = new Set<string>();
  for (const entry of results) {
    if (typeof entry !== 'object' || entry === null) continue;
    const r = entry as Record<string, unknown>;
    const email = typeof r.email === 'string' ? r.email : undefined;
    if (!email) continue;
    seen.add(email);
    if (r.status === 'invited') invited.push(email);
    else if (r.reason === 'already_invited') {
      failed.push(`${email} (already invited)`);
    } else {
      const why =
        typeof r.message === 'string'
          ? r.message
          : typeof r.reason === 'string'
            ? r.reason
            : 'no reason given';
      failed.push(`${email} (${why})`);
    }
  }
  for (const email of emails) {
    if (!seen.has(email)) failed.push(`${email} (Delta reported nothing)`);
  }
  const parts: string[] = [];
  if (invited.length > 0) parts.push(`Invited ${invited.join(', ')}.`);
  if (failed.length > 0) parts.push(`Not invited: ${failed.join('; ')}.`);
  if (parts.length === 0) parts.push('Delta invited nobody.');
  return {ok: invited.length > 0, message: parts.join(' ')};
}

function pickUrl(
  value: Record<string, unknown> | undefined,
): string | undefined {
  return typeof value?.url === 'string' ? value.url : undefined;
}
