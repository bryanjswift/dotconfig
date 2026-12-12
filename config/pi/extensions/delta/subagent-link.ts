// A session's side of recording its subagents (`subagents.ts`): what it keeps
// for them, and all that a subagent's controller may read of, or ask of, the
// session that started it. Every controller has a link, so none has to ask
// which kind it is; only a session's is ever used, since a subagent's own
// subagents aren't recorded.

import type {CliResult} from './cli.ts';
import type {SubagentStatus} from './session.ts';

/** What the link needs of its session: each is read afresh when asked. */
export interface LinkHost {
  /** `recordSubagents` in `delta.json`. */
  recordSubagents(): boolean;
  /** The session's working directory. */
  cwd(): string;
  sessionId(): string;
  threadId(): string | undefined;
  externalId(): string;
  /** Whether the session's edits reach its thread now. */
  filesSyncing(): boolean;
  /** The worktree attached to the session's thread, when it is known to be. */
  worktree(): string | undefined;
  /** The last try to reach Delta found that `delta` can't be run (S3.5). */
  deltaMissing(): boolean;
  /** The session's connection is in a state where waiting at exit can't help. */
  cannotSend(): boolean;
  /** The session has stopped, or is giving up waiting at exit. */
  givesUp(): boolean;
  stopped(): boolean;
  /** Attaches `reference` to thread `target`, retried as any command is. */
  attach(reference: string, target: string): Promise<CliResult<unknown>>;
  /**
   * A recorded subagent waits for the session's thread: the session
   * connects, if it may, as it would for a record of its own.
   */
  threadNeeded(): void;
  notifyOnce(
    key: string,
    message: string,
    level: 'info' | 'warning' | 'error',
  ): void;
  reportError(context: string, err: unknown): void;
}

export class SubagentLink {
  private readonly host: LinkHost;
  /**
   * Subagents' controllers, told when the session's thread or worktree
   * appears, or the session pauses.
   */
  private readonly listeners = new Set<() => void>();
  /**
   * Threads of subagents that finished before the session's worktree was
   * attached: they get it once it is (`attachFinished`).
   */
  private readonly attaches = new Set<string>();
  /**
   * Recorded subagents' controllers whose records wait for the session's
   * thread, which their own threads are made under (`needThread`).
   */
  private readonly needing = new Set<object>();
  /** What `/delta status` says about subagents. */
  private info: () => SubagentStatus;
  /**
   * Reports a problem with a subagent's thread under the one notice about
   * subagents (S11.6); a notice of its own until a recorder sets it.
   */
  private problem: ((message: string) => void) | undefined;

  constructor(host: LinkHost) {
    this.host = host;
    const recordSubagents = host.recordSubagents();
    this.info = () =>
      recordSubagents ? {state: 'unavailable'} : {state: 'off_by_setting'};
  }

  // -------------------------------------------------------------------------
  // For the session and its recorder

  setStatus(info: () => SubagentStatus): void {
    this.info = info;
  }

  status(): SubagentStatus {
    return this.info();
  }

  setProblem(report: (message: string) => void): void {
    this.problem = report;
  }

  /** The session's thread or worktree changed, or the session paused. */
  changed(): void {
    for (const listener of [...this.listeners]) listener();
    this.attachFinished();
  }

  /**
   * A recorded subagent's records wait for the session's thread, which the
   * session doesn't have: whether it connects for them is the session's to
   * decide, as for a record of its own (S11.13).
   */
  threadWanted(): boolean {
    return this.needing.size > 0;
  }

  // -------------------------------------------------------------------------
  // For a subagent's controller

  listen(listener: () => void): void {
    this.listeners.add(listener);
  }

  unlisten(listener: () => void): void {
    this.listeners.delete(listener);
  }

  /**
   * `who`, a recorded subagent's controller, has records for a thread of
   * its own and the session has no thread to make it under: the session
   * is asked to connect, and keeps counting `who` until `noLongerNeeds`.
   */
  needThread(who: object): void {
    this.needing.add(who);
    this.host.threadNeeded();
  }

  /** `who` has its thread, or has shut down. */
  noLongerNeeds(who: object): void {
    this.needing.delete(who);
  }

  /**
   * A finished subagent's thread, created before the session attached its
   * worktree, which may still come: it is attached then.
   */
  attachLater(target: string): void {
    this.attaches.add(target);
    this.attachFinished();
  }

  cwd(): string {
    return this.host.cwd();
  }

  sessionId(): string {
    return this.host.sessionId();
  }

  threadId(): string | undefined {
    return this.host.threadId();
  }

  externalId(): string {
    return this.host.externalId();
  }

  filesSyncing(): boolean {
    return this.host.filesSyncing();
  }

  worktree(): string | undefined {
    return this.host.worktree();
  }

  deltaMissing(): boolean {
    return this.host.deltaMissing();
  }

  cannotSend(): boolean {
    return this.host.cannotSend();
  }

  givesUp(): boolean {
    return this.host.givesUp();
  }

  // -------------------------------------------------------------------------

  /** Gives finished subagents' threads the session's worktree, once known. */
  private attachFinished(): void {
    const reference = this.host.worktree();
    if (!reference || this.host.stopped()) return;
    for (const target of this.attaches) {
      this.attaches.delete(target);
      void this.host.attach(reference, target).then(
        (r) => {
          if (r.ok || r.error.code === 'stopped') return;
          const message = `the session's worktree could not be attached to it: ${r.error.message}`;
          if (this.problem) this.problem(message);
          else {
            this.host.notifyOnce(
              'child-attach',
              `Delta: a subagent's thread could not get the session's worktree (${r.error.message}).`,
              'warning',
            );
          }
        },
        (err) => this.host.reportError('Delta worktree attach failed', err),
      );
    }
  }
}
