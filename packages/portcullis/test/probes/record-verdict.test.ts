import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, describe, test} from 'node:test';
import type {SettingsPlace} from '../../probes/check/configured-shell.ts';
import {
  type ConfirmationRecord,
  formatRecord,
} from '../../probes/check/confirmation-record.ts';
import {recordVerdict} from '../../probes/record-verdict.ts';

const RECORD: ConfirmationRecord = {
  bash: '5.3.1(1)-release',
  check: 'c0ffee',
  cases: {pipeline: 'a0'},
};

describe('recordVerdict', () => {
  let dir: string;
  let place: SettingsPlace;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'record-verdict-'));
    place = {root: join(dir, 'checkout'), env: {}, home: join(dir, 'home')};
  });
  afterEach(() => {
    rmSync(dir, {recursive: true, force: true});
  });

  /** Names a made-up bash of the given version in the user's settings. */
  function configure(version: string): void {
    const shellPath = join(dir, 'bash');
    writeFileSync(shellPath, `#!/bin/sh\nprintf %s '${version}'\n`);
    chmodSync(shellPath, 0o755);
    const agent = join(dir, 'home', '.pi', 'agent');
    mkdirSync(agent, {recursive: true});
    writeFileSync(join(agent, 'settings.json'), JSON.stringify({shellPath}));
  }

  /** The verdict on the record on a platform, with the settings in `dir`. */
  function verdictOn(platform: NodeJS.Platform) {
    return recordVerdict({
      text: formatRecord(RECORD),
      check: RECORD.check,
      platform,
      place,
    });
  }

  /** The message the record fails with on macOS, or nothing when it holds. */
  function messageOnMac(): string | undefined {
    const verdict = verdictOn('darwin');
    return verdict.type === 'fails' ? verdict.message : undefined;
  }

  test('holds on macOS when the configured shell is the recorded one', () => {
    configure('5.3.1(1)-release');

    assert.deepEqual(verdictOn('darwin'), {type: 'holds', record: RECORD});
  });

  test('says to set a shell and rerun the check when none is configured', () => {
    assert.match(
      messageOnMac() ?? '',
      /no shell configured.*Set `shellPath`.*rerun `moon run portcullis:confirm-probes`/,
    );
  });

  for (const version of ['5.3.2(1)-release', '5.2.37(1)-release']) {
    test(`says to rerun the check when the shell is bash ${version}`, () => {
      configure(version);

      const message = messageOnMac() ?? '';

      assert.ok(message.includes(version), message);
      assert.match(message, /rerun `moon run portcullis:confirm-probes`/);
    });
  }

  test('trusts the recorded version off macOS, whatever shell is set', () => {
    configure('5.2.37(1)-release');

    assert.deepEqual(verdictOn('linux'), {type: 'holds', record: RECORD});
  });
});
