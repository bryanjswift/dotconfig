// What differs between recording a pi session and recording one of its
// subagents (SPEC.md section 11). A controller (`session.ts`) is given one
// role when it is made, `SessionRole` (`role-session.ts`) or `SubagentRole`
// (`role-subagent.ts`), and asks it wherever the two differ. Nothing else in
// the controller tells them apart.

import type {ToolCallEvent} from './session.ts';

export interface Role {
  /** Where this controller runs `delta`. */
  readonly commandCwd: string;
  /** A subagent's `worktree attach` is running. */
  readonly attaching: boolean;
  /**
   * A subagent's session opened on its own, which isn't recorded (S11.9).
   * Asked before the lock or the state is touched.
   */
  openedOnItsOwn(): boolean;
  /**
   * Called once the state is loaded and this process's leftover processes
   * are being stopped: sets up what stops this controller's processes when
   * pi exits.
   */
  guardExit(): void;
  /**
   * Called once the state is loaded, before leftover processes are listed:
   * takes this controller's place in it.
   */
  adopt(): void;
  /**
   * The setup that runs after the constructor: finding the mode, then
   * connecting when there is something to send. Never throws before its
   * first `await`.
   */
  start(): Promise<void>;
  /** Creates this controller's thread, or finds it; false when it can't now. */
  ensureThread(): Promise<boolean>;
  /** Shuts a subagent's controller down once it has nothing left to do. */
  maybeDone(): void;
  /**
   * What resuming does for the records still unsent, once the journal and
   * `delta` itself are known to be usable (`DeltaSession.unsentOutlook`).
   */
  unsentOutlook(): 'resend' | 'never' | 'quiet';
  /** The last try to create a subagent's thread failed. */
  createFailed(): boolean;
  /**
   * A tool call that isn't nested: what pi waits for before running it, or
   * undefined when nothing waits. Synchronous; it may throw, and the
   * controller reports that. `waitMs` is what is left of a subagent's wait
   * (`childConnectWaitMs`) when the recorder already spent some of it.
   */
  toolCall(
    event: ToolCallEvent,
    waitMs: number | undefined,
  ): Promise<void> | undefined;
  /** Whether edits made now would reach the thread. */
  filesSyncing(): boolean;
  /**
   * The connection or a subagent's setup may have changed: tool calls
   * waiting for that setup go on once it is no longer under way.
   */
  setupChanged(): void;
  /** Nothing is set up any more: no tool call waits for it. */
  release(): void;
  /** The producer a prompt comes from, or undefined for the user's own. */
  promptSender(): string | undefined;
  /**
   * A new generation is starting: forgets, in the same save, what belonged
   * to the old producer's thread.
   */
  newGeneration(): void;
  /**
   * At exit: waiting for this controller's records can't help, because of
   * the session that started it (S6.4).
   */
  parentGivesUp(): boolean;
  /** Shutdown has ended. */
  close(): void;
}
