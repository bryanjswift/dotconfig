import assert from 'node:assert/strict';
import {test} from 'node:test';
import {evaluateCall, type PathContext} from '../src/evaluate-call.ts';

const CWD = '/work/project';
const PATHS: PathContext = {
  home: '/home/reader',
  resolve: (path) => ({type: 'resolved', path}),
};

/** A made-up recorded Bash request with a known working directory. */
function bash(command: string, paths = PATHS) {
  return evaluateCall({name: 'bash', input: {command}, cwd: CWD}, paths);
}

const SENSITIVE_READ = {
  outcome: 'prompt',
  rule: 'S7.7',
  concern: 'sensitive_data',
};

test('an assignment prefix adds a coverage gap to an allowed command', () => {
  const gap = {type: 'coverage', reason: 'syntax'};
  assert.deepEqual(bash('x=1 cat'), {
    decision: {outcome: 'prompt', gap},
    gaps: [gap],
  });
});

test('a sensitive read decides the call without hiding missing Git coverage', () => {
  assert.deepEqual(bash('cat .env | git status'), {
    decision: SENSITIVE_READ,
    gaps: [{type: 'coverage', reason: 'git'}],
  });
});
