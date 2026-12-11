// The role of a recorded subagent's controller, made by `subagents.ts`: its
// conversation is a child thread of the thread of the session that started
// it (SPEC.md section 11). See `role.ts`.

import type {Role} from './role.ts';
import type {SessionStore} from './store.ts';
import type {SubagentLink} from './subagent-link.ts';

/** What a subagent's role needs of its controller. */
export interface SubagentRoleHost {
  store(): SessionStore;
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

  constructor(host: SubagentRoleHost, link: SubagentLink) {
    this.host = host;
    this.link = link;
    this.commandCwd = link.cwd();
  }

  /** Its own state says it is a subagent's: that is what it records. */
  openedOnItsOwn(): boolean {
    return false;
  }

  guardExit(): void {
    // A subagent's processes are stopped by the backstop of `subagents.ts`.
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

  close(): void {}
}
