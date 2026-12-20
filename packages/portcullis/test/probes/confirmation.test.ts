// Fails each case the confirmation record doesn't confirm under both shells
// (issue #123, "When the check runs"). `checkRecord` decides whether the
// record holds. The record comes from `check/check-bash.ts`, which only runs
// on macOS, so elsewhere these tests trust the record's bash versions.

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {describe, test} from 'node:test';
import {assertNever} from '@dotconfig/shared/assert-never';
import {CORPUS} from '../../probes/cases/index.ts';
import {
  caseHash,
  checkHash,
  checkRecord,
  RECORD_PATH,
  type RecordFailure,
  readCheckFiles,
} from '../../probes/check/confirmation-record.ts';
import {findBash5, findBash32} from '../../probes/check/shells.ts';

const RERUN = 'rerun `moon run portcullis:confirm-probes` on a Mac';

/** The committed record's text, or nothing when the file doesn't exist. */
function readRecordText(): string | undefined {
  try {
    return readFileSync(RECORD_PATH, 'utf8');
  } catch (reason) {
    if (
      reason instanceof Error &&
      'code' in reason &&
      reason.code === 'ENOENT'
    ) {
      return undefined;
    }
    throw reason;
  }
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
    case 'shells-changed': {
      const changed = failure.shells.map(
        ({shell, installed, recorded}) =>
          `${shell} is ${installed ?? 'not installed'}, not the recorded ${recorded}`,
      );
      return `${changed.join('; ')}; ${RERUN}`;
    }
    default:
      return assertNever(failure);
  }
}

const checked = checkRecord({
  text: readRecordText(),
  check: checkHash(readCheckFiles()),
  installed:
    process.platform === 'darwin'
      ? {'bash 3.2': findBash32()?.version, 'bash 5': findBash5()?.version}
      : undefined,
});
const record = checked.type === 'record' ? checked.record : undefined;
const failure =
  checked.type === 'failure' ? describeFailure(checked.failure) : undefined;

test('the record confirms the check and the installed shells', () => {
  assert.equal(failure, undefined);
});

describe('the record confirms each case under both shells', () => {
  for (const probeCase of CORPUS.cases) {
    test(probeCase.id, () => {
      assert.equal(failure, undefined);
      assert.equal(
        record?.cases[probeCase.id],
        caseHash(probeCase),
        `the case changed or isn't confirmed; ${RERUN}`,
      );
    });
  }
});
