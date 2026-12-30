import {basename, join, normalize} from 'node:path/posix';
import {fileURLToPath} from 'node:url';
import type {Judgment, ResolutionFailure} from './judgment.ts';
import type {Word} from './split-call.ts';

/** A destination after following all links, or why replay couldn't supply it. */
export type PathResolution =
  | {
      type: 'resolved';
      /** Absolute destination, including any missing suffix (#127). */
      path: string;
    }
  | {
      type: 'unavailable';
      /** Report-safe category, never the error text or the path. */
      reason: ResolutionFailure;
    };

/** Replay's path facts, not the evaluator process's environment. */
export type PathContext = {
  /** Absolute home directory for Appendix C. */
  home: string;
  /** Look up an absolute name, preserving symlink-sensitive Bash `..` steps. */
  resolve: (path: string) => PathResolution;
};

const SENSITIVE_DIRECTORIES = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.config/gh',
  'Library/Keychains',
];
const SENSITIVE_FILES = new Set([
  '.netrc',
  '.npmrc',
  '.pi/agent/auth.json',
  '.pi/agent/models-store.json',
]);

/**
 * Match .env* anywhere and the other Appendix C names relative to home.
 * Without a home, report possible matches that still require its resolution.
 */
function sensitive(path: string, home: string | undefined): boolean {
  const name = normalize(path);
  if (basename(name).startsWith('.env')) return true;
  if (home === undefined) {
    for (const file of SENSITIVE_FILES) {
      if (name.endsWith(`/${file}`)) return true;
    }
    return SENSITIVE_DIRECTORIES.some((dir) => `${name}/`.includes(`/${dir}/`));
  }
  const prefix = join(home, '/');
  if (!name.startsWith(prefix)) return false;
  const local = name.slice(prefix.length);
  return (
    SENSITIVE_FILES.has(local) ||
    SENSITIVE_DIRECTORIES.some(
      (dir) => local === dir || local.startsWith(`${dir}/`),
    )
  );
}

/** Expand a tool path as pi does before lookup, not as Bash source. */
function toolPath(path: string, home: string): string | undefined {
  if (path === '~' || path.startsWith('~/')) {
    return join(home, path.slice(1));
  } else if (path.startsWith('file://')) {
    try {
      return fileURLToPath(path);
    } catch (reason) {
      if (reason instanceof TypeError || reason instanceof URIError)
        return undefined;
      throw reason;
    }
  } else {
    return path;
  }
}

/** Keep relative names checkable even without a base for lookup. */
function fromCwd(path: string, cwd: string | undefined): string {
  return cwd && !path.startsWith('/') ? `${cwd}/${path}` : path;
}

/** Pi normalizes before lookup. Only grep selects files to read by glob. */
export function judgeToolPath(
  name: 'read' | 'grep' | 'find' | 'ls',
  input: Record<string, unknown>,
  cwd: string | undefined,
  paths: PathContext,
): Judgment[] {
  const path =
    name !== 'read' && (input.path === undefined || input.path === '')
      ? '.'
      : input.path;
  const expanded =
    typeof path === 'string' ? toolPath(path, paths.home) : undefined;
  const glob = name === 'grep' ? input.glob : undefined;
  const judgments = judgePath(
    expanded ? normalize(fromCwd(expanded, cwd)) : undefined,
    paths,
    typeof glob === 'string' ? glob : undefined,
  );
  if (glob !== undefined && typeof glob !== 'string') {
    judgments.push({
      outcome: 'prompt',
      gap: {type: 'context', reason: 'missing-input'},
    });
  }
  return judgments;
}

/** Preserve Bash `..` steps: a preceding link can change their destination. */
export function judgeBashPath(
  word: Word,
  cwd: string | undefined,
  paths: PathContext,
): Judgment[] {
  if (word.type === 'literal') {
    return judgePath(fromCwd(word.value, cwd), paths);
  } else if (word.homeSuffix !== undefined) {
    return judgePath(paths.home + word.homeSuffix, paths);
  } else {
    return [{outcome: 'prompt', gap: {type: 'coverage', reason: 'syntax'}}];
  }
}

/** Check what an inclusive grep selector explicitly names, not what a
 * recursive search might discover (L18.16). Never resolve a glob as a file.
 */
function sensitiveRead(
  path: string | undefined,
  home: string | undefined,
  glob?: string,
): boolean {
  if (path !== undefined && sensitive(path, home)) return true;
  if (!glob || glob.startsWith('!')) return false;
  // A file selector can name .env files even without a usable search root.
  const selected = path === undefined ? glob : join(path, glob);
  return sensitive(selected, home) || /[,{]\.env/.test(basename(glob));
}

/** Check both the name and its destination even when one already prompts. */
function judgePath(
  path: string | undefined,
  paths: PathContext,
  glob?: string,
): Judgment[] {
  const judgments: Judgment[] = [];
  const result = path?.startsWith('/') ? paths.resolve(path) : undefined;
  if (!result || result.type === 'unavailable') {
    const missing = path === undefined ? 'missing-input' : 'missing-cwd';
    judgments.push({
      outcome: 'prompt',
      gap: {type: 'context', reason: result?.reason ?? missing},
    });
  }
  if (
    sensitiveRead(path, paths.home, glob) ||
    (result?.type === 'resolved' &&
      sensitiveRead(result.path, paths.home, glob))
  ) {
    judgments.push({
      outcome: 'prompt',
      rule: 'S7.7',
      concern: 'sensitive_data',
    });
  } else if (result?.type === 'resolved') {
    // A link in the home directory itself can change its absolute spelling.
    if (sensitiveRead(result.path, undefined, glob)) {
      const home = paths.resolve(paths.home);
      if (home.type === 'unavailable') {
        return [
          {outcome: 'prompt', gap: {type: 'context', reason: home.reason}},
        ];
      } else if (sensitiveRead(result.path, home.path, glob)) {
        return [{outcome: 'prompt', rule: 'S7.7', concern: 'sensitive_data'}];
      }
    }
    judgments.push({outcome: 'allow', rule: 'S7.7'});
  }
  return judgments;
}
