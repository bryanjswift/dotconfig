// Records the conversations of subagents (`@nicknisi/pi-subagents`, started
// by its `dispatch` tool or an inline task) as child threads of this
// session's thread.
//
// Subagents run inside this pi process, each in a pi session of its own that
// loads none of pi's extensions. The package loads into each one the inline
// extensions registered in a map on `globalThis` (what `pi-shared`'s
// `childExtensions()` returns). This registers one there when the session
// starts, under a key of the session's own, and removes it when it shuts
// down. Nothing here imports the package.
//
// `pi-shared` makes the map only when something first asks for it, which can
// be as late as the moment it loads the first subagent's extensions. So the
// map can't be waited for: when nothing has made it yet, it is made here the
// way `pi-shared` makes it, and `pi-shared` then uses this one. That doesn't
// depend on whether the package seems to be loaded, which can only be
// guessed: where nothing starts subagents, the factory is never called. The
// guess only words `/delta status` while no subagent has been seen.
//
// A subagent that loads its extensions before this session has started here
// loads the stand-in `subagent-standby.ts` registers when pi loads the
// extension instead; the stand-in hands what it held to this recorder's
// factory when the session starts.
//
// A subagent belongs to this session when its session's header names this
// session's file as `parentSession`; others are ignored. Whether it is
// recorded is decided once, when its run starts, and never changes:
//
// - recorded when this session syncs then (it has, or is in a mode that will
//   get, a thread, and it is neither paused nor pausing): it is recorded
//   until it finishes, whatever this session does later. `/delta pause` here
//   pauses this session's thread, not the subagent's;
// - otherwise nothing: no journal, no state file, no thread later.
//
// Its run starts at its first event other than a prompt: pi may refuse a
// prompt (no model, no auth) and run nothing, and the prompt can be
// submitted again later. Whether this session is paused or pausing is taken
// at that moment (`startedPaused`), whether or not the mode is known yet, and
// whether it syncs once the mode is known: its events wait in memory until
// then. A pause that comes between the start and the mode doesn't stop the
// subagent, and a resume doesn't start it. One whose run hasn't started when
// the mode becomes known is decided when it starts. A run pi resumes keeps
// the decision it got when it started: recorded when it has state here, not
// otherwise.
//
// A recorded subagent gets a controller of its own: a `DeltaSession` with
// `child` set, under the subagent's pi session ID, with the same records,
// journal, sender, producer watch, turn protocol, crash recovery and edit
// capture as this session (see `role-subagent.ts` for what differs). Its
// thread is created under this session's thread, waiting for that one to
// exist (this session makes it for the subagent's records if it may), and its
// audience follows this one's: nothing here shares or unshares it. Once its
// run has settled and Delta has everything, the controller shuts down, which
// stops its watch and `thread append`; a later prompt to the same subagent
// starts it again, also one that comes while it is shutting down (events wait
// for that). A child thread stays under the thread it was created under when
// this session moves to a new one. A subagent's `delta` commands run in this
// session's directory, since pi removes a cancelled subagent's own checkout
// before its records are sent.
//
// At `session_shutdown` (which pi runs before the subagents package aborts
// the subagents) every subagent's open turn is closed as cancelled and its
// records are flushed, within the same `shutdownFlushMs` as this session's.
// Records left unsent stay in the subagent's journal; the next time this
// session starts they are sent (`subagentLeftovers`), and a run pi resumes
// continues the same thread.
//
// Subagents are quiet: no footer, no context delivered to them, and of their
// problems at most one notice per session. Every handler is guarded, so
// nothing here can stop a subagent from loading or running.

import {realpathSync} from 'node:fs';
import path from 'node:path';
import {types} from 'node:util';
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
} from '@earendil-works/pi-coding-agent';
import type {DeltaConfig} from './config.ts';
import {savedChildState, subagentLeftovers} from './housekeeping.ts';
import {raceTimeout} from './processes.ts';
import {deriveTitle, type PiMessage} from './records.ts';
import {
  DEFAULT_TIMING,
  type DeltaSession,
  type Host,
  type SessionOptions,
  type StatusError,
  type SubagentStatus,
  startDeltaSession,
  type ToolCallEvent,
  type ToolEndEvent,
  type ToolStartEvent,
} from './session.ts';

/** The map `pi-shared`'s `childExtensions()` returns. */
const REGISTRY = Symbol.for('@nicknisi/pi-shared/child-extensions');
/** The start of this extension's keys in it. */
export const REGISTRY_KEY = 'dotconfig-delta';
/**
 * Slash commands the subagents package adds as it loads. Its tools don't tell
 * as much: `--tools` can leave them out while `&` still starts subagents.
 */
const PACKAGE_COMMANDS = ['fleet', 'patches'];

/**
 * The events a subagent's handlers listen to (`wire`), so that the stand-in
 * registered when pi loads the extension hears the same ones.
 */
export const CHILD_EVENTS = [
  'input',
  'agent_start',
  'message_start',
  'message_update',
  'message_end',
  'tool_execution_start',
  'tool_execution_end',
  'tool_call',
  'agent_settled',
] as const;

/**
 * The key a session's recorder registers under: one per session, so two
 * sessions in one process (an SDK host) don't displace each other.
 */
export function registryKey(sessionId: string): string {
  return `${REGISTRY_KEY}:${sessionId}`;
}

/**
 * What stands where the map should be, though it is no map: the recorder
 * can't register there, and what is there is not its to change.
 */
export class RegistryNotAMap extends Error {
  constructor(found: unknown) {
    const what =
      typeof found === 'object' || typeof found === 'function'
        ? Object.prototype.toString.call(found).slice(8, -1)
        : typeof found;
    super(
      `another extension stored a value of type ${what}, not a Map, under Symbol.for('${REGISTRY.description}'), where the subagents package keeps the extensions its subagents load; it was left as it is`,
    );
  }
}

/**
 * The map, made first, as `pi-shared` makes it, if there is none: nothing
 * there, or null, as for its `??=`. Anything else there that isn't a map
 * throws `RegistryNotAMap` and stays as it is.
 */
export function childExtensionRegistry(): Map<string, ExtensionFactory> {
  const g = globalThis as Record<symbol, unknown>;
  g[REGISTRY] ??= new Map<string, ExtensionFactory>();
  const found = g[REGISTRY];
  if (!types.isMap(found)) throw new RegistryNotAMap(found);
  return found as Map<string, ExtensionFactory>;
}

/** What is used of a subagent's `ctx`. */
export type ChildContext = Pick<
  ExtensionContext,
  'cwd' | 'sessionManager' | 'isIdle' | 'abort'
>;

export interface SubagentRecorderOptions {
  /** This session's controller. */
  parent: DeltaSession;
  config: DeltaConfig;
  sessionId: string;
  sessionFile: string;
  cwd: string;
  /** One notice, on this session's host. */
  notify(message: string): void;
  /** Where shutdown reports records it couldn't send. */
  stderr?: (line: string) => void;
  /** Passed to every subagent's controller (tests). */
  childOptions?: Partial<SessionOptions>;
  /** Defaults to `childExtensionRegistry()`. */
  registry?: Map<string, ExtensionFactory>;
  /** pi's slash commands, for `packageFound`. */
  commands?: () => readonly {name: string; source: string}[];
  pid?: number;
}

/** One subagent session, recorded or not. */
interface Entry {
  sessionId: string;
  sessionFile: string | undefined;
  cwd: string;
  decision: 'record' | 'skip' | undefined;
  /** It has state here: how it records was settled when it first started. */
  saved: boolean;
  /**
   * Whether this session was paused or pausing when the subagent's run
   * started; undefined until then, and for one decided by its saved state.
   */
  startedPaused: boolean | undefined;
  /** From its first prompt. */
  name: string;
  session: DeltaSession | undefined;
  /** Its controller is shutting down; events wait for that. */
  closing: Promise<void> | undefined;
  /** Events that wait for the decision or for `closing`. */
  waiting: ((session: DeltaSession) => void)[];
  /** The subagent's latest `ctx`, for takeover aborts. */
  ctx: ChildContext | undefined;
}

/**
 * Whether pi has the commands the subagents package adds; undefined when pi
 * can't say. A guess, so nothing but wording may depend on it: pi renames a
 * command that two extensions add, a later version of the package may rename
 * its own, and something else may start subagents through `pi-shared`.
 */
function packageFound(
  commands: SubagentRecorderOptions['commands'],
): boolean | undefined {
  try {
    const names = commands?.()
      .filter((command) => command.source === 'extension')
      .map((command) => command.name);
    return names && PACKAGE_COMMANDS.every((name) => names.includes(name));
  } catch {
    return undefined;
  }
}

/** What was thrown, as text. Some values have none and throw when asked. */
function shown(err: unknown): string {
  try {
    return String(err);
  } catch {
    return 'an error that has no text';
  }
}

/**
 * Registers the child extension and owns the subagents' controllers.
 * Returns undefined, having done nothing, when the parent is dormant. It
 * never throws: when the recorder can't start, the reason and what to do
 * about it go to the parent for `/delta status` (S11.11), the error to
 * stderr, and the session carries on without recording subagents.
 */
export function startSubagentRecorder(
  options: SubagentRecorderOptions,
): SubagentRecorder | undefined {
  try {
    // Another pi process syncs this session, and records its subagents; or
    // this one can't (its state directory can't be used, or it is itself a
    // subagent's session).
    if (options.parent.dormant) return undefined;
    const registry = options.registry ?? childExtensionRegistry();
    const recorder = new SubagentRecorder(options, registry);
    recorder.start();
    return recorder;
  } catch (err) {
    const problem: StatusError =
      err instanceof RegistryNotAMap
        ? {
            message: err.message,
            fix: 'Update or remove the extension that stored it, then start pi again',
          }
        : {
            message: `recording subagents failed to start (${shown(err)})`,
            fix: 'Start pi again, and if it keeps failing set recordSubagents to false in delta.json',
          };
    options.parent.setSubagentStatus(() => ({state: 'unavailable', problem}));
    try {
      (options.stderr ?? ((l) => console.error(l)))(
        `Delta: ${problem.message}`,
      );
    } catch {
      // nowhere to report it
    }
    return undefined;
  }
}

export class SubagentRecorder {
  private readonly options: SubagentRecorderOptions;
  private readonly registry: Map<string, ExtensionFactory>;
  private readonly parentFile: string;
  private readonly key: string;
  private readonly entries = new Map<string, Entry>();
  /** This session's mode is known, so a subagent's checkout can be judged. */
  private modeKnown = false;
  private closed = false;
  private noticed = false;
  /** Recorded since this session started, once their thread exists. */
  private readonly withThread = new Set<string>();
  readonly factory: ExtensionFactory;

  private readonly backstop = () => {
    for (const entry of this.entries.values()) {
      try {
        entry.session?.killProcessesNow();
      } catch {
        // exiting anyway
      }
    }
  };

  constructor(
    options: SubagentRecorderOptions,
    registry: Map<string, ExtensionFactory>,
  ) {
    this.options = options;
    this.registry = registry;
    this.parentFile = path.resolve(options.sessionFile);
    this.key = registryKey(options.sessionId);
    this.factory = (pi) => this.wire(pi);
  }

  start(): void {
    this.registry.set(this.key, this.factory);
    process.on('exit', this.backstop);
    this.options.parent.setSubagentStatus(() => this.status());
    this.options.parent.setSubagentProblem((message) => this.problem(message));
    void this.options.parent.whenModeReady().then(() => {
      this.modeKnown = true;
      for (const entry of this.entries.values()) this.decided(entry);
    });
    this.resumeLeftovers();
  }

  /**
   * A controller is shut down once its run settled and Delta has everything,
   * so one that is up is running or has something to send: it is counted
   * as recording, unless Delta couldn't create its thread.
   */
  status(): SubagentStatus {
    // With no subagent to count, say if there seems to be none to come.
    if (
      this.entries.size === 0 &&
      packageFound(this.options.commands) === false
    ) {
      return {state: 'no_package'};
    }
    let recording = 0;
    let failed = 0;
    let waiting = 0;
    for (const entry of this.entries.values()) {
      const session = entry.session;
      if (!session) continue;
      const thread = this.noteThread(entry, session);
      if (thread === 'failed') {
        failed++;
        waiting += session.queued;
      } else recording++;
    }
    return {
      state: 'on',
      recorded: this.withThread.size,
      recording,
      failed,
      waiting,
    };
  }

  /** Remembers that the subagent's thread exists, for `status`. */
  private noteThread(
    entry: Entry,
    session: DeltaSession,
  ): DeltaSession['childThread'] {
    const thread = session.childThread;
    if (thread === 'exists') this.withThread.add(entry.sessionId);
    return thread;
  }

  /**
   * Closes every subagent's open turn as cancelled, then shuts their
   * controllers down, flushing within `shutdownFlushMs`. Reports on stderr
   * the records that couldn't be sent.
   */
  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // A reloaded copy of this extension may have registered its own already.
    if (this.registry.get(this.key) === this.factory) {
      this.registry.delete(this.key);
    }
    const sessions: DeltaSession[] = [];
    const closes: Promise<void>[] = [];
    for (const entry of this.entries.values()) {
      entry.waiting = [];
      const session = entry.session;
      if (session) {
        sessions.push(session);
        try {
          if (session.running) session.onAgentSettled({aborted: true});
        } catch {
          // guarded inside; nothing to add
        }
      }
      const closing = this.close(entry);
      if (closing) closes.push(closing);
    }
    await Promise.all(closes);
    process.off('exit', this.backstop);
    let unsent = 0;
    let refused = 0;
    for (const session of sessions) {
      const outlook = session.unsentOutlook();
      if (outlook === 'never') refused += session.queued;
      else if (outlook === 'resend') unsent += session.queued;
    }
    const records = (n: number) =>
      `${n} record${n === 1 ? '' : 's'} of this session's subagents ${n === 1 ? 'was' : 'were'} not sent`;
    if (unsent > 0) {
      this.report(
        `Delta: ${records(unsent)}. Opening this session again sends ${unsent === 1 ? 'it' : 'them'}.`,
      );
    }
    if (refused > 0) {
      this.report(
        `Delta: ${records(refused)}, and won't be: Delta refused ${refused === 1 ? 'its subagent' : 'their subagents'}' threads.`,
      );
    }
  }

  private report(line: string): void {
    try {
      (this.options.stderr ?? ((l) => console.error(l)))(line);
    } catch {
      // nowhere to report it
    }
  }

  /** Whether `parentSession`, from a subagent's header, names this session. */
  isOwnParent(parentSession: string): boolean {
    return path.resolve(parentSession) === this.parentFile;
  }

  /** The one notice about subagents, unless it was given already (S11.6). */
  noticeOnce(message: string): void {
    if (this.noticed) return;
    this.noticed = true;
    try {
      this.options.notify(message);
    } catch {
      // nowhere to report it
    }
  }

  // -------------------------------------------------------------------------
  // The child extension

  /** Registered in every subagent; handles only this session's. */
  private wire(pi: ExtensionAPI): void {
    try {
      let entry: Entry | undefined;
      let ours: boolean | undefined;
      /** This subagent's entry, when it is one of this session's. */
      const find = (ctx: ChildContext, prompt?: string): Entry | undefined => {
        if (this.closed || ours === false) return undefined;
        if (ours === undefined) {
          entry = this.entryFor(ctx, prompt);
          ours = entry !== undefined;
        }
        if (entry) entry.ctx = ctx;
        return entry;
      };
      const on = (
        ctx: ChildContext,
        apply: (session: DeltaSession) => void,
      ): void => {
        try {
          const found = find(ctx);
          if (found) this.deliver(found, apply);
        } catch (err) {
          this.problem(`the subagent extension failed: ${String(err)}`);
        }
      };
      // A prompt gives a subagent that has no name one for its thread, when
      // one can be taken from the prompt's text. When it is the first the
      // recorder hears of a subagent session with history, it also finds
      // the decision that history gives (`entryFor`): recorded when it has
      // state here, not recorded when it has a message saved and no state.
      // One with neither isn't decided until its run starts, and a prompt
      // makes no controller, since pi may still refuse the prompt (no
      // model, no auth) and then runs nothing.
      pi.on('input', (event, ctx) => {
        try {
          const text = typeof event?.text === 'string' ? event.text : '';
          const found = find(ctx, text);
          if (found && !found.name) found.name = deriveTitle(text) ?? '';
        } catch (err) {
          this.problem(`the subagent extension failed: ${String(err)}`);
        }
      });
      pi.on('agent_start', (_event, ctx) => {
        on(ctx, (s) => s.onAgentStart());
      });
      pi.on('message_start', (event, ctx) => {
        on(ctx, (s) => s.onMessageStart(event.message as PiMessage));
      });
      pi.on('message_update', (event, ctx) => {
        on(ctx, (s) => s.onMessageUpdate(event.message as PiMessage));
      });
      pi.on('message_end', (event, ctx) => {
        on(ctx, (s) =>
          s.onMessageEnd(event.message as PiMessage & {details?: unknown}),
        );
      });
      pi.on('tool_execution_start', (event, ctx) => {
        on(ctx, (s) => s.onToolStart(event as ToolStartEvent));
      });
      pi.on('tool_execution_end', (event, ctx) => {
        on(ctx, (s) => s.onToolEnd(event as ToolEndEvent));
      });
      // pi waits for this before running the tool; it must never throw. A
      // call is never kept to be replayed later: by then the tool may have
      // run, and Delta would be told that a call that ended is running.
      pi.on('tool_call', (event, ctx) => {
        try {
          const found = find(ctx);
          const wait = found && this.toolCall(found, event as ToolCallEvent);
          return wait?.then(
            () => undefined,
            () => undefined,
          );
        } catch (err) {
          this.problem(`the subagent extension failed: ${String(err)}`);
          return undefined;
        }
      });
      pi.on('agent_settled', (event, ctx) => {
        on(ctx, (s) => s.onAgentSettled(event));
      });
    } catch (err) {
      this.problem(`the subagent extension failed to load: ${String(err)}`);
    }
  }

  /** The entry of a subagent of this session; undefined for any other. */
  private entryFor(ctx: ChildContext, prompt?: string): Entry | undefined {
    const manager = ctx.sessionManager;
    const parent = manager.getHeader()?.parentSession;
    if (!parent || path.resolve(parent) !== this.parentFile) return undefined;
    const sessionId = manager.getSessionId();
    let entry = this.entries.get(sessionId);
    if (!entry) {
      entry = {
        sessionId,
        sessionFile: manager.getSessionFile(),
        cwd: ctx.cwd,
        decision: undefined,
        saved: false,
        startedPaused: undefined,
        name: prompt ? (deriveTitle(prompt) ?? '') : '',
        session: undefined,
        closing: undefined,
        waiting: [],
        ctx,
      };
      this.entries.set(sessionId, entry);
      if (savedChildState(this.options.config.stateDir, sessionId)) {
        entry.decision = 'record'; // decided when it first started
        entry.saved = true;
      } else if (manager.getEntries().some((e) => e.type === 'message')) {
        // A resumed run that was not recorded when it started.
        entry.decision = 'skip';
      }
    } else if (!entry.sessionFile) {
      entry.sessionFile = manager.getSessionFile();
      entry.cwd = ctx.cwd;
    }
    return entry;
  }

  /**
   * The subagent's run has started: an event of it other than a prompt came.
   * Whether this session is paused counts as it is now, also before the mode
   * is known (S11.2).
   */
  private runStarted(entry: Entry): void {
    if (entry.decision !== undefined || entry.startedPaused !== undefined) {
      return;
    }
    entry.startedPaused = this.options.parent.paused;
  }

  /** Runs `apply` on the entry's controller, or keeps it until there is one. */
  private deliver(entry: Entry, apply: (session: DeltaSession) => void): void {
    this.runStarted(entry);
    if (entry.decision === 'skip') return;
    const session = this.sessionOf(entry);
    if (session) apply(session);
    else entry.waiting.push(apply);
  }

  /**
   * A tool call, which pi waits for: handed to the controller now, or, while
   * the controller is shutting down, to the one started again for this run
   * once it has (a prompt that comes right after the last one settled),
   * within `childConnectWaitMs`. Not captured when there is no controller
   * by then.
   */
  private toolCall(
    entry: Entry,
    event: ToolCallEvent,
  ): Promise<void> | undefined {
    this.runStarted(entry);
    if (entry.decision === 'skip') return undefined;
    const closing = entry.closing;
    if (!closing) return this.sessionOf(entry)?.onToolCall(event);
    // One wait in all: for the shutdown, then for the new thread's setup.
    const deadline = Date.now() + this.waitMs();
    return raceTimeout(closing, this.waitMs(), undefined).then(() => {
      const left = deadline - Date.now();
      if (this.closed || entry.closing || left <= 0) return undefined;
      return this.sessionOf(entry)?.onToolCall(event, left);
    });
  }

  /** How long a subagent's tool call may wait for its thread. */
  private waitMs(): number {
    return (
      this.options.childOptions?.timing?.childConnectWaitMs ??
      DEFAULT_TIMING.childConnectWaitMs
    );
  }

  /**
   * The decision, once this session's mode is known. One whose run hasn't
   * started (pi refused its prompt) is decided when it starts.
   */
  private decided(entry: Entry): void {
    try {
      if (this.closed) return;
      if (entry.decision === undefined && this.modeKnown) {
        if (entry.startedPaused === undefined) return;
        const policy = this.options.parent.subagentPolicy(entry.startedPaused);
        if (policy === undefined) return;
        entry.decision = policy;
      }
      if (entry.decision === 'skip') {
        entry.waiting = [];
        return;
      }
      this.replay(entry);
    } catch (err) {
      this.problem(String(err));
    }
  }

  /** Hands the waiting events to a controller, if there can be one now. */
  private replay(entry: Entry): void {
    if (entry.waiting.length === 0) return;
    const session = this.sessionOf(entry);
    if (!session) return;
    const waiting = entry.waiting;
    entry.waiting = [];
    for (const apply of waiting) apply(session);
  }

  /** The controller, started if the subagent is recorded and none is running. */
  private sessionOf(entry: Entry): DeltaSession | undefined {
    // One shutting down has stopped recording: what comes now waits for the
    // next one, which `close` starts for it.
    if (this.closed || entry.closing) return undefined;
    if (entry.session) return entry.session;
    if (entry.decision === undefined) {
      if (!this.modeKnown || entry.startedPaused === undefined)
        return undefined;
      const policy = this.options.parent.subagentPolicy(entry.startedPaused);
      if (policy === undefined) return undefined;
      entry.decision = policy;
    }
    if (entry.decision !== 'record') return undefined;
    // A new subagent waits for the mode, which says where the checkout is.
    if (!entry.saved && !this.modeKnown) return undefined;
    const session = startDeltaSession({
      ...this.options.childOptions,
      config: {...this.options.config, remoteActivity: 'off'},
      sessionId: entry.sessionId,
      sessionFile: entry.sessionFile ?? this.options.sessionFile,
      cwd: entry.cwd,
      host: this.childHost(entry),
      stderr: () => {}, // the parent reports what its subagents left unsent
      child: {
        parent: this.options.parent,
        name: entry.name,
        shared: this.sharesCheckout(entry.cwd),
        onDrained: () => this.drained(entry),
      },
    });
    if (!session) return undefined;
    entry.session = session;
    return session;
  }

  /** Whether `cwd` is inside this session's (mountable) checkout. */
  private sharesCheckout(cwd: string): boolean {
    const root = this.options.parent.sharedCheckoutRoot();
    if (!root) return false;
    let real = cwd;
    try {
      real = realpathSync(cwd);
    } catch {
      // judged as given
    }
    const relative = path.relative(root, real);
    return (
      relative === '' ||
      (!relative.startsWith('..') && !path.isAbsolute(relative))
    );
  }

  private childHost(entry: Entry): Host {
    return {
      notify: (message, level) => {
        if (level !== 'info') this.problem(message.replace(/^Delta: /, ''));
      },
      setStatus: () => {},
      isIdle: () => entry.ctx?.isIdle() ?? true,
      // A teammate took over the subagent's turn.
      abort: () => entry.ctx?.abort(),
      sendContext: () => {},
    };
  }

  /** The subagent's run settled and Delta has everything: shut it down. */
  private drained(entry: Entry): void {
    // Not from inside the controller's own event handling.
    queueMicrotask(() => {
      try {
        const session = entry.session;
        if (!session || session.running || session.queued > 0) return;
        void this.close(entry);
      } catch (err) {
        this.problem(String(err));
      }
    });
  }

  /** Shuts the entry's controller down; events meanwhile wait for a new one. */
  private close(entry: Entry): Promise<void> | undefined {
    if (entry.closing) return entry.closing;
    const session = entry.session;
    if (!session) return undefined;
    this.noteThread(entry, session);
    const closing = session
      .shutdown()
      .catch((err) => this.problem(String(err)))
      .finally(() => {
        if (entry.session === session) entry.session = undefined;
        entry.closing = undefined;
        // What came meanwhile goes to the next controller. Nothing may
        // escape: the promise is not always awaited.
        try {
          if (!this.closed) this.replay(entry);
        } catch (err) {
          this.problem(String(err));
        }
      });
    entry.closing = closing;
    return closing;
  }

  /**
   * Subagents of this session that left records unsent (pi exited, or Delta
   * couldn't be reached): their controllers start now, with no pi session,
   * and shut down once Delta has everything. One that pi resumes carries on
   * with the same controller.
   */
  private resumeLeftovers(): void {
    try {
      const ids = subagentLeftovers(
        this.options.config.stateDir,
        this.options.sessionId,
        this.options.pid ?? process.pid,
      );
      for (const sessionId of ids) {
        if (this.entries.has(sessionId)) continue;
        const entry: Entry = {
          sessionId,
          sessionFile: undefined,
          cwd: this.options.cwd,
          decision: 'record',
          saved: true,
          startedPaused: undefined,
          name: '',
          session: undefined,
          closing: undefined,
          waiting: [],
          ctx: undefined,
        };
        this.entries.set(sessionId, entry);
        this.sessionOf(entry);
      }
    } catch (err) {
      this.problem(String(err));
    }
  }

  /** At most one notice per session about subagents' threads. */
  private problem(message: string): void {
    this.noticeOnce(
      `Delta: a subagent's thread ran into a problem (${message}). The subagent keeps running, but its thread may be incomplete; further problems with subagents' threads in this session are not shown.`,
    );
  }
}
