import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {afterEach, beforeEach, describe, test} from 'node:test';
import {
  describeShellProblem,
  findConfiguredShell,
  isFollowedVersion,
  type SettingsPlace,
  type ShellProblem,
  settingsFiles,
  shellSetting,
  thisCheckout,
} from '../../../probes/check/configured-shell.ts';

const PLACE: SettingsPlace = {root: '/checkout', env: {}, home: '/home/sam'};

/** The shell setting from the two files' texts, at made-up paths. */
function settingFrom(project: string | undefined, user: string | undefined) {
  return shellSetting(
    {file: '/checkout/.pi/settings.json', text: project},
    {file: '/home/sam/.pi/agent/settings.json', text: user},
    PLACE,
  );
}

describe('settingsFiles', () => {
  test("reads the user's settings from the home folder by default", () => {
    assert.deepEqual(settingsFiles(PLACE), {
      project: '/checkout/.pi/settings.json',
      user: '/home/sam/.pi/agent/settings.json',
    });
  });

  test("reads the user's settings from PI_CODING_AGENT_DIR when it's set", () => {
    const env = {PI_CODING_AGENT_DIR: '/agents/pi'};

    assert.equal(
      settingsFiles({...PLACE, env}).user,
      '/agents/pi/settings.json',
    );
  });

  test('expands a leading ~ in PI_CODING_AGENT_DIR', () => {
    const env = {PI_CODING_AGENT_DIR: '~/pi'};

    assert.equal(
      settingsFiles({...PLACE, env}).user,
      '/home/sam/pi/settings.json',
    );
  });
});

describe('shellSetting', () => {
  const USER = '{"shellPath": "/user/bash"}';

  test("takes the user's shell when the project sets none", () => {
    assert.deepEqual(settingFrom('{}', USER), {
      type: 'path',
      path: '/user/bash',
    });
  });

  test("prefers the project's shell to the user's", () => {
    assert.deepEqual(settingFrom('{"shellPath": "/project/bash"}', USER), {
      type: 'path',
      path: '/project/bash',
    });
  });

  test("leaves no shell set when the project's is null", () => {
    assert.deepEqual(settingFrom('{"shellPath": null}', USER), {
      type: 'unset',
    });
  });

  test('expands a leading ~ to the home folder', () => {
    assert.deepEqual(settingFrom(undefined, '{"shellPath": "~/bin/bash"}'), {
      type: 'path',
      path: '/home/sam/bin/bash',
    });
  });

  test('ignores a settings file that is not JSON, as pi does', () => {
    assert.deepEqual(settingFrom('{', USER), {
      type: 'path',
      path: '/user/bash',
    });
  });

  test('names the file whose shell is not a string', () => {
    assert.deepEqual(settingFrom('{"shellPath": 5}', USER), {
      type: 'invalid',
      file: '/checkout/.pi/settings.json',
    });
  });
});

describe('isFollowedVersion', () => {
  const versions: [string, boolean][] = [
    ['5.3.20(1)-release', true],
    ['5.2.37(1)-release', false],
    ['5.30.1(1)-release', false],
    ['3.2.57(1)-release', false],
  ];
  for (const [version, followed] of versions) {
    test(`${followed ? 'accepts' : 'refuses'} ${version}`, () => {
      assert.equal(isFollowedVersion(version), followed);
    });
  }
});

describe('thisCheckout', () => {
  test('finds the root folder whatever the working directory', () => {
    const before = process.cwd();
    try {
      process.chdir(tmpdir());

      assert.equal(
        thisCheckout().root,
        resolve(import.meta.dirname, '../../../../..'),
      );
    } finally {
      process.chdir(before);
    }
  });
});

describe('findConfiguredShell', () => {
  let dir: string;
  let place: SettingsPlace;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'configured-shell-')));
    place = {
      root: join(dir, 'checkout'),
      env: {PI_CODING_AGENT_DIR: join(dir, 'agent')},
      home: join(dir, 'home'),
    };
  });
  afterEach(() => {
    rmSync(dir, {recursive: true, force: true});
  });

  /** Writes a made-up settings file that names a shell. */
  function configure(file: string, shellPath: string): void {
    mkdirSync(dirname(file), {recursive: true});
    writeFileSync(file, JSON.stringify({shellPath}));
  }

  /** Writes a program that prints a version, as bash does when asked. */
  function fakeShell(name: string, version: string): string {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\nprintf %s '${version}'\n`);
    chmodSync(path, 0o755);
    return path;
  }

  test("finds the shell the project's settings name over the user's", () => {
    const project = fakeShell('project-bash', '5.3.1(1)-release');
    const user = fakeShell('user-bash', '5.3.2(1)-release');
    configure(settingsFiles(place).project, project);
    configure(settingsFiles(place).user, user);

    assert.deepEqual(findConfiguredShell(place), {
      type: 'found',
      shell: {path: project, version: '5.3.1(1)-release'},
    });
  });

  test('reports that no shell is configured', () => {
    assert.deepEqual(findConfiguredShell(place), {
      type: 'problem',
      problem: {type: 'not-configured', files: settingsFiles(place)},
    });
  });

  test('reports a bash of another version', () => {
    const path = fakeShell('old-bash', '5.2.37(1)-release');
    configure(settingsFiles(place).user, path);

    assert.deepEqual(findConfiguredShell(place), {
      type: 'problem',
      problem: {type: 'wrong-version', path, version: '5.2.37(1)-release'},
    });
  });

  test('reports a program that gives no bash version', () => {
    const path = fakeShell('zsh', '');
    configure(settingsFiles(place).user, path);

    assert.deepEqual(findConfiguredShell(place), {
      type: 'problem',
      problem: {type: 'not-bash', path},
    });
  });

  test("reports a shell that isn't executable", () => {
    const path = fakeShell('locked-bash', '5.3.1(1)-release');
    chmodSync(path, 0o644);
    configure(settingsFiles(place).user, path);

    assert.deepEqual(findConfiguredShell(place), {
      type: 'problem',
      problem: {type: 'cannot-run', path, cause: 'EACCES'},
    });
  });

  test('reports a shell the system kills', () => {
    const path = join(dir, 'killed-bash');
    writeFileSync(path, '#!/bin/sh\nkill -KILL $$\n');
    chmodSync(path, 0o755);
    configure(settingsFiles(place).user, path);

    assert.deepEqual(findConfiguredShell(place), {
      type: 'problem',
      problem: {type: 'cannot-run', path, cause: 'SIGKILL'},
    });
  });

  test("reports a shell that doesn't exist", () => {
    const path = join(dir, 'nowhere');
    configure(settingsFiles(place).user, path);

    assert.deepEqual(findConfiguredShell(place), {
      type: 'problem',
      problem: {type: 'missing', path},
    });
  });
});

describe('describeShellProblem', () => {
  const problems: [ShellProblem, RegExp][] = [
    [
      {
        type: 'not-configured',
        files: {project: '/checkout/p.json', user: '/home/sam/u.json'},
      },
      /no shell configured.*\/checkout\/p\.json.*\/home\/sam\/u\.json/,
    ],
    [{type: 'invalid-setting', file: '/home/sam/u.json'}, /u\.json/],
    [{type: 'missing', path: '/opt/bash'}, /\/opt\/bash.*doesn't exist/],
    [
      {type: 'cannot-run', path: '/opt/bash', cause: 'EACCES'},
      /\/opt\/bash.*can't run.*EACCES/,
    ],
    [{type: 'not-bash', path: '/bin/zsh'}, /\/bin\/zsh.*isn't bash/],
    [
      {type: 'wrong-version', path: '/opt/bash', version: '5.2.37(1)-release'},
      /\/opt\/bash.*5\.2\.37\(1\)-release.*not bash 5\.3/,
    ],
  ];
  for (const [problem, found] of problems) {
    test(`says what it found and how to fix it: ${problem.type}`, () => {
      const message = describeShellProblem(problem);

      assert.match(message, found);
      assert.match(message, /Set `shellPath` .* bash 5\.3\.$/);
    });
  }
});
