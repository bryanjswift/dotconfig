import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {
  assign,
  cmd,
  hand,
  parts,
  probe,
  redirect,
  repeatedly,
} from '../../../probes/build.ts';
import {
  type ConfirmationRecord,
  caseHash,
  changedShells,
  checkHash,
  checkRecord,
  decideRecord,
  type FinishedRun,
  formatRecord,
  parseRecord,
  readCheckFiles,
  runtimeImports,
} from '../../../probes/check/confirmation-record.ts';

const PIPELINE = probe({
  id: 'pipeline',
  source: 'cat README.md | wc -l',
  expected: parts(cmd('cat', 'README.md'), cmd('wc', '-l')),
});

describe('caseHash', () => {
  const changes: [string, ReturnType<typeof probe>][] = [
    ['its source', {...PIPELINE, source: 'cat README.md | wc -c'}],
    ['its disagreement mark', {...PIPELINE, shells: 'disagree'}],
    [
      'a part marked as worked out by hand',
      {
        ...PIPELINE,
        expected: parts(cmd('cat', 'README.md'), hand(cmd('wc', '-l'))),
      },
    ],
    [
      'a part marked as running repeatedly',
      {
        ...PIPELINE,
        expected: parts(cmd('cat', 'README.md'), repeatedly(cmd('wc', '-l'))),
      },
    ],
    [
      'an argument in its expected result',
      {...PIPELINE, expected: parts(cmd('cat', 'README.md'), cmd('wc', '-c'))},
    ],
    [
      'a redirection in its expected result',
      {
        ...PIPELINE,
        expected: parts(
          cmd('cat', 'README.md'),
          cmd('wc', '-l', redirect('>', 'out')),
        ),
      },
    ],
    [
      'an assignment in its expected result',
      {
        ...PIPELINE,
        expected: parts(
          cmd('cat', 'README.md'),
          cmd(assign('X', '1'), 'wc', '-l'),
        ),
      },
    ],
    [
      'its check running it only through `bash -n`',
      {...PIPELINE, probe: 'parse-only'},
    ],
    ['a file it seeds', {...PIPELINE, seed: ['README.md']}],
    ['a stand-in it lists', {...PIPELINE, standIns: ['vi']}],
  ];
  for (const [name, changed] of changes) {
    test(`changes with ${name}`, () => {
      assert.notEqual(caseHash(changed), caseHash(PIPELINE));
    });
  }

  test('ignores the order the case lists its fields in', () => {
    const {id, source, expected, shells, probe: run, seed, standIns} = PIPELINE;
    const reordered = {
      standIns,
      seed,
      probe: run,
      shells,
      expected,
      source,
      id,
    };

    assert.equal(caseHash(reordered), caseHash(PIPELINE));
  });
});

describe('checkHash', () => {
  const RUN = {name: 'run.ts', content: Buffer.from('run')};
  const PROFILE = {name: 'sandbox.sb', content: Buffer.from('(version 1)')};
  const FILES = [RUN, PROFILE];

  test("changes with a file's content", () => {
    const changed = [RUN, {...PROFILE, content: Buffer.from('')}];

    assert.notEqual(checkHash(changed), checkHash(FILES));
  });

  test("changes with a file's name", () => {
    const changed = [RUN, {...PROFILE, name: 'profile.sb'}];

    assert.notEqual(checkHash(changed), checkHash(FILES));
  });

  test('ignores the order the files are listed in', () => {
    assert.equal(checkHash([...FILES].reverse()), checkHash(FILES));
  });
});

describe('readCheckFiles', () => {
  test("reads the check's profile and stand-in but not its tests", () => {
    const names = readCheckFiles().map((file) => file.name);

    assert.ok(names.includes('sandbox.sb'));
    assert.ok(names.includes('recorder.pl'));
    assert.ok(names.includes('run.ts'));
    assert.ok(!names.some((name) => name.endsWith('.test.ts')));
  });

  test('reads the shared modules the check imports, but not the cases', () => {
    const names = readCheckFiles().map((file) => file.name);

    assert.ok(names.includes('../../../shared/src/is-record.ts'));
    assert.ok(names.includes('../../../shared/src/assert-never.ts'));
    assert.ok(!names.some((name) => name.startsWith('../cases/')));
  });
});

describe('runtimeImports', () => {
  test('lists relative and shared modules a file imports at run time', () => {
    const source = [
      "import {createHash} from 'node:crypto';",
      "import {isRecord} from '@dotconfig/shared/is-record';",
      'import {',
      '  type Confirmation,',
      '  confirmCase,',
      "} from './observe.ts';",
      "import type {ProbeCase} from '../probe-case.ts';",
      "import './side-effect.ts';",
    ].join('\n');

    assert.deepEqual(runtimeImports(source), [
      '@dotconfig/shared/is-record',
      './observe.ts',
      './side-effect.ts',
    ]);
  });
});

describe('formatRecord', () => {
  const RECORD: ConfirmationRecord = {
    shells: {'bash 3.2': '3.2.57(1)-release', 'bash 5': '5.3.0(1)-release'},
    check: 'c0ffee',
    cases: {b: 'b0', a: 'a0'},
  };

  test('writes the same text whatever order the fields were set in', () => {
    const reordered: ConfirmationRecord = {
      cases: {a: 'a0', b: 'b0'},
      check: 'c0ffee',
      shells: {'bash 5': '5.3.0(1)-release', 'bash 3.2': '3.2.57(1)-release'},
    };

    assert.equal(formatRecord(reordered), formatRecord(RECORD));
  });

  test('writes text parseRecord reads back to the same record', () => {
    const parsed = parseRecord(formatRecord(RECORD));

    assert.deepEqual(parsed, {type: 'record', record: RECORD});
  });
});

describe('decideRecord', () => {
  const PASSING: FinishedRun = {
    shells: {'bash 3.2': '3.2.57(1)-release', 'bash 5': '5.3.0(1)-release'},
    full: true,
    check: 'c0ffee',
    confirmed: {pipeline: 'a0'},
    unconfirmed: 0,
  };

  test('writes the record for a full run that confirms every case', () => {
    assert.deepEqual(decideRecord(PASSING), {
      type: 'write',
      record: {
        shells: {
          'bash 3.2': '3.2.57(1)-release',
          'bash 5': '5.3.0(1)-release',
        },
        check: 'c0ffee',
        cases: {pipeline: 'a0'},
      },
    });
  });

  test('keeps the record when a case is unconfirmed', () => {
    const run = {...PASSING, unconfirmed: 1};

    assert.deepEqual(decideRecord(run), {type: 'keep', reason: 'unconfirmed'});
  });

  test('keeps the record without bash 5', () => {
    const run = {
      ...PASSING,
      shells: {'bash 3.2': '3.2.57(1)-release', 'bash 5': undefined},
    };

    assert.deepEqual(decideRecord(run), {
      type: 'keep',
      reason: 'bash-5-missing',
    });
  });

  test('keeps the record when the run checked only some cases', () => {
    const run = {...PASSING, full: false};

    assert.deepEqual(decideRecord(run), {type: 'keep', reason: 'some-cases'});
  });
});

describe('checkRecord', () => {
  const SHELLS = {
    'bash 3.2': '3.2.57(1)-release',
    'bash 5': '5.3.0(1)-release',
  };
  const RECORD: ConfirmationRecord = {
    shells: SHELLS,
    check: 'c0ffee',
    cases: {pipeline: 'a0'},
  };
  const HOLDS = {
    text: formatRecord(RECORD),
    check: 'c0ffee',
    installed: SHELLS,
  };

  test('gives the record when it holds for the check and the shells', () => {
    assert.deepEqual(checkRecord(HOLDS), {type: 'record', record: RECORD});
  });

  test('trusts the recorded shells where none are installed to compare', () => {
    assert.deepEqual(checkRecord({...HOLDS, installed: undefined}), {
      type: 'record',
      record: RECORD,
    });
  });

  test('reports a missing record', () => {
    assert.deepEqual(checkRecord({...HOLDS, text: undefined}), {
      type: 'failure',
      failure: {type: 'missing'},
    });
  });

  test('reports which part of a record is malformed', () => {
    const text = JSON.stringify({...RECORD, check: 1});

    assert.deepEqual(checkRecord({...HOLDS, text}), {
      type: 'failure',
      failure: {type: 'malformed', field: 'check'},
    });
  });

  test('reports a check changed since the record was written', () => {
    assert.deepEqual(checkRecord({...HOLDS, check: 'decade'}), {
      type: 'failure',
      failure: {type: 'check-changed'},
    });
  });

  test('reports each installed shell that differs from the record', () => {
    const installed = {'bash 3.2': SHELLS['bash 3.2'], 'bash 5': undefined};

    assert.deepEqual(checkRecord({...HOLDS, installed}), {
      type: 'failure',
      failure: {
        type: 'shells-changed',
        shells: [
          {shell: 'bash 5', installed: undefined, recorded: SHELLS['bash 5']},
        ],
      },
    });
  });
});

describe('changedShells', () => {
  const RECORDED = {
    'bash 3.2': '3.2.57(1)-release',
    'bash 5': '5.3.0(1)-release',
  };

  test('finds nothing when both installed versions are the recorded ones', () => {
    assert.deepEqual(changedShells(RECORDED, RECORDED), []);
  });

  test('finds a shell whose installed version differs', () => {
    const installed = {...RECORDED, 'bash 5': '5.3.3(1)-release'};

    assert.deepEqual(changedShells(RECORDED, installed), ['bash 5']);
  });

  test('finds a shell that is not installed', () => {
    const installed = {...RECORDED, 'bash 5': undefined};

    assert.deepEqual(changedShells(RECORDED, installed), ['bash 5']);
  });

  test('finds both shells when both differ', () => {
    const installed = {'bash 3.2': undefined, 'bash 5': undefined};

    assert.deepEqual(changedShells(RECORDED, installed), [
      'bash 3.2',
      'bash 5',
    ]);
  });
});

describe('parseRecord', () => {
  test('reports text that is not JSON', () => {
    assert.deepEqual(parseRecord('{'), {
      type: 'error',
      problem: {type: 'malformed', field: 'record'},
    });
  });

  test('reports a record without the bash 5 version', () => {
    const text = JSON.stringify({
      shells: {'bash 3.2': '3.2.57(1)-release'},
      check: 'c0ffee',
      cases: {},
    });

    assert.deepEqual(parseRecord(text), {
      type: 'error',
      problem: {type: 'malformed', field: 'shells'},
    });
  });

  test('reports a case whose hash is not a string', () => {
    const text = JSON.stringify({
      shells: {'bash 3.2': '3.2.57(1)-release', 'bash 5': '5.3.0(1)-release'},
      check: 'c0ffee',
      cases: {pipeline: 1},
    });

    assert.deepEqual(parseRecord(text), {
      type: 'error',
      problem: {type: 'malformed', field: 'cases.pipeline'},
    });
  });
});
