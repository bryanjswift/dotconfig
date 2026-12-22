// Finds the shell pi would run `bash` calls with when it's started at this
// checkout's root folder, from the `shellPath` setting pi reads, and checks
// that it's the bash the corpus describes. Nothing here falls back to another
// shell: the corpus describes the configured one.

import {type SpawnSyncReturns, spawnSync} from 'node:child_process';
import {existsSync, readFileSync, realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {assertNever} from '@dotconfig/shared/assert-never';
import {isRecord} from '@dotconfig/shared/is-record';
import {FOLLOWED_BASH} from '../../src/bash-version.ts';

/** Where to look for pi's settings. */
export type SettingsPlace = {
  /** The checkout's root folder, whose settings override the user's. */
  root: string;
  /** The environment, which may name pi's agent folder. */
  env: Readonly<Record<string, string | undefined>>;
  /** The user's home folder. */
  home: string;
};

/** The files pi reads its settings from. */
export type SettingsFiles = {
  /** The project's settings. */
  project: string;
  /** The user's settings. */
  user: string;
};

/** A settings file and its text. */
export type SettingsText = {
  /** The file's path. */
  file: string;
  /** Its content, or nothing when the file doesn't exist. */
  text: string | undefined;
};

/** What pi's settings say about the shell. */
export type ShellSetting =
  | {
      type: 'path';
      /** The shell's absolute path. */
      path: string;
    }
  | {type: 'unset'}
  | {
      /** `shellPath` is neither a string nor `null`. */
      type: 'invalid';
      /** The settings file that sets it. */
      file: string;
    };

/** A shell the probe check can run probes with. */
export type ConfiguredShell = {
  /** The resolved path of the shell's binary. */
  path: string;
  /** The shell's `$BASH_VERSION`. */
  version: string;
};

/** Why the probe check can't use the shell pi is configured with. */
export type ShellProblem =
  | {
      type: 'not-configured';
      /** The settings files, neither of which leaves a shell set. */
      files: SettingsFiles;
    }
  | {
      type: 'invalid-setting';
      /** The settings file whose `shellPath` isn't a string or `null`. */
      file: string;
    }
  | {
      type: 'missing';
      /** The configured path, where there's no file. */
      path: string;
    }
  | {
      /** The configured program didn't start, or a signal ended it. */
      type: 'cannot-run';
      /** The configured path. */
      path: string;
      /** The system's error code or the signal, such as `EACCES`. */
      cause: string;
    }
  | {
      /** The configured program doesn't report a `$BASH_VERSION`. */
      type: 'not-bash';
      /** The configured path. */
      path: string;
    }
  | {
      type: 'wrong-version';
      /** The configured path. */
      path: string;
      /** The `$BASH_VERSION` it reports. */
      version: string;
    };

/** The shell pi is configured with, or why the check can't use it. */
export type ShellLookup =
  | {
      type: 'found';
      /** The shell, which is a bash of the version the corpus describes. */
      shell: ConfiguredShell;
    }
  | {
      type: 'problem';
      /** Why no shell is configured or the check can't use it. */
      problem: ShellProblem;
    };

/**
 * Where pi's settings are for this checkout. The root folder is found from
 * this file's place in it, so a git worktree uses its own, whatever the
 * working directory or git's environment variables say.
 */
export function thisCheckout(): SettingsPlace {
  return {
    root: resolve(import.meta.dirname, '../../../..'),
    env: process.env,
    home: homedir(),
  };
}

/** The settings files pi reads when it's started at the root folder. */
export function settingsFiles({root, env, home}: SettingsPlace): SettingsFiles {
  const agentDir = env.PI_CODING_AGENT_DIR;
  return {
    project: join(root, '.pi', 'settings.json'),
    user: join(
      agentDir
        ? resolve(root, expandHome(agentDir, home))
        : defaultAgentDir(home),
      'settings.json',
    ),
  };
}

/** The agent folder pi uses when `PI_CODING_AGENT_DIR` names none. */
function defaultAgentDir(home: string): string {
  return join(home, '.pi', 'agent');
}

/** A path with a leading `~` replaced by the home folder. */
function expandHome(path: string, home: string): string {
  return path === '~' || path.startsWith('~/')
    ? join(home, path.slice(1))
    : path;
}

/**
 * The shell pi's settings name. The project's `shellPath` replaces the
 * user's, even when it's `null` or empty, which leaves no shell set. pi
 * ignores a settings file it can't parse, so this does too.
 */
export function shellSetting(
  project: SettingsText,
  user: SettingsText,
  {root, home}: SettingsPlace,
): ShellSetting {
  const own = readShellPath(project.text);
  const {value, file} =
    own === undefined
      ? {value: readShellPath(user.text), file: user.file}
      : {value: own, file: project.file};
  if (value === undefined || value === null || value === '') {
    return {type: 'unset'};
  } else if (typeof value === 'string') {
    return {type: 'path', path: resolve(root, expandHome(value, home))};
  } else {
    return {type: 'invalid', file};
  }
}

/** A settings file's `shellPath`, or nothing when it doesn't set one. */
function readShellPath(text: string | undefined): unknown {
  if (text === undefined) {
    return undefined;
  }
  try {
    const settings: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
    return isRecord(settings) ? settings.shellPath : undefined;
  } catch (reason) {
    if (reason instanceof SyntaxError) {
      return undefined;
    }
    throw reason;
  }
}

/** Whether a `$BASH_VERSION` has the version the corpus describes. */
export function isFollowedVersion(version: string): boolean {
  return version.startsWith(`${FOLLOWED_BASH.major}.${FOLLOWED_BASH.minor}.`);
}

/** Reads pi's settings and asks the shell they name for its version. */
export function findConfiguredShell(place: SettingsPlace): ShellLookup {
  const files = settingsFiles(place);
  const setting = shellSetting(
    {file: files.project, text: readIfPresent(files.project)},
    {file: files.user, text: readIfPresent(files.user)},
    place,
  );
  switch (setting.type) {
    case 'unset':
      return {type: 'problem', problem: {type: 'not-configured', files}};
    case 'invalid':
      return {
        type: 'problem',
        problem: {type: 'invalid-setting', file: setting.file},
      };
    case 'path':
      return inspectShell(setting.path);
    default:
      return assertNever(setting);
  }
}

/** The shell at a path, when it's the bash the corpus describes. */
function inspectShell(path: string): ShellLookup {
  if (!existsSync(path)) {
    return {type: 'problem', problem: {type: 'missing', path}};
  }
  const result = runScript(path, 'printf %s "$BASH_VERSION"');
  const cause = runFailure(result);
  const version = result.status === 0 ? result.stdout.trim() : '';
  if (cause !== undefined) {
    return {type: 'problem', problem: {type: 'cannot-run', path, cause}};
  } else if (version === '') {
    return {type: 'problem', problem: {type: 'not-bash', path}};
  } else if (!isFollowedVersion(version)) {
    return {type: 'problem', problem: {type: 'wrong-version', path, version}};
  } else {
    return {type: 'found', shell: {path: realpathSync(path), version}};
  }
}

/** Runs a script under the shell, with an empty environment. */
function runScript(path: string, script: string): SpawnSyncReturns<string> {
  return spawnSync(path, ['-c', script], {encoding: 'utf8', env: {}});
}

/**
 * Why a program didn't start or run to its end: the system's error code or
 * the signal that ended it. Nothing when it exited, whatever its status.
 */
function runFailure({
  error,
  signal,
}: SpawnSyncReturns<string>): string | undefined {
  if (error === undefined) {
    return signal ?? undefined;
  } else if ('code' in error && typeof error.code === 'string') {
    return error.code;
  } else {
    return error.message;
  }
}

/** What's wrong with the configured shell and how to fix it. */
export function describeShellProblem(problem: ShellProblem): string {
  const wanted = `bash ${FOLLOWED_BASH.major}.${FOLLOWED_BASH.minor}`;
  const fix = `Set \`shellPath\` in pi's settings to the path of a ${wanted}.`;
  switch (problem.type) {
    case 'not-configured':
      return (
        `pi has no shell configured: neither ${problem.files.project} nor ` +
        `${problem.files.user} leaves \`shellPath\` set. ${fix}`
      );
    case 'invalid-setting':
      return `\`shellPath\` in ${problem.file} isn't a string. ${fix}`;
    case 'missing':
      return `pi's configured shell, ${problem.path}, doesn't exist. ${fix}`;
    case 'cannot-run':
      return `pi's configured shell, ${problem.path}, can't run (${problem.cause}). ${fix}`;
    case 'not-bash':
      return `pi's configured shell, ${problem.path}, isn't bash. ${fix}`;
    case 'wrong-version':
      return (
        `pi's configured shell, ${problem.path}, is bash ${problem.version}, ` +
        `not ${wanted}. ${fix}`
      );
    default:
      return assertNever(problem);
  }
}

/** A file's text, or nothing when it doesn't exist. */
function readIfPresent(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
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

/**
 * The names of a shell's builtins, from `compgen -b`, or nothing when the
 * shell can't list them.
 */
export function listBuiltins(shell: ConfiguredShell): string[] | undefined {
  return shellOutput(shell.path, 'compgen -b')?.split('\n').filter(Boolean);
}

/** What a script prints under the shell, or nothing when it fails. */
function shellOutput(path: string, script: string): string | undefined {
  const result = runScript(path, script);
  return result.status === 0 ? result.stdout.trim() : undefined;
}
