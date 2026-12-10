// Finds the Git checkout around the working directory and whether Delta can
// use it: Delta needs a remote ("with several, one must be named origin") and
// refuses its own managed checkouts.

import {execFile} from 'node:child_process';
import {realpath} from 'node:fs/promises';
import path from 'node:path';

export interface CheckoutInfo {
  /** The checkout root's real path, when inside a Git checkout. */
  root?: string;
  /** Inside a Git checkout that has at least one remote. */
  hasRemote: boolean;
  /** Whether `worktree mount --existing-checkout` can be tried here. */
  mountable: boolean;
  /** Why not, when it can't. */
  reason?: string;
}

function git(args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('git', args, {timeout: 10_000}, (err, stdout) => {
      resolve(err ? undefined : String(stdout));
    });
  });
}

export async function detectCheckout(cwd: string): Promise<CheckoutInfo> {
  const top = (await git(['-C', cwd, 'rev-parse', '--show-toplevel']))?.trim();
  if (!top) {
    return {hasRemote: false, mountable: false, reason: 'not a Git checkout'};
  }
  let root = top;
  try {
    root = await realpath(top);
  } catch {
    // keep git's path
  }
  const remotes = ((await git(['-C', root, 'remote'])) ?? '')
    .split('\n')
    .map((r) => r.trim())
    .filter(Boolean);
  if (remotes.length === 0) {
    return {
      root,
      hasRemote: false,
      mountable: false,
      reason: 'the checkout has no Git remote',
    };
  }
  if (remotes.length > 1 && !remotes.includes('origin')) {
    return {
      root,
      hasRemote: true,
      mountable: false,
      reason: 'the checkout has several remotes and none is named origin',
    };
  }
  const parts = root.split(path.sep);
  const deltaAt = parts.indexOf('.delta');
  if (
    deltaAt >= 0 &&
    ['worktrees', 'clones'].includes(parts[deltaAt + 1] ?? '')
  ) {
    return {
      root,
      hasRemote: true,
      mountable: false,
      reason: 'the checkout is managed by Delta',
    };
  }
  return {root, hasRemote: true, mountable: true};
}
