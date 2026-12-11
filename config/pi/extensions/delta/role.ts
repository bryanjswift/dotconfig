// What differs between recording a pi session and recording one of its
// subagents (SPEC.md section 11). A controller (`session.ts`) is given one
// role when it is made, `SessionRole` (`role-session.ts`) or `SubagentRole`
// (`role-subagent.ts`), and asks it wherever the two differ. Nothing else in
// the controller tells them apart.

export interface Role {
  /** Where this controller runs `delta`. */
  readonly commandCwd: string;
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
