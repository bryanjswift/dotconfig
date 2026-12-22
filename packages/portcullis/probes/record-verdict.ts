// Judges the committed confirmation record for the tests, and says how to fix
// one that doesn't hold. It's outside `check/` because it does nothing in the
// check, so changing a message here doesn't invalidate the record.

import {assertNever} from '@dotconfig/shared/assert-never';
import {
  describeShellProblem,
  findConfiguredShell,
  type SettingsPlace,
} from './check/configured-shell.ts';
import {
  type ConfirmationRecord,
  checkRecord,
  type RecordFailure,
} from './check/confirmation-record.ts';

/** How to rewrite the record, for the end of a message. */
export const RERUN = 'rerun `moon run portcullis:confirm-probes` on a Mac';

/** What the tests judge the committed record by. */
export type VerdictInputs = {
  /** The record file's text, or nothing when the file doesn't exist. */
  text: string | undefined;
  /** The hash of the check's files as they are now. */
  check: string;
  /** The platform the tests run on, as `process.platform` names it. */
  platform: NodeJS.Platform;
  /** Where to look for pi's settings. */
  place: SettingsPlace;
};

/** Whether the committed record holds. */
export type RecordVerdict =
  | {
      type: 'holds';
      /** The record, whose case hashes are still to be compared. */
      record: ConfirmationRecord;
    }
  | {
      type: 'fails';
      /** Why the record confirms no case, for the person running the tests. */
      message: string;
    };

/**
 * Whether the committed record holds for the check and, on macOS, for the
 * shell pi's settings name. The check runs only on macOS, so elsewhere this
 * looks for no shell and trusts the record's version.
 */
export function recordVerdict({
  text,
  check,
  platform,
  place,
}: VerdictInputs): RecordVerdict {
  const checked = checkRecord({
    text,
    check,
    configured: platform === 'darwin' ? findConfiguredShell(place) : undefined,
  });
  return checked.type === 'record'
    ? {type: 'holds', record: checked.record}
    : {type: 'fails', message: describeFailure(checked.failure)};
}

/** Why the record confirms no case, for the person running the tests. */
function describeFailure(failure: RecordFailure): string {
  switch (failure.type) {
    case 'missing':
      return `the record is missing; ${RERUN}`;
    case 'malformed':
      return `the record's ${failure.field} is malformed; ${RERUN}`;
    case 'check-changed':
      return `the check changed since the record was written; ${RERUN}`;
    case 'shell-unusable':
      return `${describeShellProblem(failure.problem)} Then ${RERUN}.`;
    case 'shell-changed':
      return `pi's configured bash is ${failure.configured}, not the recorded ${failure.recorded}; ${RERUN}`;
    default:
      return assertNever(failure);
  }
}
