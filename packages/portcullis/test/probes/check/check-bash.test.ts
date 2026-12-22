import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  afterEach,
  beforeEach,
  describe,
  type TestContext,
  test,
} from 'node:test';
import {checkBash} from '../../../probes/check/check-bash.ts';
import type {SettingsPlace} from '../../../probes/check/configured-shell.ts';

describe('checkBash', () => {
  let dir: string;
  let place: SettingsPlace;
  let shell: string;
  let calls: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'check-bash-'));
    place = {
      root: join(dir, 'checkout'),
      env: {PI_CODING_AGENT_DIR: join(dir, 'agent')},
      home: join(dir, 'home'),
    };
    // A made-up bash 5.2 that logs each script it's asked to run.
    shell = join(dir, 'bash');
    calls = join(dir, 'calls');
    writeFileSync(
      shell,
      `#!/bin/sh\necho "$2" >> '${calls}'\nprintf %s '5.2.37(1)-release'\n`,
    );
    chmodSync(shell, 0o755);
    mkdirSync(join(dir, 'agent'));
  });
  afterEach(() => {
    rmSync(dir, {recursive: true, force: true});
  });

  /** Runs the check on one case and gives its status and what it wrote. */
  async function check(t: TestContext) {
    const errors = t.mock.method(console, 'error', () => {});
    const logs = t.mock.method(console, 'log', () => {});
    const status = await checkBash(['--case', 'git-status'], place);
    const written = (mock: typeof errors) =>
      mock.mock.calls.map((call) => call.arguments.join(' ')).join('\n');
    return {status, errors: written(errors), logs: written(logs)};
  }

  test('stops before any probe when no shell is configured', async (t) => {
    const {status, errors, logs} = await check(t);

    assert.equal(status, 2);
    assert.match(errors, /no shell configured[\s\S]*Set `shellPath`/);
    assert.equal(logs, '');
  });

  test('stops before any probe when the shell is another version', async (t) => {
    writeFileSync(
      join(dir, 'agent', 'settings.json'),
      JSON.stringify({shellPath: shell}),
    );

    const {status, errors, logs} = await check(t);

    assert.equal(status, 2);
    assert.ok(errors.includes(`${shell}, is bash 5.2.37(1)-release`));
    assert.match(errors, /Set `shellPath`/);
    assert.equal(logs, '');
    assert.equal(readFileSync(calls, 'utf8'), 'printf %s "$BASH_VERSION"\n');
  });
});
