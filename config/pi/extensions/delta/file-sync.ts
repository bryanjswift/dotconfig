// Syncing the checkout's files (SPEC section 5): starting the mount once the
// session's thread is connected, starting it again after a failure that can
// pass by itself, stopping it, and telling the user when file sync is off.
//
// File sync owns the mount and what is known about it. It reaches the rest
// of the session's controller (`session.ts`) only through `FileSyncHost`.
// The host's functions read the controller's state when they are called;
// `cli`, `timing`, `log` and `capture` are objects the controller sets once.

import type {EditCapture} from './capture.ts';
import type {DeltaCli} from './cli.ts';
import type {ConnectionState} from './connection.ts';
import type {DiagnosticLog} from './diagnostics.ts';
import type {CheckoutInfo} from './git.ts';
import {MountManager, type MountState} from './mount.ts';
import {backoff} from './sender.ts';
import type {Timing} from './session-types.ts';
import {Stopping} from './stopping.ts';
import type {PersistedState} from './store.ts';

/** What file sync needs from the session's controller. */
export interface FileSyncHost {
  /**
   * The session's state, read afresh: for the thread and organization, and
   * the worktree the checkout is bound to.
   */
  state(): PersistedState;
  /** Writes the session's state. */
  save(): void;
  /** The session's Git checkout, once it is known. */
  checkout(): CheckoutInfo | undefined;
  /** Whether the session may send now: file sync starts only then. */
  sendingAllowed(): boolean;
  /** The connection as the footer and `/delta status` show it. */
  shownConn(): ConnectionState;
  /** The connection's own state: a mount is restarted only while connected. */
  conn(): ConnectionState;
  /** Shutdown has stopped everything (or is forcing it). */
  stopped(): boolean;
  /** Shutdown has begun: no new background work. */
  closing(): boolean;
  cli: DeltaCli;
  timing: Timing;
  log: Pick<DiagnosticLog, 'retry'>;
  /** Runs `fn`, reporting anything it throws instead of throwing it. */
  guard(fn: () => void): void;
  /** Runs `fn` in the session's queue of connection work, one at a time. */
  serial<T>(label: string, fn: () => Promise<T>, fallback: T): Promise<T>;
  reportError(context: string, err: unknown): void;
  notifyOnce(
    key: string,
    message: string,
    level: 'info' | 'warning' | 'error',
  ): void;
  refreshStatusLine(): void;
  /** Writes the session's children, the mount's among them, to its state. */
  recordChildren(): void;
  /** The worktree attached to the thread changed: subagents are told. */
  linkChanged(): void;
  /** Tool calls' captures, ended while the mount is still up. */
  capture: Pick<EditCapture, 'endAll'>;
}

export class FileSync {
  // The session's controller reads these; only file sync writes them.
  mount: MountManager | undefined;
  /** Mounts let go of and not known to have stopped (`stopping.ts`). */
  readonly stoppingMounts = new Stopping<MountManager>(
    (mount) => mount.childInfo !== undefined,
  );
  lastMount: {state: MountState; reason: string | undefined} = {
    state: 'off',
    reason: undefined,
  };
  /** Mounts started again since one was last ready. */
  mountRestarts = 0;
  mountRestartTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly host: FileSyncHost;

  constructor(host: FileSyncHost) {
    this.host = host;
  }

  startMountInBackground(): void {
    this.startMount().catch((err) =>
      this.host.reportError('Delta mount failed', err),
    );
  }

  private async startMount(): Promise<void> {
    const threadId = this.host.state().threadId;
    const checkout = this.host.checkout();
    // Whoever asks, never while the session may not send: a connection can
    // be up while paused, between one pause's sending and the next (S9.1).
    if (!threadId || !checkout || this.mount || !this.host.sendingAllowed())
      return;
    const mount = new MountManager({
      cli: this.host.cli,
      checkout,
      organization: this.host.state().organizationId,
      binding: {
        get: () => this.host.state().worktree,
        set: (binding) => {
          if (this.host.stopped() || this.mount !== mount) return;
          this.host.state().worktree = binding;
          this.host.save();
        },
        candidate: () => this.host.state().worktreeCandidate,
        setCandidate: (reference) => {
          if (this.host.stopped() || this.mount !== mount) return;
          this.host.state().worktreeCandidate = reference;
          this.host.save();
        },
      },
      timing: this.host.timing,
      onRetry: (ms, attempt) => this.host.log.retry('mount', ms, attempt),
      onChange: () =>
        this.host.guard(() => {
          if (this.mount !== mount) return;
          this.lastMount = {state: mount.state, reason: mount.reason};
          if (mount.state === 'mounted') this.mountRestarts = 0;
          const passing = mount.state === 'failed' && mount.mayPass;
          if (passing) this.scheduleMountRestart(mount);
          // While Delta is shown as out of reach, that says it already.
          if (this.host.shownConn() !== 'offline') {
            this.announceFileSync(mount.state, mount.reason, passing);
          }
          this.host.refreshStatusLine();
        }),
      onPid: () => this.host.guard(() => this.host.recordChildren()),
      onAttached: () =>
        this.host.guard(() => {
          if (this.mount === mount) this.host.linkChanged();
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
    if (this.host.stopped() || this.host.closing()) return;
    this.mountRestarts++;
    const delay = backoff(this.mountRestarts, {
      ...this.host.timing,
      retryMaxMs: this.host.timing.reconnectMaxMs,
    });
    this.host.log.retry('mount_restart', delay, this.mountRestarts);
    clearTimeout(this.mountRestartTimer);
    // Cleared by `teardownNow`, `stopFileSync` and at shutdown.
    this.mountRestartTimer = setTimeout(() => {
      this.mountRestartTimer = undefined;
      void this.host.serial(
        'Delta mount failed',
        async () => {
          if (
            this.host.stopped() ||
            this.host.closing() ||
            this.mount !== mount
          )
            return;
          if (mount.state !== 'failed' || this.host.conn() !== 'connected')
            return;
          this.letGoOfMount();
          await this.stopMount(mount);
          this.host.recordChildren();
          if (this.host.stopped() || this.host.closing() || this.mount) return;
          if (this.host.conn() !== 'connected') return;
          this.startMountInBackground();
        },
        undefined,
      );
    }, delay);
    this.mountRestartTimer.unref?.();
  }

  /** Whether file sync is off in a checkout that could have had it. */
  fileSyncOff(): boolean {
    const state = this.mount?.state ?? this.lastMount.state;
    return (
      this.host.checkout()?.hasRemote === true &&
      (state === 'failed' || state === 'unavailable')
    );
  }

  private announceFileSync(
    state: MountState,
    reason: string | undefined,
    passing = false,
  ) {
    if (!this.host.checkout()?.hasRemote) return;
    if (state !== 'failed' && state !== 'unavailable') return;
    this.host.notifyOnce(
      'file-sync',
      `Delta: file sync is off (${reason ?? 'the mount failed'})${passing ? '; pi keeps trying to start it' : ''}. The conversation still syncs.`,
      'warning',
    );
  }

  /**
   * Stops file sync alone, as a pause does before sending what came before
   * it (S9.1). The captures still open end first, while the mount is up, so
   * the edits already made land.
   */
  async stopFileSync(): Promise<void> {
    const mount = this.letGoOfMount();
    clearTimeout(this.mountRestartTimer);
    this.mountRestartTimer = undefined;
    await this.host.capture.endAll();
    await this.stopMount(mount);
    this.host.recordChildren();
    this.host.refreshStatusLine();
  }

  /** The mount is let go of; it is among `stoppingMounts` until stopped. */
  letGoOfMount(): MountManager | undefined {
    const mount = this.mount;
    this.mount = undefined;
    if (mount) this.stoppingMounts.add(mount);
    return mount;
  }

  /**
   * Stops a mount the session has let go of, and keeps what it was. Once
   * shutting down, a `worktree` command under way, already signalled by
   * `cli.close`, is stopped without waiting for it to end by itself.
   */
  async stopMount(mount: MountManager | undefined): Promise<void> {
    if (!mount) return;
    await this.stoppingMounts.stop(mount, () =>
      mount.stop(this.host.stopped() ? 0 : undefined),
    );
    this.lastMount = {
      state:
        mount.state === 'mounted' || mount.state === 'starting'
          ? 'off'
          : mount.state,
      reason: mount.reason,
    };
  }

  /** Clears the timer that would start a failed mount again. */
  clearRestartTimer(): void {
    clearTimeout(this.mountRestartTimer);
    this.mountRestartTimer = undefined;
  }

  /** Counts the mount's restarts afresh, as `/delta resume` does. */
  resetRestarts(): void {
    this.mountRestarts = 0;
  }
}
