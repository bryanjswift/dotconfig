// The role of a pi session's own controller (`index.ts`); see `role.ts`.

import {realpathSync} from 'node:fs';
import path from 'node:path';
import type {EditCapture} from './capture.ts';
import {SUBAGENT_TOOL} from './config.ts';
import {savedChildState} from './housekeeping.ts';
import type {Role} from './role.ts';
import type {
  ConnectionState,
  SessionOptions,
  ToolCallEvent,
} from './session.ts';

/** What a session's role needs of its controller. */
export interface SessionRoleHost {
  /**
   * Kills the controller's processes at once. The same function every time,
   * so that it can be removed from `process` again.
   */
  readonly exitBackstop: () => void;
  /** Finds the checkout and the mode, then connects if the mode syncs. */
  initSession(): Promise<void>;
  /** Contract, sign-in, organization, thread, lost-state check. */
  ensureSessionThread(): Promise<boolean>;
  /** `recordSubagents` in `delta.json`. */
  recordSubagents(): boolean;
  capture(): EditCapture;
  conn(): ConnectionState;
  /** Connected, but Delta was lost and not yet heard from again. */
  linkDown(): boolean;
  /** The checkout is mounted. */
  mounted(): boolean;
  /** A record journalled now is held back until resume. */
  holding(): boolean;
}

/** What tells whether a session is a subagent's. */
export type SessionIdentity = Pick<
  SessionOptions,
  'sessionId' | 'sessionFile' | 'cwd' | 'subagentSessionsDir'
> & {stateDir: string};

export class SessionRole implements Role {
  readonly commandCwd: string;
  readonly attaching = false;
  private readonly host: SessionRoleHost;
  private readonly identity: SessionIdentity;

  constructor(host: SessionRoleHost, identity: SessionIdentity) {
    this.host = host;
    this.identity = identity;
    this.commandCwd = identity.cwd;
  }

  openedOnItsOwn(): boolean {
    return isSubagentSession(this.identity);
  }

  guardExit(): void {
    process.on('exit', this.host.exitBackstop);
  }

  adopt(): void {
    // A session's state is its own.
  }

  start(): Promise<void> {
    return this.host.initSession();
  }

  ensureThread(): Promise<boolean> {
    return this.host.ensureSessionThread();
  }

  maybeDone(): void {
    // A session's controller runs until pi ends the session.
  }

  unsentOutlook(): 'resend' {
    return 'resend';
  }

  createFailed(): boolean {
    return false;
  }

  toolCall(event: ToolCallEvent): Promise<void> | undefined {
    // Each subagent captures its own calls (see SUBAGENT_TOOL).
    if (this.host.recordSubagents() && event.toolName === SUBAGENT_TOOL) {
      return undefined;
    }
    return this.host.capture().start(event.toolCallId, event.toolName);
  }

  /** Edits reach the thread through this session's mount. */
  filesSyncing(): boolean {
    const host = this.host;
    return (
      host.conn() === 'connected' &&
      !host.linkDown() &&
      host.mounted() &&
      !host.holding()
    );
  }

  setupChanged(): void {
    // Only a subagent's tool calls wait for a setup.
  }

  release(): void {
    // Only a subagent's tool calls wait for a setup.
  }

  promptSender(): undefined {
    return undefined;
  }

  newGeneration(): void {
    // Only a subagent's thread belongs to another thread.
  }

  parentGivesUp(): boolean {
    return false;
  }

  close(): void {
    process.off('exit', this.host.exitBackstop);
  }
}

/**
 * Whether a session is a subagent's: its state says it was recorded as one
 * (`ChildThreadState`), or its file is where the subagents package keeps its
 * subagents' sessions. A subagent that was never recorded has no state, so
 * the state alone can't tell. pi's own forks also name a parent session in
 * their header, so the header doesn't count.
 */
function isSubagentSession(session: SessionIdentity): boolean {
  if (savedChildState(session.stateDir, session.sessionId)) return true;
  const dir = session.subagentSessionsDir;
  if (!dir || !session.sessionFile) return false;
  return isInside(realPath(dir), realPath(path.dirname(session.sessionFile)));
}

function realPath(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

function isInside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return (
    relative === '' ||
    (!relative.startsWith('..') && !path.isAbsolute(relative))
  );
}
