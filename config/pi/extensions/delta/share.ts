// Sharing and unsharing a session's thread (SPEC section 8): `/delta share`
// with the organization, with people by address or privately, and
// `/delta unshare`, once the thread exists. Choosing the audience for new
// threads, creating the thread and starting to sync stay with the
// connection, in `session.ts`, which then hands over here.

import {
  type CliResult,
  type DeltaCli,
  sleep,
  type ThreadStatus,
} from './cli.ts';
import type {ActionResult, ShareTarget, Timing} from './session.ts';
import type {PersistedState} from './store.ts';

/** What sharing needs from the session's controller. */
export interface ShareHost {
  /** The session's state, read afresh: a new generation replaces it. */
  state(): PersistedState;
  save(): void;
  refreshStatusLine(): void;
  /** Retries a one-shot command on retryable errors. */
  call<T>(fn: () => Promise<CliResult<T>>): Promise<CliResult<T>>;
  cli: Pick<
    DeltaCli,
    'threadShare' | 'threadInvite' | 'threadUnshare' | 'threadStatus'
  >;
  externalId(): string;
  /** Takes in the thread's URL, visibility and upload state. */
  applyThreadStatus(status: ThreadStatus): void;
  /** Asks Delta for the thread's URL, visibility and upload state. */
  refreshStatus(): Promise<unknown>;
  now(): number;
  timing: Pick<Timing, 'shareLinkWaitMs' | 'uploadWaitMs'>;
  /** The session has stopped: pi is shutting down. */
  stopped(): boolean;
  /** Aborted when the session stops, ending any wait. */
  signal: AbortSignal;
}

/**
 * Whether the session no longer records into `threadId`: it continued in a
 * new thread (S6.7) while a command about `threadId` waited on Delta.
 */
function movedOn(host: ShareHost, threadId: string): boolean {
  return host.state().threadId !== threadId;
}

/**
 * What a command about the thread at `url` reports once the session has
 * continued in a new thread (S8.9). It gives no link or visibility: what
 * Delta said is about the earlier thread, which isn't the session's now.
 */
function moved(url: string | undefined, outcome: string): ActionResult {
  const earlier = url ? ` (${url})` : '';
  return {
    ok: false,
    message: `This session continued in a new thread while Delta was being asked about the earlier one${earlier}${outcome} /delta status says who can see the new thread.`,
  };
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
  const url = host.state().url;
  let result: CliResult<Record<string, unknown>> | undefined;
  if (target.kind === 'organization') {
    // From here on it may be visible to the organization.
    host.state().audience = 'organization';
    host.save();
    host.refreshStatusLine();
    result = await host.call(() => host.cli.threadShare(threadId));
  } else if (target.kind === 'emails') {
    result = await host.call(() =>
      host.cli.threadInvite(threadId, target.emails),
    );
  } else {
    const made = await makePrivate(host, threadId, '/delta share private');
    if (!made.ok) {
      if (made.moved) return {ok: false, message: made.message};
      return {
        ok: false,
        message: made.message,
        url: host.state().url,
        visibility: host.state().visibility,
        details: made.details,
      };
    }
  }
  if (movedOn(host, threadId)) {
    return moved(
      url,
      target.kind === 'emails'
        ? `. Run /delta share again to invite ${target.emails.join(', ')} to the new thread.`
        : '.',
    );
  }
  if (result && !result.ok) {
    await host.refreshStatus();
    const what =
      target.kind === 'organization'
        ? 'share the thread with your organization'
        : 'send the invitation';
    const again = result.error.retryable
      ? ` Run /delta share again when Delta can be reached.`
      : '';
    return {
      ok: false,
      message: `Delta could not ${what} (${result.error.message}).${again} /delta status says who can see the thread.`,
      details: result.error,
    };
  }
  // The link exists only once the first upload has finished.
  await waitForLink(host, threadId);
  if (movedOn(host, threadId)) return moved(url, '.');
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
 * Refreshes status until thread `threadId` has a link, for up to
 * `shareLinkWaitMs`, or until the session has moved on from it.
 */
async function waitForLink(host: ShareHost, threadId: string): Promise<void> {
  const deadline = host.now() + host.timing.shareLinkWaitMs;
  for (;;) {
    if (movedOn(host, threadId)) return;
    await host.refreshStatus();
    const left = deadline - host.now();
    if (host.state().url || host.stopped() || left <= 0) return;
    await sleep(Math.min(250, left), host.signal);
  }
}

/** `/delta unshare`, for a session that isn't inert. */
export async function unshareThread(host: ShareHost): Promise<ActionResult> {
  host.state().visibilityChoice = 'private';
  host.save();
  const threadId = host.state().threadId;
  if (!threadId)
    return {ok: false, message: 'This session has no Delta thread.'};
  // Reported as `makePrivate` found it, with no read after.
  const made = await makePrivate(host, threadId, '/delta unshare');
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
 * reported unless it is known. Once the session has continued in a new
 * thread, nothing Delta says about `threadId` is applied any more.
 */
async function makePrivate(
  host: ShareHost,
  threadId: string,
  retry: string,
): Promise<
  | {ok: true; details?: unknown}
  | {ok: false; message: string; details?: unknown; moved?: true}
> {
  const {url, createdVisibility} = host.state();
  const created = createdVisibility === 'private';
  const read = () =>
    host.call(() => host.cli.threadStatus(threadId, host.externalId()));
  const isPrivate = (details?: unknown) => {
    host.state().audience = 'private';
    host.save();
    host.refreshStatusLine();
    return {ok: true as const, details};
  };
  // Every failure says so: whatever this session remembers, the thread
  // can have been shared from the Delta app or another session.
  const unconfirmed = (why: string, details?: unknown, again = true) => ({
    ok: false as const,
    message: `${why}, so the thread may still be visible to your organization.${again ? ` Run ${retry} again in a minute.` : ''}`,
    details,
  });
  const shuttingDown = () =>
    unconfirmed(
      'pi is shutting down before Delta confirmed the thread private',
      undefined,
      false,
    );
  const movedAway = () => ({
    ...moved(
      url,
      ', so the earlier thread may still be visible to your organization.',
    ),
    moved: true as const,
  });
  const deadline = host.now() + host.timing.uploadWaitMs;
  for (let first = true; ; first = false) {
    const status = await read();
    if (host.stopped()) return shuttingDown();
    if (movedOn(host, threadId)) return movedAway();
    if (status.ok) {
      host.applyThreadStatus(status.value);
      const v = status.value;
      if (v.visibility === 'private') return isPrivate();
      const noCloudRecord =
        v.visibility !== 'organization' &&
        (v.access?.state === 'local_only' || v.upload?.state === 'queued');
      if (created && noCloudRecord) return isPrivate();
      if (v.upload?.state === 'uploaded') break;
    } else if (first) {
      return unconfirmed(
        `Delta could not be asked whether this thread is private (${status.error.message})`,
        status.error,
      );
    }
    const left = deadline - host.now();
    if (left <= 0) {
      return unconfirmed(
        "This thread could not be confirmed private, because Delta hasn't finished uploading it",
      );
    }
    await sleep(Math.min(250, left), host.signal);
  }
  const result = await host.call(() => host.cli.threadUnshare(threadId));
  if (host.stopped()) return shuttingDown();
  if (movedOn(host, threadId)) return movedAway();
  if (!result.ok) {
    const noRecord =
      result.error.code === 'not_shared' ||
      /no Cloud record/i.test(result.error.message);
    // Created private, and Delta says it has no Cloud record: private.
    if (noRecord && created) return isPrivate();
    return unconfirmed(
      `Delta did not make the thread private (${result.error.message})`,
      result.error,
      result.error.retryable,
    );
  }
  // Confirm: the visibility seen before the unshare is stale now.
  host.state().visibility = undefined;
  const confirmed = await read();
  if (host.stopped()) return shuttingDown();
  if (movedOn(host, threadId)) return movedAway();
  if (!confirmed.ok) {
    return unconfirmed(
      `Delta accepted the unshare, but could not be asked to confirm that the thread is private (${confirmed.error.message})`,
      confirmed.error,
    );
  }
  host.applyThreadStatus(confirmed.value);
  if (confirmed.value.visibility === 'organization') {
    return {
      ok: false,
      message: `Delta still reports the thread as visible to your organization. Run ${retry} again.`,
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
      failed.push(`${email} (${why})`);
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
