// The role of a recorded subagent's controller, made by `subagents.ts`: its
// conversation is a child thread of the thread of the session that started
// it (SPEC.md section 11). See `role.ts`.

import type {EditCapture} from './capture.ts';
import type {CliResult, DeltaCli, DeltaError, ThreadStatus} from './cli.ts';
import type {ModeResolution} from './config.ts';
import {raceTimeout} from './processes.ts';
import type {Role} from './role.ts';
import type {
  ConnectionState,
  DeltaSession,
  NewThreadReason,
  StatusError,
  Timing,
  ToolCallEvent,
} from './session.ts';
import type {ChildThreadState, SessionStore} from './store.ts';
import type {LinkedChild, SubagentLink} from './subagent-link.ts';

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

/** What a subagent's role needs of its controller: each is read when asked. */
export interface SubagentRoleHost {
  store(): SessionStore;
  cli(): DeltaCli;
  capture(): EditCapture;
  timing(): Timing;
  now(): number;
  /** Another process holds the session, so this controller does nothing. */
  inert(): boolean;
  /** Shutdown has stopped everything. */
  stopped(): boolean;
  /** Shutdown has begun. */
  closing(): boolean;
  conn(): ConnectionState;
  /** Connected, but Delta was lost and not yet heard from again. */
  linkDown(): boolean;
  /** A connection is queued to be made. */
  connectQueued(): boolean;
  /** The turn a record journalled now belongs to, if any. */
  currentTurn(): number | undefined;
  /** A run is open. */
  running(): boolean;
  journalBroken(): boolean;
  externalId(): string;
  /** Sets the mode and lets what waits for it go on. */
  setMode(mode: ModeResolution): void;
  setConn(conn: ConnectionState, error?: StatusError): void;
  failConnect(error: DeltaError, step: string): void;
  /** Connects again only when asked to. */
  stopConnecting(): void;
  /** Runs a one-shot command, tried again as any is. */
  call<T>(fn: () => Promise<CliResult<T>>): Promise<CliResult<T>>;
  applyThreadStatus(threadId: string, status: ThreadStatus): void;
  /** Delta has records this state never handed to it. */
  serverAhead(serverNext: number): boolean;
  /** Stops everything, then moves the backlog to a new generation. */
  newGenerationNow(reason: NewThreadReason): Promise<void>;
  maybeConnect(): void;
  refreshStatusLine(): void;
  save(): void;
  notifyOnce(
    key: string,
    message: string,
    level: 'info' | 'warning' | 'error',
  ): void;
  reportError(context: string, err: unknown): void;
  /** Runs `fn`, reporting what it throws. */
  guard(fn: () => void): void;
}

export class SubagentRole implements Role, LinkedChild {
  /**
   * A subagent may work in a checkout of its own that pi removes when it is
   * cancelled, before its records are sent (S11.5): its commands run where
   * its parent's do. Nothing of a subagent's needs its own.
   */
  readonly commandCwd: string;
  private readonly host: SubagentRoleHost;
  /** The parent's side (`subagent-link.ts`). */
  private readonly link: SubagentLink;
  private readonly child: ChildOptions;
  /** Its `worktree attach` is running. */
  private attachRunning = false;
  /** Delta refused its thread for good (`identity_mismatch`). */
  private refusedForGood = false;
  /** The last try to create its thread failed. */
  private lastCreateFailed = false;
  /** Tool calls waiting for its setup, called once it is over. */
  private readonly waiters = new Set<() => void>();
  /**
   * Looks again when the parent got a thread, attached its worktree, or
   * paused. The same function every time, so that it can be removed again.
   */
  private readonly parentChanged = () =>
    this.host.guard(() => this.onParentChanged());

  constructor(host: SubagentRoleHost, link: SubagentLink, child: ChildOptions) {
    this.host = host;
    this.link = link;
    this.child = child;
    this.commandCwd = link.cwd();
  }

  get attaching(): boolean {
    return this.attachRunning;
  }

  /** Its own state says it is a subagent's: that is what it records. */
  openedOnItsOwn(): boolean {
    return false;
  }

  guardExit(): void {
    // A subagent's processes are stopped by the backstop of `subagents.ts`.
  }

  /**
   * Its state says which session it belongs to and what its thread is
   * called; it hears of that session's changes from now on.
   */
  adopt(): void {
    const state = this.host.store().state;
    const parentSessionId = this.link.sessionId();
    const known = state.child;
    state.child = known
      ? {...known, name: known.name || this.child.name}
      : {parentSessionId, name: this.child.name, shared: this.child.shared};
    this.link.listen(this.parentChanged);
  }

  /**
   * A subagent's controller has no checkout and no mode of its own: it was
   * started because its parent syncs, and syncs until it is done.
   */
  async start(): Promise<void> {
    const host = this.host;
    // The controller is up: the session may ask whether its records wait
    // for the session's thread. Not before, since a controller whose
    // construction failed never shuts down, and would be asked for ever.
    this.link.track(this);
    host.setMode({
      mode: 'private',
      reason: 'a subagent of a session that syncs',
    });
    if (host.journalBroken()) host.refreshStatusLine();
    else host.setConn('idle');
    // Records left by a pi that was killed, which Delta turned out to have
    // already: nothing to send, so it closes without connecting. A
    // subagent's own run starts in the same pi event that started this
    // controller, so this never closes one that is about to run.
    this.maybeDone();
    host.maybeConnect();
    // Other sessions' leftovers are the parent's to stop (`cleanup`); its
    // own were stopped from the constructor.
  }

  /**
   * A subagent's thread: a child of the parent's thread, created once the
   * parent has one, with no audience of its own (it follows the parent's).
   * A subagent working in the parent's checkout shares the parent's
   * worktree: copied at creation if the parent had attached it by then,
   * attached afterwards otherwise. Contract and sign-in were checked by the
   * parent, in this process, before it had a thread.
   */
  async ensureThread(): Promise<boolean> {
    const host = this.host;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (host.stopped()) return false;
      const info = host.store().state.child as ChildThreadState;
      // A child stays under the thread it was created under, also after
      // the parent moved to a new thread (a new generation): Delta binds a
      // child's identity to one parent for good.
      const parentThread = info.parentThread ?? this.link.threadId();
      if (!parentThread) {
        host.setConn('idle'); // connects when the parent's thread exists
        // The parent makes it for these records, if it may.
        this.link.askForThread();
        return false;
      }
      const externalId = host.externalId();
      const worktree = this.link.worktree();
      const created = await host.call(() =>
        host.cli().threadCreate({
          externalId,
          parent: parentThread,
          name: info.name || 'Subagent',
          sharedWorktrees: info.shared,
        }),
      );
      this.lastCreateFailed = !created.ok;
      if (!created.ok) {
        if (created.error.reason === 'identity_mismatch') {
          // A child's identity belongs to one parent for good.
          this.refusedForGood = true;
          host.setConn('error', {
            message: `Delta refused the subagent's thread: ${created.error.message}`,
          });
          host.stopConnecting();
          return false;
        }
        host.failConnect(created.error, 'thread create');
        return false;
      }
      if (host.stopped()) return false;
      // The reference, as Delta's docs say, for everything but `show` and
      // `tree`. Its text can change between creations; both keep working.
      const target = created.value.reference ?? created.value.threadId;
      host.store().state.threadId = target;
      info.id = created.value.threadId;
      info.parentThread = parentThread;
      if (created.value.created && info.shared && worktree) {
        info.worktree = worktree;
      }
      host.save();
      // Before the connection is up: a tool call waiting for it is then
      // captured against a thread that sees the checkout.
      if (info.shared && info.worktree === undefined) {
        await this.attachParentWorktree();
      }
      const status = await host.call(() =>
        host.cli().threadStatus(target, externalId),
      );
      if (status.ok) {
        host.applyThreadStatus(target, status.value);
        const serverNext = status.value.producer?.nextSequence;
        if (serverNext !== undefined && host.serverAhead(serverNext)) {
          await host.newGenerationNow('state_lost');
          continue;
        }
      }
      return true;
    }
    host.setConn('error', {message: 'Could not settle on a Delta thread'});
    return false;
  }

  /**
   * Done once its run has settled and Delta has everything it journalled,
   * `idle` included.
   */
  maybeDone(): void {
    const host = this.host;
    if (host.running() || host.closing() || host.stopped()) return;
    const target = host.store().state.threadId;
    // Shutting down would kill a running `worktree attach`; it calls again.
    if (!target || host.store().queued > 0 || this.attachRunning) return;
    const info = host.store().state.child;
    if (info?.shared && info.worktree === undefined) {
      // Created before the parent attached its worktree, which may still
      // come: the parent attaches it then.
      this.link.attachLater(target);
    }
    this.child.onDrained();
  }

  waitsForSessionThread(): boolean {
    const host = this.host;
    if (host.inert() || host.stopped() || host.journalBroken()) return false;
    if (this.refusedForGood) return false;
    const state = host.store().state;
    if (state.threadId || state.child?.parentThread) return false;
    return host.store().queued > 0;
  }

  /** `delta` can't be run for its parent either (S3.5): nothing is said. */
  unsentOutlook(): 'resend' | 'never' | 'quiet' {
    if (this.link.deltaMissing()) return 'quiet';
    return this.refusedForGood ? 'never' : 'resend';
  }

  createFailed(): boolean {
    return this.lastCreateFailed;
  }

  /**
   * A subagent sets up its thread when its first record is written, moments
   * before its first tool call: a call whose edits could be attributed
   * waits for that setup (the connection, and the parent's worktree being
   * attached to the thread), or the call's edits would go uncredited. The
   * setup and the capture's start together take at most `waitMs`. Other
   * calls never wait for the setup.
   */
  toolCall(
    event: ToolCallEvent,
    waitMs: number | undefined,
  ): Promise<void> | undefined {
    const host = this.host;
    const wait = waitMs ?? host.timing().childConnectWaitMs;
    const capture = host.capture();
    if (!capture.wouldCapture(event.toolName)) return undefined;
    if (host.currentTurn() === undefined) return undefined;
    if (!this.settingUp()) {
      return capture.start(event.toolCallId, event.toolName, wait);
    }
    const deadline = host.now() + wait;
    return this.afterSetup(wait).then(
      () => {
        const left = deadline - host.now();
        if (left <= 0 || host.stopped()) return undefined;
        try {
          return capture.start(event.toolCallId, event.toolName, left);
        } catch (err) {
          host.reportError('Delta extension error', err);
          return undefined;
        }
      },
      () => undefined,
    );
  }

  /**
   * Edits reach the thread through the parent's mount, once its thread has
   * the parent's worktree.
   */
  filesSyncing(): boolean {
    const host = this.host;
    const info = host.store().state.child;
    return (
      host.conn() === 'connected' &&
      !host.linkDown() &&
      !!info?.shared &&
      info.worktree !== undefined &&
      this.link.filesSyncing()
    );
  }

  setupChanged(): void {
    if (!this.settingUp()) this.release();
  }

  release(): void {
    if (this.waiters.size === 0) return;
    const waiters = [...this.waiters];
    this.waiters.clear();
    for (const waiter of waiters) waiter();
  }

  /** A subagent's prompts come from the session that started it. */
  promptSender(): string {
    return this.link.externalId();
  }

  /**
   * A new producer is a new child thread, under the parent's thread of now
   * and without the old one's worktree.
   */
  newGeneration(): void {
    const child = this.host.store().state.child;
    if (child) {
      child.id = undefined;
      child.worktree = undefined;
      child.parentThread = undefined;
    }
  }

  parentGivesUp(): boolean {
    // Where the parent can't send, its subagents can't either.
    if (this.link.cannotSend()) return true;
    // Waiting for the parent's thread helps only while the parent waits.
    return (
      !this.host.store().state.threadId &&
      !this.link.threadId() &&
      this.link.givesUp()
    );
  }

  close(): void {
    this.link.unlisten(this.parentChanged);
    this.link.untrack(this);
  }

  /**
   * Gives its thread the parent's worktree when it was created before the
   * parent attached it (`--shared-worktrees` copies only what the parent
   * has at that moment). Once, when both are known.
   */
  private async attachParentWorktree(): Promise<void> {
    const host = this.host;
    const info = host.store().state.child;
    const target = host.store().state.threadId;
    if (!info?.shared || info.worktree !== undefined) return;
    if (!target || this.attachRunning || host.stopped() || host.closing()) {
      return;
    }
    const reference = this.link.worktree();
    if (!reference) return; // again when the parent attaches it
    this.attachRunning = true;
    try {
      const attached = await host.call(() =>
        host.cli().worktreeAttach(reference, target),
      );
      if (host.stopped() || host.store().state.threadId !== target) return;
      if (attached.ok) {
        info.worktree = reference;
        host.save();
      } else {
        host.notifyOnce(
          'child-attach',
          `Delta: a subagent's thread could not get the session's worktree (${attached.error.message}), so its file edits are not attributed to it.`,
          'warning',
        );
      }
    } catch (err) {
      host.reportError('Delta worktree attach failed', err);
    } finally {
      this.attachRunning = false;
      this.setupChanged();
      this.maybeDone();
    }
  }

  private onParentChanged(): void {
    const host = this.host;
    // A tool call waiting for this thread's setup waits for nothing once the
    // parent's files no longer sync.
    if (!this.link.filesSyncing()) this.release();
    if (host.stopped() || host.closing()) return;
    if (host.store().state.threadId) void this.attachParentWorktree();
    else host.maybeConnect();
  }

  /**
   * Its edits will sync once the setup under way now is done: its
   * connection is being made, or the parent's worktree is being attached to
   * its thread.
   */
  private settingUp(): boolean {
    const host = this.host;
    if (host.inert() || host.stopped() || host.closing()) return false;
    if (!host.store().state.child?.shared) return false;
    if (
      host.conn() !== 'connecting' &&
      !host.connectQueued() &&
      !this.attachRunning
    ) {
      return false;
    }
    return this.link.filesSyncing();
  }

  /**
   * Resolves once the setup is no longer under way (`setupChanged`), or
   * after `waitMs`; never rejects.
   */
  private afterSetup(waitMs: number): Promise<void> {
    let waiter: (() => void) | undefined;
    const settled = new Promise<void>((resolve) => {
      waiter = resolve;
      this.waiters.add(resolve);
    });
    return raceTimeout(settled, waitMs, undefined).then(() => {
      if (waiter) this.waiters.delete(waiter);
    });
  }
}
