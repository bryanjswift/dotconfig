import {basename} from 'node:path/posix';
import {combine, type Evaluation, type Judgment} from './judgment.ts';
import type {RecordedCall} from './read-recorded-calls.ts';
import {splitBash} from './split-bash.ts';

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
      reason: 'permission-denied' | 'symlink-loop' | 'resolution-failed';
    };

/** Replay's path facts, not the evaluator process's environment. */
export type PathContext = {
  /** Absolute home directory for Appendix C. */
  home: string;
  /** Look up an absolute name, preserving symlink-sensitive Bash `..` steps. */
  resolve: (path: string) => PathResolution;
};

/** Judge one recorded request without running it. */
export function evaluateCall(
  {name, input, cwd}: RecordedCall['evaluation'],
  paths: PathContext,
): Evaluation {
  if (name !== 'bash')
    return combine([
      {outcome: 'prompt', gap: {type: 'coverage', reason: 'tool'}},
    ]);
  if (typeof input?.command !== 'string')
    return combine([
      {outcome: 'prompt', gap: {type: 'context', reason: 'missing-input'}},
    ]);
  const split = splitBash(input.command);
  if (split.type === 'error')
    return combine([
      {outcome: 'prompt', rule: 'S6.2', concern: 'unanalyzable'},
    ]);
  const judgments: Judgment[] = [];
  for (const construct of split.constructs) {
    if (construct !== '|')
      judgments.push({
        outcome: 'prompt',
        gap: {type: 'coverage', reason: 'syntax'},
      });
  }
  for (const part of split.parts) {
    if (part.type === 'construct') continue;
    if (part.assignments.length || part.redirections.length) {
      judgments.push({
        outcome: 'prompt',
        gap: {type: 'coverage', reason: 'syntax'},
      });
    }
    const [command, ...args] = part.words;
    const program = command?.type === 'literal' ? command.value : undefined;
    if (program !== 'cat') {
      judgments.push({
        outcome: 'prompt',
        gap: {type: 'coverage', reason: program === 'git' ? 'git' : 'command'},
      });
      continue;
    }
    judgments.push({outcome: 'allow', rule: 'S7.1'});
    for (const arg of args) {
      if (arg.type === 'literal')
        judgments.push(...readPath(arg.value, cwd, paths));
      else
        judgments.push({
          outcome: 'prompt',
          gap: {type: 'coverage', reason: 'syntax'},
        });
    }
  }
  return combine(judgments);
}

/** Check both the name and its destination even when one already prompts. */
function readPath(
  path: string,
  cwd: string | undefined,
  paths: PathContext,
): Judgment[] {
  const judgments: Judgment[] = [];
  const absolute = path.startsWith('/') ? path : cwd && `${cwd}/${path}`;
  const result = absolute ? paths.resolve(absolute) : undefined;
  if (!result || result.type === 'unavailable') {
    judgments.push({
      outcome: 'prompt',
      gap: {type: 'context', reason: result?.reason ?? 'missing-cwd'},
    });
  }
  if (
    basename(path).startsWith('.env') ||
    (result?.type === 'resolved' && basename(result.path).startsWith('.env'))
  ) {
    judgments.push({
      outcome: 'prompt',
      rule: 'S7.7',
      concern: 'sensitive_data',
    });
  } else if (result?.type === 'resolved') {
    judgments.push({outcome: 'allow', rule: 'S7.7'});
  }
  return judgments;
}
