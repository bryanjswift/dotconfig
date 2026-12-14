# Failure switches for the Delta CLI stand-in

[Archived switches.ts](https://github.com/bryanjswift/dotconfig/blob/8525689efe065dd1ec161bbae604e420e4674f07/config/pi/extensions/delta/test/switches.ts) · [Reference notes](README.md)

This is a historical listing, not a runnable test. Section numbers in the
comments refer to the archived documents, not the current specification.
One historical comment uses “child threads” for the Delta threads.

```ts
// The switches that make the stand-in for `delta` (`fake-delta.mjs`) fail,
// lag or answer differently. A test hands them to `FakeDelta.script()`, which
// writes them to `script.json`, and the stand-in reads that file as it runs.
// All are optional. A new script replaces the old one, but what a counted
// switch ("the next n") has used up stays used up.
//
// This is their one definition. The type check refuses a name that
// `Switches` doesn't have, in an object written where it is passed.
// `checkSwitches` refuses it at run time wherever it came from, going by
// `NAMES`, which the type check keeps in step with `Switches`.
//
// "Observed" says which behaviour of Delta a switch stands for, as far as
// this repository records it. `SPEC.md` section 17 says what has been checked
// against Delta itself. "Contract" with a number is a section of the Delta CLI
// contract reference.
//
// The stand-in loads this file too, each time it starts, so it imports
// nothing.

export interface Switches {
  /**
   * `thread contract` reports these versions instead of 8 to 13.
   *
   * Observed: not recorded. `SPEC.md` section 17: an unsuitable `delta`
   * version has been checked only with a stand-in.
   */
  contract?: {
    /** The oldest contract version this `delta` speaks. */
    min: number;
    /** The newest. */
    max: number;
  };

  /**
   * `auth status` prints `signed_out` and exits 1. Other commands work as
   * before.
   *
   * Observed: not recorded. `SPEC.md` section 17: a real sign-out wasn't
   * tried.
   */
  signedOut?: boolean;

  /**
   * Delta can't be reached: every command prints a retryable `disconnected`
   * error and exits 1 (`worktree` ones 2), and a running `thread watch` or
   * `thread append` prints it and exits within 25 ms, without a receipt for
   * what it was given. A running `worktree mount` keeps the checkout.
   *
   * Observed: not recorded. `SPEC.md` section 17: real network loss and a
   * stopped Delta app weren't tried.
   */
  offline?: boolean;

  /**
   * The first n runs of a command print a retryable `disconnected` error and
   * exit 1 (`auth status` exits 2).
   *
   * Observed: a test uses it on `thread watch` for the Delta app
   * cold-starting. Otherwise not recorded.
   */
  failFirst?: {
    /** `thread watch`. */
    watch?: number;
    /** `thread append`. */
    append?: number;
    /** `thread status`. */
    status?: number;
    /** `thread create`, with or without `--parent`. */
    create?: number;
    /** `auth status`. */
    auth?: number;
  };

  /**
   * The named commands wait this many milliseconds before doing anything, and
   * each such process adds its PID to `oneshot-pids.jsonl`. Meant for the
   * commands that answer once and exit.
   *
   * Observed: not recorded.
   */
  delays?: Partial<Record<Command, number>>;

  /**
   * The named commands wait, before doing anything, until a script without
   * the command here replaces this one. Each adds its PID to
   * `oneshot-pids.jsonl` once it is waiting, with the `heldIgnoreTerm`
   * handler in place.
   *
   * Observed: not recorded. It lets a test choose when Delta answers.
   */
  held?: Partial<Record<Command, boolean>>;

  /**
   * A command waiting under `held` ignores SIGTERM, adding its PID to
   * `oneshot-pids.jsonl` under its command and ` SIGTERM` each time one
   * arrives.
   *
   * Observed: not recorded.
   */
  heldIgnoreTerm?: boolean;

  /**
   * The next n lines that any `thread append` reads are answered with
   * `disconnected`, which ends the process: nothing of them is stored.
   *
   * Observed: contract 2.4. `SPEC.md` section 16: a session where only
   * `thread append` keeps failing has been seen only with the stand-in.
   */
  appendFailLines?: number;

  /**
   * `thread append` answers the record with a given sequence number with an
   * error, which ends the process: the record isn't stored.
   *
   * Observed: not recorded. The test chooses the error.
   */
  reject?: Rejection[];

  /**
   * `thread append` answers the record with this sequence number with
   * `sequence_gap`, once, although none is missing.
   *
   * Observed: not recorded. The tests use it to make a session continue in a
   * new thread (S6.7).
   */
  gapAt?: number;

  /**
   * `thread append` waits this long before it stores each record and prints
   * its receipt. An append takes the value that holds when it starts.
   *
   * Observed: not recorded.
   */
  receiptDelayMs?: number;

  /**
   * `thread append` waits this long before a thread's first receipt ever. An
   * append takes the value that holds when it starts.
   *
   * Observed: Delta waits for the thread's first upload.
   */
  firstReceiptDelayMs?: number;

  /**
   * `thread append` stores nothing and prints no receipt while this is set,
   * and goes on once a script without it replaces this one.
   *
   * Observed: not recorded. It lets a test choose when Delta answers.
   */
  receiptsHeld?: boolean;

  /**
   * Each `thread append` stores and answers the first n records it reads,
   * then holds the rest as `receiptsHeld` does, until a script without this
   * replaces this one. n is at least 1.
   *
   * Observed: not recorded. It lets a test choose when Delta answers, while
   * a restarted append still answers once.
   */
  receiptsHeldAfter?: number;

  /**
   * Before it stores each line, `thread append` checks whether Delta has
   * recorded an update to the tool call with this ID from its producer; if
   * so, it stores nothing more and prints no receipt, and goes on once the
   * script sets no value or an empty one for this switch, or is gone. A
   * script that sets it to another call's ID keeps a held append held. An
   * update Delta refused doesn't count. The receipt of the line that
   * recorded the call is printed as usual. The check is made by the append
   * about to store the line, before it takes the state's lock, so a line
   * can still be stored when two appends run at once for one producer, or
   * when the script is replaced between the check and the store.
   *
   * Observed: not recorded. It lets a test stop Delta between a tool call
   * and its result.
   */
  receiptsHeldAfterCall?: string;

  /**
   * `thread append` stores what it reads but prints no receipt.
   *
   * Observed: not recorded. It stands for receipts lost on the way.
   */
  silentReceipts?: boolean;

  /**
   * `thread watch` waits this long before `ready`.
   *
   * Observed: not recorded.
   */
  watchReadyDelayMs?: number;

  /**
   * `thread watch` prints `ready` and the thread's items, but not its first
   * `turn` event (whether a turn is running), while this is set; it prints
   * it, with the state the thread had when the watch started, once a script
   * without it replaces this one.
   *
   * Observed: not recorded. How long Delta takes to report the thread's
   * state hasn't been measured (`SPEC.md` section 17).
   */
  watchTurnHeld?: boolean;

  /**
   * `thread watch` exits right after `ready`.
   *
   * Observed: not recorded.
   */
  watchExitAfterReady?: boolean;

  /**
   * Each message a producer gets recorded (`user_message` or
   * `agent_message`, with the text the thread then shows) also reaches the
   * thread's watches as an `item` event, and is among the items a watch
   * started later begins with, except at a watch started with that
   * producer's `--source` and `--external-id`.
   *
   * Observed: contract 4.3, live: a watch given `--source` and
   * `--external-id` shows none of that producer's own records, its
   * `user_message`s included, while a plain watch shows all of them. Delta
   * does this always; the stand-in only with this switch, and only for
   * messages, not for tool calls.
   */
  recordsAsItems?: boolean;

  /**
   * With `recordsAsItems`, a producer's own recorded messages reach its own
   * watch too, as they reach everyone else's; nothing else about that watch
   * changes.
   *
   * Observed: not observed from Delta, which hides them (contract 4.3).
   * It exists to show what that hiding prevents.
   */
  ownRecordsShown?: boolean;

  /**
   * `thread watch` ignores SIGTERM.
   *
   * Observed: not recorded.
   */
  watchIgnoreTerm?: boolean;

  /**
   * `thread append` ignores SIGTERM.
   *
   * Observed: not recorded.
   */
  appendIgnoreTerm?: boolean;

  /**
   * `thread status` never reports a visibility, also for a thread that has a
   * link.
   *
   * Observed: not recorded.
   */
  noVisibility?: boolean;

  /**
   * A thread has no URL until this long after it was created. Until then
   * `thread status` also calls it `queued` and gives no visibility.
   *
   * Observed: a thread's link exists once the thread has uploaded, after its
   * first append. How long that takes isn't recorded.
   */
  linkDelayMs?: number;

  /**
   * A thread counts as uploaded (status `uploaded`, a URL and a visibility)
   * only this long after its first append, share or invite. Until then
   * `unshare` is refused with `not_shared`.
   *
   * Observed: Delta refuses to unshare such a thread that way. `SPEC.md`
   * section 17 lists unsharing a thread not yet uploaded as checked.
   */
  uploadDelayMs?: number;

  /**
   * Every `worktree mount` prints this error and exits 2.
   *
   * Observed: Delta binds a checkout to the first worktree mounted on it and
   * refuses to mount another there (L15.9), which is one such error. The
   * stand-in does that by itself too.
   */
  mountError?: PrintedError;

  /**
   * The next n runs of `worktree mount` print a retryable `disconnected`
   * error and exit 2.
   *
   * Observed: not recorded.
   */
  mountFailTimes?: number;

  /**
   * `worktree mount` waits this long before it binds the checkout and says it
   * is mounted.
   *
   * Observed: not recorded.
   */
  mountDelayMs?: number;

  /**
   * `worktree mount` never gets ready, and ignores SIGTERM.
   *
   * Observed: not recorded.
   */
  mountHang?: boolean;

  /**
   * `thread create --parent` prints this error and exits 1, creating nothing.
   *
   * Observed: not recorded. `SPEC.md` section 17 reports a run against Delta
   * with child threads that couldn't be created, not what Delta answered.
   */
  childCreateError?: PrintedError;

  /**
   * `worktree attach` to a child thread makes the attachment, then prints
   * this error and exits 1.
   *
   * Observed: not recorded.
   */
  childAttachError?: PrintedError;

  /**
   * How `thread capture` fails or lags. With any of these or none, each run
   * of it adds its PID to `oneshot-pids.jsonl` (except with
   * `unknownCommand`).
   *
   * Observed: the command itself follows the contract reference (see the top
   * of `fake-delta.mjs`). Each switch says what it stands for.
   */
  capture?: CaptureSwitches;
}

export interface CaptureSwitches {
  /**
   * `capture start` waits this long before doing anything.
   *
   * Observed: not recorded.
   */
  startDelayMs?: number;

  /**
   * `capture stop` waits this long before doing anything.
   *
   * Observed: not recorded.
   */
  stopDelayMs?: number;

  /**
   * `capture start` records the capture, then waits this long before it
   * answers and exits.
   *
   * Observed: not recorded.
   */
  startReplyDelayMs?: number;

  /**
   * `capture start` prints this error and exits 1, capturing nothing.
   *
   * Observed: not recorded.
   */
  startError?: PrintedError;

  /**
   * `capture stop` prints this error and exits 1, and the capture stays open.
   *
   * Observed: not recorded. `SPEC.md` section 17 lists telling Delta again
   * that a tool call ended (S10.6) as checked.
   */
  stopError?: PrintedError;

  /**
   * `stopError` holds for the next n stops only, instead of for every stop.
   *
   * Observed: not recorded.
   */
  stopErrorTimes?: number;

  /**
   * `thread capture` prints a usage error to stderr and exits 2.
   *
   * Observed: not recorded. It stands for a `delta` that doesn't have the
   * command.
   */
  unknownCommand?: boolean;

  /**
   * `thread capture` ignores SIGTERM.
   *
   * Observed: not recorded.
   */
  ignoreTerm?: boolean;
}

/** One record for `thread append` to refuse. */
export interface Rejection {
  /** The record's sequence number, in any thread. */
  sequence: number;
  /** What `thread append` answers. */
  error: PrintedError;
  /** How many times to refuse it before taking it; once when not given. */
  times?: number;
}

/**
 * An error as `delta` prints it, `{"error": …}`. The stand-in prints it as
 * given, and its `message` to stderr too.
 */
export interface PrintedError {
  code: string;
  reason?: string;
  message: string;
  retryable: boolean;
}

/** The commands the stand-in has, as `delays` names them. */
export type Command =
  | 'auth status'
  | 'org current'
  | 'thread append'
  | 'thread capture'
  | 'thread contract'
  | 'thread create'
  | 'thread invite'
  | 'thread share'
  | 'thread status'
  | 'thread unshare'
  | 'thread watch'
  | 'worktree attach'
  | 'worktree create'
  | 'worktree detach'
  | 'worktree list'
  | 'worktree mount';

/**
 * The names a `T` can have, and those of what is under each. `true` for a
 * value with none, and a list of one for a list.
 */
type Names<T> = T extends (infer Item)[]
  ? [Names<Item>]
  : T extends object
    ? {[K in keyof T]-?: Names<NonNullable<T[K]>>}
    : true;

const ERROR: Names<PrintedError> = {
  code: true,
  reason: true,
  message: true,
  retryable: true,
};

/** Every command, for the switches named by command. */
const COMMANDS: {[K in Command]: true} = {
  'auth status': true,
  'org current': true,
  'thread append': true,
  'thread capture': true,
  'thread contract': true,
  'thread create': true,
  'thread invite': true,
  'thread share': true,
  'thread status': true,
  'thread unshare': true,
  'thread watch': true,
  'worktree attach': true,
  'worktree create': true,
  'worktree detach': true,
  'worktree list': true,
  'worktree mount': true,
};

/** Every switch by name. The type check refuses a missing or an extra one. */
const NAMES: Names<Switches> = {
  contract: {min: true, max: true},
  signedOut: true,
  offline: true,
  failFirst: {
    watch: true,
    append: true,
    status: true,
    create: true,
    auth: true,
  },
  delays: COMMANDS,
  held: COMMANDS,
  heldIgnoreTerm: true,
  appendFailLines: true,
  reject: [{sequence: true, error: ERROR, times: true}],
  gapAt: true,
  receiptDelayMs: true,
  firstReceiptDelayMs: true,
  receiptsHeld: true,
  receiptsHeldAfter: true,
  receiptsHeldAfterCall: true,
  silentReceipts: true,
  watchReadyDelayMs: true,
  watchTurnHeld: true,
  watchExitAfterReady: true,
  recordsAsItems: true,
  ownRecordsShown: true,
  watchIgnoreTerm: true,
  appendIgnoreTerm: true,
  noVisibility: true,
  linkDelayMs: true,
  uploadDelayMs: true,
  mountError: ERROR,
  mountFailTimes: true,
  mountDelayMs: true,
  mountHang: true,
  childCreateError: ERROR,
  childAttachError: ERROR,
  capture: {
    startDelayMs: true,
    stopDelayMs: true,
    startReplyDelayMs: true,
    startError: ERROR,
    stopError: ERROR,
    stopErrorTimes: true,
    unknownCommand: true,
    ignoreTerm: true,
  },
};

/** The paths in `value` that `names` doesn't have, such as `reject[0].tims`. */
function unknownPaths(value: unknown, names: unknown, at: string): string[] {
  if (names === true || typeof value !== 'object' || value === null) return [];
  if (Array.isArray(names)) {
    if (!Array.isArray(value)) return [];
    return value.flatMap((item, i) =>
      unknownPaths(item, names[0], `${at}[${i}]`),
    );
  }
  const known = names as Record<string, unknown>;
  return Object.entries(value).flatMap(([name, inner]) => {
    const here = at ? `${at}.${name}` : name;
    return Object.hasOwn(known, name)
      ? unknownPaths(inner, known[name], here)
      : [here];
  });
}

/**
 * Throws, naming them, when `script` has anything that isn't a switch, and
 * when `receiptsHeldAfter` is below 1, which would hold nothing.
 */
export function checkSwitches(script: unknown): void {
  const unknown = unknownPaths(script, NAMES, '');
  if (unknown.length > 0) {
    throw new Error(
      `fake delta: unknown switch ${unknown.map((u) => `\`${u}\``).join(', ')} (test/switches.ts defines the switches)`,
    );
  }
  const after = (script as Switches | null)?.receiptsHeldAfter;
  if (after !== undefined && !(after >= 1)) {
    throw new Error('fake delta: `receiptsHeldAfter` is at least 1');
  }
}
```
