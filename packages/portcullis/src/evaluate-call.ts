import {combine, type Evaluation, type Judgment} from './judgment.ts';
import {type PathContext, readPath, toolPath} from './read-path.ts';
import type {RecordedCall} from './read-recorded-calls.ts';
import {splitBash} from './split-bash.ts';

export type {PathContext, PathResolution} from './read-path.ts';

const MISSING_INPUT: Judgment = {
  outcome: 'prompt',
  gap: {type: 'context', reason: 'missing-input'},
};

/** Judge one recorded request without running it. */
export function evaluateCall(
  {name, input, cwd}: RecordedCall['evaluation'],
  paths: PathContext,
): Evaluation {
  const missing: Judgment[] = [];
  if (!name)
    missing.push({
      outcome: 'prompt',
      gap: {type: 'context', reason: 'missing-name'},
    });
  if (!input) missing.push(MISSING_INPUT);
  if (!name) return combine(missing);
  if (name === 'read' || name === 'grep' || name === 'find' || name === 'ls') {
    if (!input) return combine(missing);
    const path =
      name !== 'read' && (input.path === undefined || input.path === '')
        ? '.'
        : input.path;
    const expanded = typeof path === 'string' && toolPath(path, paths.home);
    if (!expanded) return combine([MISSING_INPUT]);
    const glob = name === 'grep' ? input.glob : undefined;
    const judgments = readPath(
      expanded,
      cwd,
      paths,
      'tool',
      typeof glob === 'string' ? glob : undefined,
    );
    if (glob !== undefined && typeof glob !== 'string')
      judgments.push(MISSING_INPUT);
    return combine(judgments);
  } else if (name !== 'bash') {
    missing.push({outcome: 'prompt', gap: {type: 'coverage', reason: 'tool'}});
    return combine(missing);
  }
  if (typeof input?.command !== 'string') return combine([MISSING_INPUT]);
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
        judgments.push(...readPath(arg.value, cwd, paths, 'bash'));
      else
        judgments.push({
          outcome: 'prompt',
          gap: {type: 'coverage', reason: 'syntax'},
        });
    }
  }
  return combine(judgments);
}
