// What a session has let go of and is stopping: a sender, a watch or a
// mount it no longer uses, whose process may still be running. Each is kept
// until its stop has ended with its process gone, so that what looks for
// the session's processes still finds it (SPEC.md S13.3): the recorded
// children, the exit backstop, and the teardown that shutdown falls back on.
// One whose stop ended with its process still running stays: stopping is an
// attempt, and a process can outlive it.

export class Stopping<T> {
  private readonly parts = new Set<T>();
  private readonly running: (part: T) => boolean;

  /** `running` says whether a part's process may still be running. */
  constructor(running: (part: T) => boolean) {
    this.running = running;
  }

  /** Keeps `part`, if there is one, from now until `stop` has stopped it. */
  add<P extends T | undefined>(part: P): P {
    if (part !== undefined) this.parts.add(part);
    return part;
  }

  /**
   * Waits for `stop`, then forgets `part` unless its process may still be
   * running, however `stop` ended.
   */
  async stop(part: T, stop: () => Promise<void>): Promise<void> {
    try {
      await stop();
    } finally {
      if (!this.running(part)) this.parts.delete(part);
    }
  }

  /** Every part kept, in the order they were let go of. */
  get all(): T[] {
    return [...this.parts];
  }
}
