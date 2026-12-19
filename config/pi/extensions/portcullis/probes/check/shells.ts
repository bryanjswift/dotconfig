// Finds the two shells the check against bash runs probes with. pi runs
// commands with macOS's /bin/bash 3.2; parsers follow bash 5.

import {spawnSync} from 'node:child_process';
import {existsSync, realpathSync} from 'node:fs';
import type {Shell} from './observe.ts';

/** The bash pi runs commands with on macOS. Never replaced by another. */
export const BASH_32 = '/bin/bash';
/** Where Homebrew installs bash 5, on Apple silicon and then on Intel. */
export const BASH_5_CANDIDATES = [
  '/opt/homebrew/bin/bash',
  '/usr/local/bin/bash',
];

/** A shell installed on this machine. */
export type FoundShell = {
  /** Which of the two shells this is. */
  shell: Shell;
  /** The resolved path of the shell's binary. */
  path: string;
  /** The shell's `$BASH_VERSION`. */
  version: string;
};

/** /bin/bash when it's bash 3.2. */
export function findBash32(): FoundShell | undefined {
  return findShell('bash 3.2', BASH_32, '3.2.');
}

/** The first bash 5 Homebrew installed. */
export function findBash5(): FoundShell | undefined {
  return BASH_5_CANDIDATES.map((path) => findShell('bash 5', path, '5.')).find(
    (shell) => shell !== undefined,
  );
}

/** A shell at `path` whose version starts with `prefix`. */
function findShell(
  shell: Shell,
  path: string,
  prefix: string,
): FoundShell | undefined {
  if (!existsSync(path)) {
    return undefined;
  }
  const version = shellOutput(path, 'printf %s "$BASH_VERSION"');
  if (version === undefined || !version.startsWith(prefix)) {
    return undefined;
  }
  return {shell, path: realpathSync(path), version};
}

/**
 * The names of a shell's builtins, from `compgen -b`, or nothing when the
 * shell can't list them.
 */
export function listBuiltins(found: FoundShell): string[] | undefined {
  return shellOutput(found.path, 'compgen -b')?.split('\n').filter(Boolean);
}

/** What a script prints under the shell, or nothing when it fails. */
function shellOutput(path: string, script: string): string | undefined {
  const result = spawnSync(path, ['-c', script], {encoding: 'utf8', env: {}});
  return result.status === 0 ? result.stdout.trim() : undefined;
}
