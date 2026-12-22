import assert from 'node:assert/strict';
import {constants} from 'node:fs';
import {describe, test} from 'node:test';
import {
  type RunPlace,
  toCommandRecord,
} from '../../../probes/check/command-records.ts';

const PLACE: RunPlace = {
  workDir: '/private/var/probe/work',
  standard: [
    '/private/var/probe/io/stdin',
    '/private/var/probe/io/stdout',
    '/private/var/probe/io/stderr',
  ],
  env: {PATH: '/private/var/stand-ins/bin', HOME: '/private/var/probe/home'},
};

const REGULAR = 0o100644;
const FIFO = 0o010660;
const CHARACTER_DEVICE = 0o020666;
const READ = constants.O_RDONLY;
const WRITE = constants.O_WRONLY;
const APPEND = constants.O_WRONLY | constants.O_APPEND;
const READ_WRITE = constants.O_RDWR;

describe('toCommandRecord', () => {
  test('names the run’s own streams and makes working paths relative', () => {
    const result = toCommandRecord(
      {
        argv: ['rm', '-rf', '/tmp/x'],
        env: {PATH: '/private/var/stand-ins/bin', SHLVL: '1'},
        fds: [
          {
            fd: 0,
            mode: REGULAR,
            path: '/private/var/probe/io/stdin',
            flags: READ,
          },
          {fd: 1, mode: CHARACTER_DEVICE, path: '/dev/null', flags: WRITE},
          {
            fd: 2,
            mode: REGULAR,
            path: '/private/var/probe/work/sub/err.txt',
            flags: APPEND,
          },
          {fd: 63, mode: FIFO},
        ],
      },
      PLACE,
    );

    assert.deepEqual(result, {
      type: 'record',
      record: {
        argv: ['rm', '-rf', '/tmp/x'],
        env: {},
        fds: [
          {fd: 0, points: {type: 'standard', fd: 0}},
          {fd: 1, points: {type: 'file', path: '/dev/null', mode: 'write'}},
          {fd: 2, points: {type: 'file', path: 'sub/err.txt', mode: 'append'}},
          {fd: 63, points: {type: 'stream'}},
        ],
      },
    });
  });

  test('keeps only variables the run did not set, decoded as UTF-8', () => {
    const result = toCommandRecord(
      {
        argv: ['make'],
        env: {
          PATH: '/private/var/stand-ins/bin',
          HOME: '/elsewhere',
          FOO: Buffer.from('naïve', 'utf8').toString('latin1'),
        },
        fds: [],
      },
      PLACE,
    );

    assert.deepEqual(result.type === 'record' && result.record.env, {
      HOME: '/elsewhere',
      FOO: 'naïve',
    });
  });

  test('keeps what the command wrote, decoded as UTF-8', () => {
    const wrote = Buffer.from('naïve\n', 'utf8').toString('latin1');
    const result = toCommandRecord(
      {argv: ['echo', 'x'], env: {}, fds: [], wrote},
      PLACE,
    );

    assert.equal(result.type === 'record' && result.record.wrote, 'naïve\n');
  });

  test('reports a record whose output is not a string', () => {
    const result = toCommandRecord(
      {argv: ['echo', 'x'], env: {}, fds: [], wrote: 1},
      PLACE,
    );

    assert.deepEqual(result, {
      type: 'error',
      error: {type: 'malformed', field: 'wrote'},
    });
  });

  test("reads bash 3.2's heredoc temporary file as a heredoc", () => {
    const result = toCommandRecord(
      {
        argv: ['cat'],
        env: {},
        fds: [
          {
            fd: 0,
            mode: REGULAR,
            path: '/private/var/probe/work/sh-thd-1797736238',
            flags: READ,
            content: 'body\n',
          },
        ],
      },
      PLACE,
    );

    assert.deepEqual(result.type === 'record' && result.record.fds, [
      {fd: 0, points: {type: 'heredoc', content: 'body\n'}},
    ]);
  });

  test("reads the file that collects a substitution's output as such", () => {
    const result = toCommandRecord(
      {
        argv: ['ls'],
        env: {},
        fds: [
          {
            fd: 1,
            mode: REGULAR,
            path: '/private/var/probe/tmp/sh-nfc.a1B2c3',
            flags: READ_WRITE,
          },
        ],
      },
      PLACE,
    );

    assert.deepEqual(result.type === 'record' && result.record.fds, [
      {fd: 1, points: {type: 'substitution-output'}},
    ]);
  });

  test('reads a descriptor opened for reading and writing', () => {
    const result = toCommandRecord(
      {
        argv: ['cat'],
        env: {},
        fds: [
          {
            fd: 0,
            mode: REGULAR,
            path: '/private/var/probe/work/f',
            flags: READ_WRITE,
          },
        ],
      },
      PLACE,
    );

    assert.deepEqual(result.type === 'record' && result.record.fds, [
      {fd: 0, points: {type: 'file', path: 'f', mode: 'read-write'}},
    ]);
  });

  test('reports a descriptor with a path but no flags', () => {
    const result = toCommandRecord(
      {
        argv: ['cat'],
        env: {},
        fds: [{fd: 0, mode: REGULAR, path: '/private/var/probe/work/f'}],
      },
      PLACE,
    );

    assert.deepEqual(result, {
      type: 'error',
      error: {type: 'malformed', field: 'fds'},
    });
  });

  test('reports a record whose arguments are not strings', () => {
    const result = toCommandRecord({argv: ['rm', 1], env: {}, fds: []}, PLACE);

    assert.deepEqual(result, {
      type: 'error',
      error: {type: 'malformed', field: 'argv'},
    });
  });
});
