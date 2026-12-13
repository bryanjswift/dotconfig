// Sharing and unsharing a session's thread (SPEC section 8): `/delta share`
// with the organization, with people by address or privately, and
// `/delta unshare`, once the thread exists, and what they answer before it
// does (S8.10). Choosing the audience for new threads, creating the thread
// and starting to sync stay with the connection, in `session.ts`, which
// then hands over here.
//
// A command is about the thread the session had when it started. If the
// session continues in a new thread meanwhile (S6.7), the command sends
// nothing more and applies nothing more to the session's state; it reports
// what Delta had said about the earlier thread, and that the session moved
// on (S8.9).

import type {CliResult, DeltaCli, ThreadStatus} from './cli.ts';
import {sleep} from './processes.ts';
import type {
  ActionResult,
  ShareTarget,
  StatusError,
  Timing,
} from './session.ts';
import type {PersistedState} from './store.ts';

/** What sharing needs from the session's controller. */
export interface ShareHost {
  /** The session's state, read afresh: a new generation replaces it. */
  state(): PersistedState;
  save(): void;
  refreshStatusLine(): void;
  /**
   * Retries a one-shot command on retryable errors, while `current` (when
   * given) says that trying again still makes sense.
   */
  call<T>(
    fn: () => Promise<CliResult<T>>,
    current?: () => boolean,
  ): Promise<CliResult<T>>;
  cli: Pick<
    DeltaCli,
    'threadShare' | 'threadInvite' | 'threadUnshare' | 'threadStatus'
  >;
  externalId(): string;
  /**
   * Takes in thread `threadId`'s URL, visibility and upload state, unless
   * the session no longer records into that thread.
   */
  applyThreadStatus(threadId: string, status: ThreadStatus): void;
  now(): number;
  timing: Pick<Timing, 'shareLinkWaitMs' | 'uploadWaitMs'>;
  /** The session has stopped: pi is shutting down. */
  stopped(): boolean;
  /** Aborted when the session stops, ending any wait. */
  signal: AbortSignal;
  /** The session's mode, once it is worked out. */
  mode(): 'manual' | 'private' | 'organization' | undefined;
  /** The session counts itself as not connected: Delta can't be reached. */
  offline(): boolean;
  /** The visibility a thread creation under way asks for. */
  creating(): 'private' | 'organization' | undefined;
  /** The visibility a thread this session creates now would have. */
  newThreadVisibility(): 'private' | 'organization';
}

/**
 * `delta`'s reason, to put in parentheses before a full stop: without the
 * full stop it may end with, so the message doesn't read `.).`.
 */
function reason(message: string | undefined): string {
  return (message ?? '').trimEnd().replace(/\.$/, '');
}

/** `text`, ending with a full stop unless it ends a sentence already. */
function sentence(text: string): string {
  const trimmed = text.trimEnd();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** The thread a command is about, as the command has learned it. */
interface Subject {
  threadId: string;
  /** The producer of that thread, which the next generation doesn't share. */
  externalId: string;
  /** Its link: the one cached when the command started, or Delta's since. */
  url: string | undefined;
  /** Whether the session still records into it. */
  current(): boolean;
}

function subjectOf(host: ShareHost, threadId: string): Subject {
  return {
    threadId,
    externalId: host.externalId(),
    url: host.state().url,
    current: () => host.state().threadId === threadId,
  };
}

/** Asks Delta about the subject, retrying while it is still the session's. */
function readStatus(host: ShareHost, s: Subject, retry = true) {
  const ask = () => host.cli.threadStatus(s.threadId, s.externalId);
  return retry ? host.call(ask, s.current) : ask();
}

/** Takes in what Delta said about the subject; the session's state only while it is current. */
function note(host: ShareHost, s: Subject, status: ThreadStatus): void {
  if (status.url) s.url = status.url;
  host.applyThreadStatus(s.threadId, status);
}

function earlier(s: Subject): string {
  return s.url ? `the earlier thread (${s.url})` : 'the earlier thread';
}

/**
 * What a command reports once the session has continued in a new thread
 * (S8.9): `outcome`, what Delta had said about the earlier thread, then the
 * move. It gives no link or visibility, which would be the earlier thread's.
 */
function moved(outcome: string, then = ''): ActionResult {
  return {
    ok: false,
    message: `${outcome} This session has since continued in a new thread.${then} /delta status says who can see the new thread.`,
  };
}

/**
 * What Delta said about sharing the earlier thread with `target`, for a
 * command that noticed the move only afterwards.
 */
function movedAfterSharing(
  s: Subject,
  target: ShareTarget,
  result: CliResult<Record<string, unknown>> | undefined,
): ActionResult {
  if (target.kind === 'private') {
    return moved(`Delta confirmed ${earlier(s)} private.`);
  }
  if (target.kind === 'organization') {
    return moved(
      result?.ok
        ? `Delta shared ${earlier(s)} with your organization.`
        : `Delta could not share ${earlier(s)} with your organization (${reason(result?.error.message)}).`,
    );
  }
  const outcome = result?.ok
    ? `For ${earlier(s)}: ${describeInvite(target.emails, result.value).message}`
    : `Delta could not send the invitation for ${earlier(s)} (${reason(result?.error.message)}).`;
  return moved(
    outcome,
    ` Run /delta share again to invite ${target.emails.join(', ')} to the new thread.`,
  );
}

/**
 * `/delta share`, once the session has its thread `threadId`: shares it
 * with the organization, invites people, or makes it private.
 */
export async function shareThread(
  host: ShareHost,
  target: ShareTarget,
  threadId: string,
): Promise<ActionResult> {
  const s = subjectOf(host, threadId);
  let result: CliResult<Record<string, unknown>> | undefined;
  if (target.kind === 'organization') {
    // From here on it may be visible to the organization.
    host.state().audience = 'organization';
    host.save();
    host.refreshStatusLine();
    result = await host.call(() => host.cli.threadShare(threadId), s.current);
  } else if (target.kind === 'emails') {
    result = await host.call(
      () => host.cli.threadInvite(threadId, target.emails),
      s.current,
    );
  } else {
    const made = await makePrivate(host, s, '/delta share private');
    if (!made.ok) {
      if (!s.current()) return moved(made.message);
      return {
        ok: false,
        message: made.message,
        url: host.state().url,
        visibility: host.state().visibility,
        details: made.details,
      };
    }
  }
  if (result?.ok) s.url = pickUrl(result.value) ?? s.url;
  if (!s.current()) return movedAfterSharing(s, target, result);
  if (result && !result.ok) {
    if (!host.stopped()) {
      const status = await readStatus(host, s, false);
      if (status.ok) note(host, s, status.value);
      if (!s.current()) return movedAfterSharing(s, target, result);
    }
    const org = target.kind === 'organization';
    const why = reason(result.error.message);
    const again = ' Run /delta share again when Delta can be reached.';
    // Offline, `delta`'s reason can read as something else, such as a
    // sign-in problem: that Delta can't be reached comes first. Delta may
    // have acted before its answer was lost, so nothing is said to be
    // undone.
    const failure =
      host.offline() && result.error.retryable
        ? `Delta can't be reached (${why}). ${org ? 'Sharing the thread with your organization' : 'The invitation'} wasn't confirmed.${again}`
        : `Delta could not ${org ? 'share the thread with your organization' : 'send the invitation'} (${why}).${result.error.retryable ? again : ''}`;
    return {
      ok: false,
      message: `${failure} /delta status says who can see the thread.`,
      details: result.error,
    };
  }
  // The link exists only once the first upload has finished.
  await waitForLink(host, s);
  if (!s.current()) return movedAfterSharing(s, target, result);
  const visibility = host.state().visibility;
  if (target.kind === 'private' && visibility === 'organization') {
    return {
      ok: false,
      message:
        'Delta still reports the thread as visible to your organization. Try /delta unshare.',
      url: host.state().url,
      visibility,
    };
  }
  const invited =
    target.kind === 'emails'
      ? describeInvite(target.emails, result?.ok ? result.value : undefined)
      : undefined;
  const message =
    target.kind === 'organization'
      ? 'Shared with your organization.'
      : (invited?.message ?? 'Syncing privately.');
  return {
    ok: invited?.ok ?? true,
    message,
    url: host.state().url ?? pickUrl(result?.ok ? result.value : undefined),
    visibility,
    details: result?.ok ? result.value : undefined,
  };
}

/**
 * What `/delta share` answers when it ends without a thread (S8.10): what
 * failed, then what the session has saved, read now, since a later command
 * may have changed it. The session is still asked to sync, so it may make
 * the thread later, but nothing says when.
 */
export function noThreadMade(
  host: ShareHost,
  target: ShareTarget,
  error: StatusError | undefined,
): ActionResult {
  const why = !error
    ? 'Could not create the Delta thread.'
    : host.offline() && error.retryable
      ? `Delta can't be reached (${reason(error.message)}). This session still has no thread.`
      : [error.message, ...(error.fix ? [error.fix] : [])]
          .map(sentence)
          .join(' ');
  const org = host.newThreadVisibility() === 'organization';
  const saved = `A thread this session creates from now on will be ${org ? 'visible to your organization' : 'private'}; it may create one without /delta share being run again.${org ? ' /delta unshare chooses private instead.' : ''}`;
  if (target.kind !== 'emails') return {ok: false, message: `${why} ${saved}`};
  return {
    ok: false,
    message: `${why} Nobody was invited. ${saved} Run /delta share again to invite ${target.emails.join(', ')} once the thread exists.`,
  };
}

/**
 * Asks Delta about the subject until it has a link, for up to
 * `shareLinkWaitMs`, or until the session moves on from it.
 */
async function waitForLink(host: ShareHost, s: Subject): Promise<void> {
  const deadline = host.now() + host.timing.shareLinkWaitMs;
  for (;;) {
    if (!s.current() || host.stopped()) return;
    const status = await readStatus(host, s, false);
    if (status.ok) note(host, s, status.value);
    const left = deadline - host.now();
    if (!s.current() || host.state().url || host.stopped() || left <= 0) {
      return;
    }
    await sleep(Math.min(250, left), host.signal);
  }
}

/** `/delta unshare`, for a session that isn't inert. */
export async function unshareThread(host: ShareHost): Promise<ActionResult> {
  host.state().visibilityChoice = 'private';
  host.save();
  const threadId = host.state().threadId;
  if (!threadId) return noThreadYet(host);
  const s = subjectOf(host, threadId);
  // Reported as `makePrivate` found it, with no read after.
  const made = await makePrivate(host, s, '/delta unshare');
  if (!s.current()) {
    return moved(
      made.ok ? `Delta confirmed ${earlier(s)} private.` : made.message,
    );
  }
  if (!made.ok) {
    return {ok: false, message: made.message, details: made.details};
  }
  return {
    ok: true,
    message:
      'The thread is private again. Invited people keep access, and syncing continues.',
    url: host.state().url,
    visibility: host.state().visibility,
    details: made.details,
  };
}

/**
 * `/delta unshare` before the session has a thread (S8.10): private is
 * saved for each thread the session asks Delta to create from then on, and
 * Delta is told nothing, so nothing is said to be confirmed (S8.5). A
 * creation under way that asks for the organization's visibility isn't
 * changed by that (issue #86), so the command then reports failure.
 */
function noThreadYet(host: ShareHost): ActionResult {
  if (host.creating() === 'organization') {
    return {
      ok: false,
      message:
        'This session is creating its Delta thread now and asked for it to be visible to your organization. The choice of private is saved for threads it creates from now on. Run /delta unshare again once /delta status shows a thread.',
    };
  }
  const mode = host.mode();
  const otherwise =
    mode === 'organization'
      ? ", although this repository's setting would otherwise share it with your organization"
      : '';
  const start =
    mode === 'manual' && !host.state().shared
      ? " This command doesn't start syncing; /delta share does."
      : '';
  return {
    ok: true,
    message: `This session has no Delta thread yet. A thread it creates from now on will be private${otherwise}.${start}`,
  };
}

/**
 * Makes the thread private, deciding only by what Delta says now, never by
 * what this session remembers: the thread can have been shared from the
 * Delta app or another session. It is private when `thread status` says so;
 * when this session created it private and Delta shows it has no Cloud
 * record yet (local only, or its upload still queued), so nobody can have
 * shared it; or once `thread unshare` succeeded and a status read after it
 * doesn't say `organization`. Otherwise it is unshared once Delta reports
 * it uploaded (Delta refuses `unshare` before its Cloud record exists),
 * waiting up to `uploadWaitMs` for that. A status that doesn't give the
 * visibility of an uploaded thread proves nothing. Success is never
 * reported unless it is known.
 *
 * Once the session has continued in a new thread, nothing more is sent
 * about the subject: an answer already asked for still decides, and
 * anything else is reported as not confirmed. pi shutting down is reported
 * only while the subject is still the session's.
 */
async function makePrivate(
  host: ShareHost,
  s: Subject,
  retry: string,
): Promise<
  | {ok: true; details?: unknown}
  | {ok: false; message: string; details?: unknown}
> {
  const created = host.state().createdVisibility === 'private';
  const read = () => readStatus(host, s);
  const isPrivate = (details?: unknown) => {
    if (s.current()) {
      host.state().audience = 'private';
      host.save();
      host.refreshStatusLine();
    }
    return {ok: true as const, details};
  };
  // Every failure says so: whatever this session remembers, the thread
  // can have been shared from the Delta app or another session. Running
  // the command again would be about the new thread, once there is one.
  const unconfirmed = (why: string, details?: unknown, again = true) => {
    const which = s.current() ? 'the thread' : earlier(s);
    const advice =
      again && s.current() ? ` Run ${retry} again in a minute.` : '';
    return {
      ok: false as const,
      message: `${why}, so ${which} may still be visible to your organization.${advice}`,
      details,
    };
  };
  const shuttingDown = () =>
    unconfirmed(
      'pi is shutting down before Delta confirmed the thread private',
      undefined,
      false,
    );
  const notYet = () =>
    unconfirmed('Delta had not yet confirmed the thread private');
  const deadline = host.now() + host.timing.uploadWaitMs;
  for (let first = true; ; first = false) {
    const status = await read();
    if (host.stopped() && s.current()) return shuttingDown();
    if (status.ok) {
      note(host, s, status.value);
      const v = status.value;
      if (v.visibility === 'private') return isPrivate();
      const noCloudRecord =
        v.visibility !== 'organization' &&
        (v.access?.state === 'local_only' || v.upload?.state === 'queued');
      if (created && noCloudRecord) return isPrivate();
      if (v.upload?.state === 'uploaded') break;
    } else if (first) {
      return unconfirmed(
        `Delta could not be asked whether this thread is private (${reason(status.error.message)})`,
        status.error,
      );
    }
    if (!s.current()) return notYet();
    const left = deadline - host.now();
    if (left <= 0) {
      return unconfirmed(
        "This thread could not be confirmed private, because Delta hasn't finished uploading it",
      );
    }
    await sleep(Math.min(250, left), host.signal);
    if (!s.current()) return notYet();
  }
  if (!s.current()) return notYet();
  const result = await host.call(
    () => host.cli.threadUnshare(s.threadId),
    s.current,
  );
  if (host.stopped() && s.current()) return shuttingDown();
  if (!result.ok) {
    const noRecord =
      result.error.code === 'not_shared' ||
      /no Cloud record/i.test(result.error.message);
    // Created private, and Delta says it has no Cloud record: private.
    if (noRecord && created) return isPrivate();
    return unconfirmed(
      `Delta did not make the thread private (${reason(result.error.message)})`,
      result.error,
      result.error.retryable,
    );
  }
  if (!s.current()) {
    return unconfirmed(
      'Delta accepted the unshare but had not yet confirmed the thread private',
    );
  }
  // Confirm: the visibility seen before the unshare is stale now.
  host.state().visibility = undefined;
  const confirmed = await read();
  if (host.stopped() && s.current()) return shuttingDown();
  if (!confirmed.ok) {
    return unconfirmed(
      `Delta accepted the unshare, but could not be asked to confirm that the thread is private (${reason(confirmed.error.message)})`,
      confirmed.error,
    );
  }
  note(host, s, confirmed.value);
  if (confirmed.value.visibility === 'organization') {
    const which = s.current() ? 'the thread' : earlier(s);
    return {
      ok: false,
      message: `Delta still reports ${which} as visible to your organization.${s.current() ? ` Run ${retry} again.` : ''}`,
    };
  }
  return isPrivate(result.value);
}

/**
 * What `thread invite` did, address by address. The command exits 0 and
 * prints `"operation":"invited"` even when it invited nobody; only its
 * `results` say who was invited, in no particular order.
 */
export function describeInvite(
  emails: readonly string[],
  value: Record<string, unknown> | undefined,
): {ok: boolean; message: string} {
  const results = Array.isArray(value?.results) ? value.results : undefined;
  if (!results) {
    return {
      ok: true,
      message: `Asked Delta to invite ${emails.join(', ')}. It didn't say who was invited, so check in Delta.`,
    };
  }
  const invited: string[] = [];
  const failed: string[] = [];
  const seen = new Set<string>();
  for (const entry of results) {
    if (typeof entry !== 'object' || entry === null) continue;
    const r = entry as Record<string, unknown>;
    const email = typeof r.email === 'string' ? r.email : undefined;
    if (!email) continue;
    seen.add(email);
    if (r.status === 'invited') invited.push(email);
    else if (r.reason === 'already_invited') {
      failed.push(`${email} (already invited)`);
    } else {
      const why =
        typeof r.message === 'string'
          ? r.message
          : typeof r.reason === 'string'
            ? r.reason
            : 'no reason given';
      failed.push(`${email} (${reason(why)})`);
    }
  }
  for (const email of emails) {
    if (!seen.has(email)) failed.push(`${email} (Delta reported nothing)`);
  }
  const parts: string[] = [];
  if (invited.length > 0) parts.push(`Invited ${invited.join(', ')}.`);
  if (failed.length > 0) parts.push(`Not invited: ${failed.join('; ')}.`);
  if (parts.length === 0) parts.push('Delta invited nobody.');
  return {ok: invited.length > 0, message: parts.join(' ')};
}

function pickUrl(
  value: Record<string, unknown> | undefined,
): string | undefined {
  return typeof value?.url === 'string' ? value.url : undefined;
}
