import {judgeBash} from './judge-bash.ts';
import {combine, type Evaluation, type Judgment} from './judgment.ts';
import {judgeToolPath, type PathContext} from './read-path.ts';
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
    return combine(judgeToolPath(name, input, cwd, paths));
  } else if (name === 'bash') {
    if (typeof input?.command !== 'string') return combine([MISSING_INPUT]);
    return combine(judgeBash(input.command, cwd, paths));
  } else {
    missing.push({outcome: 'prompt', gap: {type: 'coverage', reason: 'tool'}});
    return combine(missing);
  }
}
