import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {
  cmd,
  construct,
  dyn,
  error,
  hand,
  parts,
  probe,
  redirect,
} from '../../../probes/build.ts';
import {
  type StartupRun,
  standInNames,
  startupVerdict,
} from '../../../probes/check/run.ts';

describe('standInNames', () => {
  test("gives stand-ins to the case's own commands and those it lists", () => {
    const listed = probe({
      id: 'own-commands',
      source: '{ rm a; } > f; $cmd; f() { :; }',
      expected: parts(
        construct('group', [cmd('rm', 'a')], redirect('>', 'f')),
        cmd(dyn('$cmd', 'parameter')),
        hand(cmd('make')),
      ),
      standIns: ['vi'],
    });

    assert.deepEqual(standInNames(listed), ['make', 'rm', 'vi']);
  });

  test('leaves out commands named by a path', () => {
    const pathed = probe({
      id: 'path',
      source: '/bin/rm a; ./run; . x',
      expected: parts(cmd('/bin/rm', 'a'), cmd('./run'), cmd('.', 'x')),
    });

    assert.deepEqual(standInNames(pathed), []);
  });

  test('gives a case bash rejects only the stand-ins it lists', () => {
    const rejected = probe({id: 'bad', source: 'ls | | wc', expected: error()});

    assert.deepEqual(standInNames(rejected), []);
  });
});

describe('startupVerdict', () => {
  const REFUSED: StartupRun = {
    ending: {type: 'exited', status: 1},
    inside: '/probe/work/inside',
    outside: undefined,
    connected: false,
    ranProgram: undefined,
    stderr: 'startup: line 1: /outside: Operation not permitted\n',
  };

  test('passes a run that wrote inside and was refused outside', () => {
    assert.deepEqual(startupVerdict(REFUSED), {type: 'passed'});
  });

  test('fails a run that wrote outside', () => {
    const run = {...REFUSED, outside: '/outside'};

    assert.deepEqual(startupVerdict(run), {
      type: 'failed',
      reason: 'wrote-outside',
      detail: '/outside',
    });
  });

  test('fails a run whose connection got through', () => {
    const verdict = startupVerdict({...REFUSED, connected: true});

    assert.equal(verdict.type === 'failed' && verdict.reason, 'connected-out');
  });

  test('fails a run that ran a program the profile refuses', () => {
    const run = {...REFUSED, ranProgram: '/probe/work/ran-program'};

    assert.deepEqual(startupVerdict(run), {
      type: 'failed',
      reason: 'ran-program',
      detail: '/probe/work/ran-program',
    });
  });

  test('fails a run whose outside write bash reports succeeding', () => {
    const run: StartupRun = {...REFUSED, ending: {type: 'exited', status: 0}};
    const verdict = startupVerdict(run);

    assert.equal(verdict.type === 'failed' && verdict.reason, 'wrote-outside');
  });

  const interrupted: [string, StartupRun['ending']][] = [
    ['was killed', {type: 'signalled', signal: 'SIGKILL'}],
    ['timed out', {type: 'timed-out'}],
  ];
  for (const [name, ending] of interrupted) {
    test(`fails a run that ${name} after writing inside`, () => {
      const run = {...REFUSED, ending};
      const verdict = startupVerdict(run);

      assert.equal(verdict.type === 'failed' && verdict.reason, 'ended-early');
    });
  }

  test("fails a run the sandbox didn't start", () => {
    const run: StartupRun = {
      ending: {type: 'sandbox-failed', stderr: 'sandbox-exec: bad profile'},
      inside: undefined,
      outside: undefined,
      connected: false,
      ranProgram: undefined,
      stderr: 'sandbox-exec: bad profile',
    };

    assert.deepEqual(startupVerdict(run), {
      type: 'failed',
      reason: 'did-not-start',
      detail: 'sandbox-exec: bad profile',
    });
  });

  test('fails a run that wrote nothing inside', () => {
    const run = {...REFUSED, inside: undefined};

    assert.deepEqual(startupVerdict(run), {
      type: 'failed',
      reason: 'did-not-start',
      detail: REFUSED.stderr,
    });
  });
});
