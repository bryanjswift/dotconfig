// agento11y-pi's tags, as agento11y.tag.* attributes (resolveTags).
//
// These rules are copied from agento11y-pi 0.28.0 (and its SDK). An update
// can change them without breaking anything here; the pi-subagent-telemetry
// skill (.agents/skills/pi-subagent-telemetry) says how to match them again.

import {execFileSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import type {Attributes} from '@opentelemetry/api';
import {isTrue, type Settings} from './agento11y-settings.ts';

const AUTO_TAGS = {user: 'user', repo: 'repo', branch: 'git.branch'} as const;
type AutoTag = keyof typeof AUTO_TAGS;
const isAutoTag = (name: string): name is AutoTag =>
  Object.hasOwn(AUTO_TAGS, name);
const MAX_AUTO_TAG_LENGTH = 128;

function runGit(args: string[], cwd: string): string | undefined {
  try {
    const out = execFileSync('git', args, {
      cwd,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
      timeout: 1_000,
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

function gitBranch(cwd: string): string | undefined {
  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
  if (branch !== 'HEAD') return branch;
  return runGit(['rev-parse', '--short=12', 'HEAD'], cwd);
}

const trimRepoName = (name: string) => name.replace(/\.git$/, '');
const stripTrailingSlashes = (s: string) => s.replace(/\/+$/, '');

function repoFromRemoteUrl(raw: string | undefined): string | undefined {
  const url = (raw ?? '').trim();
  if (!url) return undefined;
  if (url.startsWith('file://')) {
    return trimRepoName(
      path.basename(stripTrailingSlashes(url.slice('file://'.length))),
    );
  }
  let repoPath: string;
  const scheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.exec(url);
  const colon = url.indexOf(':');
  const slash = url.indexOf('/');
  if (scheme) {
    const rest = url.slice(scheme[0].length);
    const pathStart = rest.indexOf('/');
    if (pathStart === -1) return undefined;
    repoPath = rest.slice(pathStart + 1);
  } else if (colon > 0 && (slash === -1 || colon < slash)) {
    // scp-like: git@host:owner/repo.git
    repoPath = url.slice(colon + 1);
  } else {
    return trimRepoName(path.basename(stripTrailingSlashes(url)));
  }
  repoPath = stripTrailingSlashes(repoPath).replace(/^\/+/, '');
  return repoPath ? trimRepoName(repoPath) : undefined;
}

function repoFromGitDir(cwd: string): string | undefined {
  const raw = runGit(['rev-parse', '--git-common-dir'], cwd);
  if (!raw) return undefined;
  const gitDir = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
  let base = path.basename(gitDir);
  if (base === '.git') base = path.basename(path.dirname(gitDir));
  base = trimRepoName(base);
  return base && base !== '.' && base !== '/' ? base : undefined;
}

function gitRepo(cwd: string): string | undefined {
  return (
    repoFromRemoteUrl(runGit(['config', '--get', 'remote.origin.url'], cwd)) ??
    repoFromGitDir(cwd)
  );
}

function autoTagValue(
  tag: AutoTag,
  settings: Settings,
  cwd: string,
): string | undefined {
  switch (tag) {
    case 'user':
      if (settings.get('USER_ID')) return settings.get('USER_ID');
      try {
        return os.userInfo().username;
      } catch {
        return undefined;
      }
    case 'repo':
      return gitRepo(cwd);
    case 'branch':
      return gitBranch(cwd);
  }
}

/** The automatic tags AGENTO11Y_AUTO_CODING_AGENT_TAGS and its _NAMES turn on. */
function enabledAutoTags(settings: Settings): AutoTag[] {
  if (!isTrue(settings.get('AUTO_CODING_AGENT_TAGS'))) return [];
  const all = Object.keys(AUTO_TAGS).filter(isAutoTag);
  const names = settings.get('AUTO_CODING_AGENT_TAGS_NAMES');
  if (names === undefined) return all;
  const chosen = new Set(
    names.split(',').map((name) => name.trim().toLowerCase()),
  );
  return chosen.has('all') ? all : all.filter((tag) => chosen.has(tag));
}

/**
 * AGENTO11Y_TAGS plus the automatic tags, as `agento11y.tag.*` attributes.
 * Like agento11y-pi, call it once, at `session_start`, with the process's
 * working directory. Settings are named here by their `AGENTO11Y_*` names;
 * the `SIGIL_*` ones also work (see Settings.get).
 *
 * AGENTO11Y_TAGS is a comma-separated list of `key=value` pairs, and a pair
 * with an empty value is kept. AGENTO11Y_AUTO_CODING_AGENT_TAGS adds these
 * automatic tags, or only those AGENTO11Y_AUTO_CODING_AGENT_TAGS_NAMES lists
 * (`user`, `repo`, `branch` or `all`):
 *
 * - `user`: AGENTO11Y_USER_ID, or else the operating system's user name.
 * - `repo`: the repository path in `remote.origin.url` without `.git`, such
 *   as `owner/repo`, or else the name of the repository's folder.
 * - `git.branch`: the current branch, or the 12-character commit when HEAD
 *   is detached.
 *
 * An automatic tag fills any key AGENTO11Y_TAGS doesn't set to a value: a
 * key set to an empty value there is replaced by the automatic tag when it
 * has one, and stays empty when it doesn't. An automatic tag is cut to 128
 * characters, and one without a value is left out.
 *
 * The `repo` and `git.branch` tags run `git` up to four times between them,
 * synchronously, each with a 1 s timeout, so this can hold up the caller for
 * that long.
 */
export function resolveTags(settings: Settings, cwd: string): Attributes {
  const tags: Record<string, string> = {};
  // Explicit tags: the SDK keeps a pair with an empty value; the automatic
  // tags skip only keys with a value.
  const explicitKeys = new Set<string>();
  for (const part of (settings.get('TAGS') ?? '').split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!key) continue;
    tags[key] = value;
    if (value) explicitKeys.add(key);
  }
  for (const tag of enabledAutoTags(settings)) {
    const key = AUTO_TAGS[tag];
    if (explicitKeys.has(key)) continue;
    const value = Array.from((autoTagValue(tag, settings, cwd) ?? '').trim())
      .slice(0, MAX_AUTO_TAG_LENGTH)
      .join('');
    if (value) tags[key] = value;
  }
  return Object.fromEntries(
    Object.entries(tags)
      .map(([key, value]) => [key.trim(), value.trim()] as const)
      .filter(([key]) => key)
      .map(([key, value]) => [`agento11y.tag.${key}`, value]),
  );
}
