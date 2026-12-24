import assert from 'node:assert/strict';
import {test} from 'node:test';
import {hideFork, withoutFork} from '../src/clean-context.ts';

test('hideFork removes only the fork option from the task schema', () => {
  const parameters = {
    type: 'object',
    properties: {
      tasks: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            task: {type: 'string'},
            worktree: {type: 'boolean'},
            fork: {type: 'boolean'},
          },
        },
      },
    },
  };

  hideFork(parameters);

  assert.deepEqual(parameters.properties.tasks.items.properties, {
    task: {type: 'string'},
    worktree: {type: 'boolean'},
  });
});

test('withoutFork drops fork from every task and keeps the other options', () => {
  const params = {
    tasks: [
      {task: 'review the parser', fork: true, worktree: true},
      {task: 'review the printer'},
      {task: 'review the lexer', fork: false},
    ],
  };

  assert.deepEqual(withoutFork(params), {
    tasks: [
      {task: 'review the parser', worktree: true},
      {task: 'review the printer'},
      {task: 'review the lexer'},
    ],
  });
});

test('withoutFork leaves the parameters it was given unchanged', () => {
  const params = {tasks: [{task: 'review the parser', fork: true}]};

  withoutFork(params);

  assert.deepEqual(params, {tasks: [{task: 'review the parser', fork: true}]});
});
