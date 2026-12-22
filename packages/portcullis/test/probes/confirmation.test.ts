// Fails each case the confirmation record doesn't confirm (issue #123, "When
// the check runs"). `recordVerdict` decides whether the record holds. The
// record comes from `check/check-bash.ts`, which only runs on macOS, so
// elsewhere these tests trust the record's bash version.

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {describe, test} from 'node:test';
import {CORPUS} from '../../probes/cases/index.ts';
import {thisCheckout} from '../../probes/check/configured-shell.ts';
import {
  caseHash,
  checkHash,
  RECORD_PATH,
  readCheckFiles,
} from '../../probes/check/confirmation-record.ts';
import {RERUN, recordVerdict} from '../../probes/record-verdict.ts';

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

const verdict = recordVerdict({
  text: readRecordText(),
  check: checkHash(readCheckFiles()),
  platform: process.platform,
  place: thisCheckout(),
});
const record = verdict.type === 'holds' ? verdict.record : undefined;
const failure = verdict.type === 'fails' ? verdict.message : undefined;

test('the record confirms the check and the configured shell', () => {
  assert.equal(failure, undefined);
});

describe('the record confirms each case', () => {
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
