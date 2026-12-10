// Records the conversations of subagents (`@nicknisi/pi-subagents`, started
// by its `dispatch` tool or an inline task) as child threads of this
// session's thread.
//
// Subagents run inside this pi process, each in a pi session of its own that
// loads none of pi's extensions. The package loads into each one the inline
// extensions registered in a map on `globalThis` (what `pi-shared`'s
// `childExtensions()` returns). This registers one there when the session
// starts and removes it when it shuts down. Nothing here imports the
// package: where the map doesn't exist, nothing is registered and nothing
// else happens.
//
// A subagent belongs to this session when its session's header names this
// session's file as `parentSession`; others are ignored. Whether it is
// recorded is decided once, at its first event, and never changes:
//
// - recorded when this session syncs then (it has, or is in a mode that will
//   get, a thread, and it is neither paused nor pausing): it is recorded
//   until it finishes, whatever this session does later. `/delta pause` here
//   pauses this session's thread, not the subagent's;
// - otherwise nothing: no journal, no state file, no thread later.
//
// Its events wait in memory while this session's mode is still being worked
// out. A run pi resumes keeps the decision it got when it started: recorded
// when it has state here, not otherwise.
//
// A recorded subagent gets a controller of its own: a `DeltaSession` with
// `child` set, under the subagent's pi session ID, with the same records,
// journal, sender, producer watch, turn protocol, crash recovery and edit
// capture as this session (see `ChildOptions` in `session.ts` for what
// differs). Its thread is created under this session's thread, waiting for
// that one to exist, and its audience follows this one's: nothing here
// shares or unshares it. Once its run has settled and Delta has everything,
// the controller shuts down, which stops its watch and `thread append`; a
// later prompt to the same subagent starts it again.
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
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
} from '@earendil-works/pi-coding-agent';
import type {DeltaConfig} from './config.ts';
import {deriveTitle, type PiMessage} from './records.ts';
import {
  type DeltaSession,
  type Host,
  type SessionOptions,
  type SubagentStatus,
  startDeltaSession,
  type ToolCallEvent,
  type ToolEndEvent,
  type ToolStartEvent,
} from './session.ts';
import {savedChildState, subagentLeftovers} from './store.ts';

/** The map `pi-shared`'s `childExtensions()` returns. */
const REGISTRY = Symbol.for('@nicknisi/pi-shared/child-extensions');
/** This extension's key in it. */
export const REGISTRY_KEY = 'dotconfig-delta';

export function childExtensionRegistry():
  | Map<string, ExtensionFactory>
  | undefined {
  const value = (globalThis as Record<symbol, unknown>)[REGISTRY];
  return value instanceof Map
    ? (value as Map<string, ExtensionFactory>)
    : undefined;
}

/** What is used of a subagent's `ctx`. */
type ChildContext = Pick<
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
 * Registers the child extension and owns the subagents' controllers.
 * Returns undefined, having done nothing, when the subagents package's
 * registry isn't there.
 */
export function startSubagentRecorder(
  options: SubagentRecorderOptions,
): SubagentRecorder | undefined {
  const registry = options.registry ?? childExtensionRegistry();
  if (!registry) return undefined;
  // Another pi process syncs this session, and records its subagents.
  if (options.parent.status().connection === 'inactive') return undefined;
  const recorder = new SubagentRecorder(options, registry);
  recorder.start();
  return recorder;
}

export class SubagentRecorder {
  private readonly options: SubagentRecorderOptions;
  private readonly registry: Map<string, ExtensionFactory>;
  private readonly parentFile: string;
  private readonly entries = new Map<string, Entry>();
  /** This session's mode is known, so a subagent's checkout can be judged. */
  private modeKnown = false;
  private closed = false;
  private noticed = false;
  /** Recorded since this session started. */
  private readonly recorded = new Set<string>();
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
    this.factory = (pi) => this.wire(pi);
  }

  start(): void {
    this.registry.set(REGISTRY_KEY, this.factory);
    process.on('exit', this.backstop);
    this.options.parent.setSubagentStatus(() => this.status());
    void this.options.parent.whenModeReady().then(() => {
      this.modeKnown = true;
      for (const entry of this.entries.values()) this.decided(entry);
    });
    this.resumeLeftovers();
  }

  status(): SubagentStatus {
    let recording = 0;
    for (const entry of this.entries.values()) {
      if (entry.session || entry.closing) recording++;
    }
    return {state: 'on', recorded: this.recorded.size, recording};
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
    if (this.registry.get(REGISTRY_KEY) === this.factory) {
      this.registry.delete(REGISTRY_KEY);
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
    for (const session of sessions) unsent += session.queued;
    if (unsent > 0) {
      try {
        (this.options.stderr ?? ((line) => console.error(line)))(
          `Delta: ${unsent} record${unsent === 1 ? '' : 's'} of this session's subagents ${unsent === 1 ? 'was' : 'were'} not sent. Opening this session again sends ${unsent === 1 ? 'it' : 'them'}.`,
        );
      } catch {
        // nowhere to report it
      }
    }
  }

  // -------------------------------------------------------------------------
  // The child extension

  /** Registered in every subagent; handles only this session's. */
  private wire(pi: ExtensionAPI): void {
    try {
      let entry: Entry | undefined;
      let ours: boolean | undefined;
      const on = (
        ctx: ChildContext,
        apply: (session: DeltaSession) => void,
        first?: {text?: string},
      ): void => {
        try {
          if (this.closed || ours === false) return;
          if (ours === undefined) {
            entry = this.entryFor(ctx, first?.text);
            ours = entry !== undefined;
          }
          if (!entry) return;
          entry.ctx = ctx;
          this.deliver(entry, apply);
        } catch (err) {
          this.problem(`the subagent extension failed: ${String(err)}`);
        }
      };
      pi.on('input', (event, ctx) => {
        on(ctx, () => {}, {text: event.text});
        if (entry && !entry.name) entry.name = deriveTitle(event.text) ?? '';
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
      // pi waits for this before running the tool; it must never throw.
      pi.on('tool_call', (event, ctx) => {
        let wait: Promise<void> | undefined;
        on(ctx, (s) => {
          wait = s.onToolCall(event as ToolCallEvent);
        });
        return wait?.then(() => undefined);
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

  /** Runs `apply` on the entry's controller, or keeps it until there is one. */
  private deliver(entry: Entry, apply: (session: DeltaSession) => void): void {
    if (entry.decision === 'skip') return;
    const session = this.sessionOf(entry);
    if (session) apply(session);
    else entry.waiting.push(apply);
  }

  /** The decision, once this session's mode is known. */
  private decided(entry: Entry): void {
    try {
      if (this.closed) return;
      if (entry.decision === undefined && this.modeKnown) {
        const policy = this.options.parent.subagentPolicy();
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
    if (entry.session) return entry.session;
    if (this.closed || entry.closing) return undefined;
    if (entry.decision === undefined) {
      if (!this.modeKnown) return undefined;
      const policy = this.options.parent.subagentPolicy();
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
    this.recorded.add(entry.sessionId);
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
      const session = entry.session;
      if (!session || session.running || session.queued > 0) return;
      void this.close(entry);
    });
  }

  /** Shuts the entry's controller down; events meanwhile wait for a new one. */
  private close(entry: Entry): Promise<void> | undefined {
    if (entry.closing) return entry.closing;
    const session = entry.session;
    if (!session) return undefined;
    const closing = session
      .shutdown()
      .catch((err) => this.problem(String(err)))
      .finally(() => {
        if (entry.session === session) entry.session = undefined;
        entry.closing = undefined;
        if (!this.closed) this.replay(entry);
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
    if (this.noticed) return;
    this.noticed = true;
    try {
      this.options.notify(
        `Delta: a subagent's thread ran into a problem (${message}). The subagent keeps running, but its thread may be incomplete; further problems with subagents' threads in this session are not shown.`,
      );
    } catch {
      // nowhere to report it
    }
  }
}
