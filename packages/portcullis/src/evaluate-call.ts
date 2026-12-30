import {judgeBash} from './judge-bash.ts';
import {combine, type Evaluation, type Judgment} from './judgment.ts';
import {type PathContext, readPath, toolPath} from './read-path.ts';
import type {RecordedCall} from './read-recorded-calls.ts';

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
  } else if (name === 'bash') {
    if (typeof input?.command !== 'string') return combine([MISSING_INPUT]);
    return combine(judgeBash(input.command, cwd, paths));
  } else {
    missing.push({outcome: 'prompt', gap: {type: 'coverage', reason: 'tool'}});
    return combine(missing);
  }
}
