// The role of a recorded subagent's controller, made by `subagents.ts`: its
// conversation is a child thread of the thread of the session that started
// it (SPEC.md section 11). See `role.ts`.

import type {CliResult, DeltaCli, DeltaError, ThreadStatus} from './cli.ts';
import type {ModeResolution} from './config.ts';
import type {Role} from './role.ts';
import type {ChildOptions, ConnectionState, StatusError} from './session.ts';
import type {ChildThreadState, SessionStore} from './store.ts';
import type {SubagentLink} from './subagent-link.ts';

/** What a subagent's role needs of its controller: each is read when asked. */
export interface SubagentRoleHost {
  store(): SessionStore;
  cli(): DeltaCli;
  /** Shutdown has stopped everything. */
  stopped(): boolean;
  /** Shutdown has begun. */
  closing(): boolean;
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
  newGenerationNow(reason: string): Promise<void>;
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
  /** Wakes the tool calls waiting for this setup, once it is over. */
  wakeWaiters(): void;
  /** Wakes the tool calls waiting for this setup, at once. */
  releaseWaiters(): void;
}

export class SubagentRole implements Role {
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
          await host.newGenerationNow('its saved sequence state was lost');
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

  /** `delta` can't be run for its parent either (S3.5): nothing is said. */
  unsentOutlook(): 'resend' | 'never' | 'quiet' {
    if (this.link.deltaMissing()) return 'quiet';
    return this.refusedForGood ? 'never' : 'resend';
  }

  createFailed(): boolean {
    return this.lastCreateFailed;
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
      host.wakeWaiters();
      this.maybeDone();
    }
  }

  private onParentChanged(): void {
    const host = this.host;
    // A tool call waiting for this thread's setup waits for nothing once the
    // parent's files no longer sync.
    if (!this.link.filesSyncing()) host.releaseWaiters();
    if (host.stopped() || host.closing()) return;
    if (host.store().state.threadId) void this.attachParentWorktree();
    else host.maybeConnect();
  }
}
