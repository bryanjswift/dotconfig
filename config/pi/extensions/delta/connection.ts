// The rules that combine a session's state into what it may do and what it
// shows: whether it may send, the word the footer and /delta status show for
// the connection, the word it settles on when it isn't connecting, and
// whether waiting at exit can help. Each is a pure function of a plain
// description of the session (`Facts`), which `session.ts` reads from its
// fields at the moment it asks, so a rule here reads nothing else and writes
// nothing. The session keeps every field and decides when to ask.

import type {Mode} from './config.ts';

export type ConnectionState =
  | 'starting'
  | 'manual'
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'offline'
  | 'paused'
  | 'signed_out'
  | 'incompatible'
  | 'error'
  /** The `delta` executable can't be run. Quiet: no notice, footer as if off. */
  | 'not_installed'
  | 'inactive'
  | 'stopped';

/** Connection states in which waiting at shutdown can't help. */
const GIVE_UP_STATES = new Set<ConnectionState>([
  'signed_out',
  'incompatible',
  'error',
  'not_installed',
  'offline',
]);

/** A session's state as the rules here read it. */
export interface Facts {
  /** Another pi holds the session, or it is a subagent's opened on its own. */
  inert: boolean;
  /** Shutdown has stopped everything. */
  stopped: boolean;
  /** The journal couldn't be written: nothing more is sent this process. */
  journalBroken: boolean;
  /** The mode; undefined until it is known. */
  mode: Mode | undefined;
  /** The session has a thread. */
  thread: boolean;
  /** `/delta share` was run. */
  shared: boolean;
  /** The saved pause: set from `/delta pause`, also while it waits for a run. */
  paused: boolean;
  /** The pause was asked for during a run and takes effect when it ends. */
  pausePending: boolean;
  /** The pause is sending what was journalled before it took effect. */
  pauseDraining: boolean;
  /** The session's own word for its connection. */
  conn: ConnectionState;
  /** Delta couldn't be reached and hasn't been since. */
  outage: boolean;
  /** The watch exited by itself and none has been ready since. */
  watchLost: boolean;
  /** The current `thread append` has lost Delta and not heard from it again. */
  senderUnreachable: boolean;
}

/**
 * Connected, but the watch or the sender has just lost Delta and not yet
 * heard from it again.
 */
export function linkDown(f: Facts): boolean {
  return f.conn === 'connected' && (f.watchLost || f.senderUnreachable);
}

/**
 * What the footer and /delta status show as the connection: a try to
 * reconnect while Delta can't be reached, and a connection that has lost
 * Delta, are shown as offline.
 */
export function shownConn(f: Facts): ConnectionState {
  if (f.conn === 'connecting' && f.outage) return 'offline';
  return linkDown(f) ? 'offline' : f.conn;
}

/** Connected, and nothing has lost Delta since: what file sync needs. */
export function linkUsable(f: Facts): boolean {
  return f.conn === 'connected' && !linkDown(f);
}

/**
 * Whether the session may connect and send. Not while shutdown is closing
 * the session down, which still sends: `closing` isn't read. A pause asked
 * for during a run, or one sending what came before it, still allows it.
 * Before the mode is known it is true with a thread or `shared`, and false
 * otherwise, so a caller that must wait for the mode checks it as well.
 */
export function sendingAllowed(f: Facts): boolean {
  if (f.inert || f.stopped || f.journalBroken) return false;
  if (f.paused && !f.pausePending && !f.pauseDraining) return false;
  if (f.thread || f.shared) return true;
  return f.mode === 'private' || f.mode === 'organization';
}

/** The pause holds: a record journalled now is held back until resume. */
export function pauseInEffect(f: Facts): boolean {
  return f.paused && !f.pausePending;
}

/**
 * The word for a session that isn't connecting, or none once it has stopped
 * or its journal has failed. It is never `starting`: before the mode is
 * known it is `manual` with no thread and no `shared`, and `idle` with one.
 */
export function settledWord(f: Facts): ConnectionState | undefined {
  if (f.stopped || f.journalBroken) return undefined;
  if (pauseInEffect(f)) return 'paused';
  return sendingAllowed(f) ? 'idle' : 'manual';
}

/**
 * The word once the mode is first known, or none when the journal has
 * failed and the word is left as it is. The saved pause comes first, also
 * over a failed journal and while the pause waits for a run to end.
 */
export function initialWord(f: Facts): ConnectionState | undefined {
  if (f.paused) return 'paused';
  if (f.journalBroken) return undefined;
  return sendingAllowed(f) ? 'idle' : 'manual';
}

/** Records wait for nobody else to be running a turn, and Delta is reached. */
export function waitingForTurn(
  guardFrom: number | undefined,
  shown: ConnectionState,
): boolean {
  return guardFrom !== undefined && shown === 'connected';
}

/** A connection state in which waiting for Delta can't help. */
export function cannotSend(conn: ConnectionState): boolean {
  return GIVE_UP_STATES.has(conn);
}

/** What `givesUpAtExit` reads besides the facts. */
export interface ExitFacts {
  hasSender: boolean;
  /** The sender's exits since its last receipt; 0 without a sender. */
  senderFailures: number;
  /** A connect from `maybeConnect` is queued or running. */
  connectQueued: boolean;
  /** Read only when the rule that needs the time is reached. */
  now: () => number;
  /** The earliest time a connect may start; read after the time, then only. */
  nextConnectAt: () => number;
  /** The answer while the mode is unknown. */
  modeUnknown: 'gives up' | 'waits';
}

/**
 * Whether waiting at exit can't help, once the journal, the marks and the
 * parent have been asked. A pause in effect decides alone: waiting helps
 * only while a sender is still sending what came before it. The raw `conn`
 * is read, so a try to reconnect shown as offline is waited for.
 */
export function givesUpAtExit(f: Facts, x: ExitFacts): boolean {
  if (pauseInEffect(f)) return !x.hasSender;
  if (!f.mode) return x.modeUnknown === 'gives up';
  if (!sendingAllowed(f)) return true;
  if (cannotSend(f.conn)) return true;
  if (x.hasSender && x.senderFailures >= 2) return true;
  if (!x.hasSender && !x.connectQueued && x.now() < x.nextConnectAt()) {
    return true;
  }
  return false;
}
