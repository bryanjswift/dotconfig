// The `/delta` command: parsing, the questions asked before sharing, and the
// text shown. It reaches the session through `SlashController` and the user
// through `SlashUI`, so tests need neither pi nor Delta. Only
// `registerDeltaCommand`, at the bottom, touches pi.

import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from '@earendil-works/pi-coding-agent';
import type {LogStatus} from './diagnostics.ts';
import type {
  ActionResult,
  DeltaSession,
  ShareTarget,
  StatusSnapshot,
} from './session.ts';

export type SlashController = Pick<
  DeltaSession,
  'pause' | 'resume' | 'share' | 'unshare' | 'status' | 'refreshStatus'
> &
  Partial<Pick<DeltaSession, 'log'>>;

/** Stands in for the controller when this session has none. */
export interface Inactive {
  /** Why, as the end of "Delta is not active in this session: …". */
  inactive: string;
}

type Level = 'info' | 'warning' | 'error';

export interface SlashUI {
  /** False in print and JSON modes, where no question can be asked. */
  hasUI: boolean;
  select(title: string, options: string[]): Promise<string | undefined>;
  confirm(title: string, message: string): Promise<boolean>;
  show(message: string, level: Level): void;
}

export const USAGE = [
  'Usage:',
  '  /delta [status]            show what this session syncs',
  '  /delta share               choose who can see this session',
  '  /delta share org|private   share with your organization, or sync for you only',
  '  /delta share EMAIL...      invite people by email',
  '  /delta unshare             make the thread private again',
  '  /delta pause               stop sending and syncing files',
  '  /delta resume              start again, sending what was held back',
].join('\n');

const CONVERSATION =
  'the conversation (messages, thinking, tool calls with their inputs and outputs, images)';
const FILES =
  "the checkout's files, including uncommitted and untracked ones, but not Git-ignored files";
const TWO_WAY =
  'File sync is two-way: edits made in the thread change your files.';
const NO_FILES =
  'This folder is not a Git checkout with a remote, so no files are synced.';

/** What a share makes visible, said before it happens. */
export function visibleContents(hasCheckout: boolean): string {
  return hasCheckout
    ? `${CONVERSATION} and ${FILES}. ${TWO_WAY}`
    : `${CONVERSATION}. ${NO_FILES}`;
}

export const CHOOSE_ORGANIZATION = 'My organization';
export const CHOOSE_PRIVATE = 'Only me (private sync)';
export const CHOOSE_CANCEL = 'Cancel';
export function shareQuestion(hasCheckout: boolean): string {
  return `Who should see this session in Delta?\n\nThey will see ${visibleContents(hasCheckout)}`;
}

export const CONFIRM_NO = 'No, leave sharing as it is';
export const CONFIRM_YES = 'Yes, share';

export const PAUSE_NOTE =
  'What is said while paused stays on this computer, and is sent if you resume this session.';

// ---------------------------------------------------------------------------
// Parsing and completion

export type SlashCommand =
  | {name: 'status' | 'unshare' | 'pause' | 'resume'}
  /** No target: ask. */
  | {name: 'share'; target?: ShareTarget}
  | {name: 'usage'; problem: string};

export function parseDeltaArgs(args: string): SlashCommand {
  const [first = 'status', ...rest] = args.trim().split(/\s+/).filter(Boolean);
  switch (first) {
    case 'status':
    case 'unshare':
    case 'pause':
    case 'resume':
      return rest.length === 0
        ? {name: first}
        : {name: 'usage', problem: `/delta ${first} takes no arguments.`};
    case 'share':
      return parseShare(rest);
    default:
      return {name: 'usage', problem: `Unknown subcommand: ${first}`};
  }
}

function parseShare(words: string[]): SlashCommand {
  const [first] = words;
  if (first === undefined) return {name: 'share'};
  if (words.length === 1 && first === 'org') {
    return {name: 'share', target: {kind: 'organization'}};
  }
  if (words.length === 1 && first === 'private') {
    return {name: 'share', target: {kind: 'private'}};
  }
  const emails = words.flatMap((w) => w.split(',')).filter(Boolean);
  if (emails.length > 0 && emails.every((w) => w.includes('@'))) {
    return {name: 'share', target: {kind: 'emails', emails}};
  }
  return {
    name: 'usage',
    problem: '/delta share takes org, private, or email addresses.',
  };
}

const SUBCOMMANDS: readonly [string, string][] = [
  ['status', 'Show what this session syncs'],
  ['share', 'Choose who can see this session'],
  ['unshare', 'Make the thread private again'],
  ['pause', 'Stop sending and syncing files'],
  ['resume', 'Start again'],
];

// `private` first: Enter on the list takes its first entry.
const SHARE_ARGUMENTS: readonly [string, string][] = [
  ['private', 'Sync for you only'],
  ['org', 'Share with your organization'],
];

/** `value` replaces everything typed after `/delta `. */
export function completeDeltaArgs(
  prefix: string,
): {value: string; label: string; description: string}[] | null {
  const share = /^share\s+(\S*)$/.exec(prefix);
  const typed = share ? (share[1] ?? '') : prefix;
  const items = (share ? SHARE_ARGUMENTS : SUBCOMMANDS)
    .filter(([word]) => word.startsWith(typed))
    .map(([word, description]) => ({
      value: share ? `share ${word}` : word,
      label: word,
      description,
    }));
  // Offering the word that is already typed would make Enter accept the
  // completion instead of running the command.
  if (items.length === 1 && items[0]?.label === typed) return null;
  return items.length > 0 ? items : null;
}

// ---------------------------------------------------------------------------
// Status

function ownedElsewhere(s: StatusSnapshot): string {
  const who = s.ownerPid ? ` (PID ${s.ownerPid})` : '';
  return `Delta is not active in this session: another pi process${who} owns this session and is syncing it. Use /delta there, or close it and run /reload here.`;
}

function describeSyncing(s: StatusSnapshot): string {
  if (s.pausePending) return 'yes, until the current turn finishes';
  switch (s.connection) {
    case 'connected':
      return 'yes';
    case 'starting':
      return 'not yet (starting)';
    case 'connecting':
      return 'not yet (connecting)';
    case 'idle':
      return 'not yet (connects when there is something to send)';
    case 'manual':
      return 'no (run /delta share to start)';
    case 'offline':
      return "no (not connected to Delta: it can't be reached. pi keeps trying, and what is queued is sent when it reconnects)";
    case 'paused':
      return 'no (paused)';
    case 'signed_out':
      return 'no (signed out)';
    case 'incompatible':
      return 'no (incompatible versions)';
    case 'not_installed':
      return 'no (the delta command is not installed)';
    case 'error':
      return 'no (error)';
    default:
      return 'no';
  }
}

function describeFileSync({
  mount,
  paused,
  pausePending,
}: StatusSnapshot): string {
  if (mount.state === 'mounted') return 'on (two-way)';
  if (mount.state === 'starting') {
    return mount.reason ? `starting (${mount.reason})` : 'starting';
  }
  // A pause in effect is why, whatever stopped the mount before it; but a
  // checkout that can't be mounted at all stays so after a resume.
  if (paused && !pausePending && mount.state !== 'unavailable') {
    return 'off (paused)';
  }
  return `off (${mount.reason ?? 'not connected to a thread'})`;
}

function describeAttribution({
  attribution,
  paused,
  pausePending,
}: StatusSnapshot): string {
  switch (attribution.state) {
    case 'on':
      return 'on';
    case 'off_by_setting':
      return 'off (attributeEdits is false in delta.json)';
    case 'not_mounted':
      // Nothing is captured while paused, mounted or not.
      if (paused && !pausePending) return 'off (paused)';
      return "off (the checkout isn't mounted)";
    case 'unsupported':
      return "off (this delta can't run `thread capture`)";
    case 'turned_off':
      return `turned off after errors (${attribution.reason})`;
    case 'stop_pending': {
      const pending = `Delta hasn't been told that ${attribution.calls === 1 ? 'a tool call' : `${attribution.calls} tool calls`} ended, so edits made now may be credited to ${attribution.calls === 1 ? 'it' : 'them'}; pi tells Delta again when it reconnects`;
      return attribution.turnedOff === undefined
        ? `unreliable: ${pending}`
        : `turned off after errors (${attribution.turnedOff}); also, ${pending}`;
    }
  }
}

function describeSubagents({subagents}: StatusSnapshot): string {
  switch (subagents.state) {
    case 'off_by_setting':
      return 'not recorded (recordSubagents is false in delta.json)';
    case 'unavailable': {
      const {problem} = subagents;
      if (!problem) return 'not recorded in this session';
      const fix = problem.fix ? `. ${problem.fix}` : '';
      return `not recorded in this session: ${problem.message}${fix}`;
    }
    case 'no_package':
      return 'none seen yet (no subagents package found)';
    case 'on': {
      const n = subagents.recorded;
      const line = `${n} thread${n === 1 ? '' : 's'} recorded in this session, ${subagents.recording} recording now`;
      const {failed, waiting} = subagents;
      if (failed === 0) return line;
      return `${line}; ${failed} subagent${failed === 1 ? "'s thread" : "s' threads"} could not be created, ${waiting} record${waiting === 1 ? '' : 's'} waiting`;
    }
  }
}

function describeQueued(s: StatusSnapshot): string {
  if (s.queued === 0 || !s.waitingForTurn) return String(s.queued);
  return `${s.queued}, waiting until nobody else is running a turn in the thread, or until a run starts here: sending them starts a turn, which would take over someone else's`;
}

function describeMode(s: StatusSnapshot): string {
  if (!s.mode) return 'not worked out yet';
  if (s.continuing) {
    const forNew = s.hasCheckout
      ? `The repository's setting for new sessions is ${s.mode} (${s.modeReason}).`
      : `New sessions here are ${s.mode} (${s.modeReason}).`;
    return `still syncing, because this session already has a Delta thread. ${forNew} /delta pause stops it.`;
  }
  return `${s.mode} (${s.modeReason})`;
}

/**
 * Who can see the thread. A thread that is, or will be, private by the
 * user's own choice (`/delta unshare`, `/delta share private`) in a session
 * whose mode shares with the organization says so, and so does one that
 * will be visible to the organization by the user's choice (`/delta share`)
 * in a session whose mode doesn't (S8.10). Not "will be" while connecting:
 * a thread being created then may have been asked for before the choice.
 */
function describeVisibility(s: StatusSnapshot): string {
  const org = s.mode === 'organization';
  const chosen =
    org && s.visibilityChoice === 'private' ? ', by your choice' : '';
  if (!s.threadId) {
    const will =
      s.visibilityChoice === 'organization' && !org
        ? 'visible to your organization'
        : chosen
          ? 'private'
          : undefined;
    return will && s.connection !== 'connecting'
      ? `no thread yet (it will be ${will}, by your choice)`
      : 'no thread yet';
  }
  if (s.visibility === 'private') return `private${chosen}`;
  return s.visibility ?? 'unknown';
}

export function formatStatus(s: StatusSnapshot): string {
  if (s.ownedElsewhere) return ownedElsewhere(s);
  if (s.subagentSession) {
    return "Delta is not active in this session: this is a subagent's session, so it isn't recorded on its own. A subagent is recorded only as part of the session that started it, when that session syncs.";
  }
  const unknown = (without: string) => (s.threadId ? 'unknown' : without);
  const lines = [
    'Delta',
    `Mode: ${describeMode(s)}`,
    `Syncing: ${describeSyncing(s)}`,
    `Thread: ${s.url ?? (s.threadId ? 'created, no link yet' : 'none yet')}`,
    `Visibility: ${describeVisibility(s)}`,
    `Upload: ${s.upload ?? unknown('nothing uploaded')}`,
    `Queued records: ${describeQueued(s)}`,
    `File sync: ${describeFileSync(s)}`,
    `Edit attribution: ${describeAttribution(s)}`,
    `Subagents: ${describeSubagents(s)}`,
    `Paused: ${s.pausePending ? 'after the current turn' : s.paused ? 'yes' : 'no'}`,
  ];
  if (s.error) {
    // Being offline passes by itself: what failed, not an error to fix.
    const label = s.connection === 'offline' ? 'Last failure' : 'Error';
    lines.push(`${label}: ${s.error.message}`);
    if (s.error.fix) lines.push(`Fix: ${s.error.fix}`);
  }
  return lines.join('\n');
}

/**
 * Where the diagnostic log is (S12.5), as the last line of `/delta status`;
 * nothing for a session this process doesn't hold.
 */
export function describeLog(
  s: StatusSnapshot,
  log: LogStatus | undefined,
): string | undefined {
  if (!log || s.ownedElsewhere || s.subagentSession) return undefined;
  switch (log.state) {
    case 'off':
      return 'Diagnostic log: off (diagnosticLog is false in delta.json)';
    case 'on':
      return `Diagnostic log: ${log.file}`;
    case 'failed':
      return `Diagnostic log: can't be written (${log.code}), so nothing more is added to ${log.file}`;
  }
}

/**
 * The mode is worked out in the background after `session_start`, so a command
 * run straight away (as in print mode) gives it a moment.
 */
async function settledStatus(c: SlashController): Promise<StatusSnapshot> {
  for (let i = 0; c.status().connection === 'starting' && i < 100; i++) {
    // Awaited by the command, and over within 50 ms.
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return c.refreshStatus();
}

// ---------------------------------------------------------------------------
// Dispatch

/** Runs `/delta <args>`. Never throws: failures are shown. */
export async function runDeltaCommand(
  args: string,
  controller: SlashController | Inactive,
  ui: SlashUI,
): Promise<void> {
  try {
    const command = parseDeltaArgs(args);
    if (command.name === 'usage') {
      ui.show(`${command.problem}\n${USAGE}`, 'warning');
      return;
    }
    if ('inactive' in controller) {
      ui.show(
        `Delta is not active in this session: ${controller.inactive}`,
        'warning',
      );
      return;
    }
    switch (command.name) {
      case 'status': {
        const status = await settledStatus(controller);
        const log = describeLog(status, controller.log?.status());
        const text = formatStatus(status);
        ui.show(log ? `${text}\n${log}` : text, 'info');
        return;
      }
      case 'share':
        await share(command.target, controller, ui);
        return;
      case 'unshare':
        showResult(await controller.unshare(), ui);
        return;
      case 'pause': {
        const result = controller.pause();
        showResult(result, ui, result.ok ? [PAUSE_NOTE] : []);
        return;
      }
      case 'resume':
        showResult(controller.resume(), ui);
        return;
    }
  } catch (err) {
    try {
      ui.show(
        `/delta failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    } catch {
      // nowhere left to report it
    }
  }
}

function showResult(
  result: ActionResult,
  ui: SlashUI,
  extra: string[] = [],
): void {
  ui.show([result.message, ...extra].join('\n'), result.ok ? 'info' : 'error');
}

async function share(
  given: ShareTarget | undefined,
  controller: SlashController,
  ui: SlashUI,
): Promise<void> {
  const before = controller.status();
  if (before.ownedElsewhere) {
    ui.show(ownedElsewhere(before), 'warning');
    return;
  }
  // `confirm` and `select` answer "no" by themselves without a UI, so the
  // explicit argument is the confirmation there.
  let target = given;
  if (!target) {
    if (!ui.hasUI) {
      ui.show(`Say who to share with.\n${USAGE}`, 'warning');
      return;
    }
    // The narrowest audience first: Enter on the list takes its first entry.
    const choice = await ui.select(shareQuestion(before.hasCheckout), [
      CHOOSE_PRIVATE,
      CHOOSE_ORGANIZATION,
      CHOOSE_CANCEL,
    ]);
    if (choice === CHOOSE_ORGANIZATION) target = {kind: 'organization'};
    else if (choice === CHOOSE_PRIVATE) target = {kind: 'private'};
  }
  // Anything wider than "only me" is confirmed, however it was chosen.
  if (target && ui.hasUI && target.kind !== 'private') {
    const [title, who] =
      target.kind === 'organization'
        ? [
            'Share this session with your organization?',
            'Everyone in your organization',
          ]
        : [
            `Invite ${target.emails.join(', ')} to this session?`,
            'The people you invite',
          ];
    const yes = await ui.confirm(
      title,
      `${who} will see ${visibleContents(before.hasCheckout)}`,
    );
    if (!yes) target = undefined;
  }
  if (!target) {
    ui.show('Cancelled. Sharing is unchanged.', 'info');
    return;
  }

  const result = await controller.share(target);
  const extra: string[] = [];
  if (result.ok) {
    extra.push(
      result.url ?? 'The thread has no link yet; /delta status will show it.',
    );
    if (controller.status().paused) {
      extra.push('Delta is paused: nothing new is sent until /delta resume.');
    }
  }
  showResult(result, ui, extra);
}

// ---------------------------------------------------------------------------
// pi

function piUI(ctx: ExtensionCommandContext): SlashUI {
  return {
    hasUI: ctx.hasUI,
    select: (title, options) => ctx.ui.select(title, options),
    // A list with "No" first, not pi's confirm dialog: that one preselects
    // "Yes", so a stray Enter would share.
    confirm: async (title, message) =>
      (await ctx.ui.select(`${title}\n\n${message}`, [
        CONFIRM_NO,
        CONFIRM_YES,
      ])) === CONFIRM_YES,
    show(message, level) {
      // stderr: in JSON mode stdout is the protocol.
      if (ctx.hasUI) ctx.ui.notify(message, level);
      else console.error(message);
    },
  };
}

/** `current` is asked on every run: the session changes under `/new` and friends. */
export function registerDeltaCommand(
  pi: ExtensionAPI,
  current: () => SlashController | Inactive,
): void {
  pi.registerCommand('delta', {
    description: 'Delta thread: status, share, unshare, pause, resume',
    getArgumentCompletions: completeDeltaArgs,
    handler: (args, ctx) => runDeltaCommand(args, current(), piUI(ctx)),
  });
}
