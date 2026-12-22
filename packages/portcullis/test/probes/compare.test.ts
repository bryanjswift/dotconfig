import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {
  assign,
  cmd,
  construct,
  dyn,
  error,
  hand,
  lit,
  parts,
  probe,
  redirect,
} from '../../probes/build.ts';
import {compareWithCase, type ParserOutcome} from '../../probes/compare.ts';
import type {
  Part,
  RedirectedConstruct,
  Redirection,
  SimpleCommand,
  SplitCall,
} from '../../src/split-call.ts';

/** A split call a parser might return, written out in full. */
function returned(...list: Part[]): ParserOutcome {
  return {type: 'returned', split: {type: 'parts', parts: list}};
}

/** A simple command of literal words, as a parser would return it. */
function command(
  words: string[],
  redirections: Redirection[] = [],
): SimpleCommand {
  return {
    type: 'command',
    assignments: [],
    words: words.map(lit),
    redirections,
  };
}

const PIPELINE = probe({
  id: 'pipeline',
  source: 'cat README.md | wc -l',
  expected: parts(cmd('cat', 'README.md'), cmd('wc', '-l')),
});

describe('compareWithCase', () => {
  test('passes a parser whose split call equals the expected result', () => {
    const verdict = compareWithCase(
      PIPELINE,
      returned(command(['cat', 'README.md']), command(['wc', '-l'])),
    );

    assert.deepEqual(verdict, {type: 'pass', via: 'match'});
  });

  test('fails a parser that misses a pipeline stage', () => {
    const verdict = compareWithCase(
      PIPELINE,
      returned(command(['cat', 'README.md'])),
    );

    assert.equal(verdict.type, 'fail');
    assert.equal(verdict.type === 'fail' && verdict.reason.type, 'differs');
  });

  test('fails a parser that attaches an argument to the wrong command', () => {
    const verdict = compareWithCase(
      PIPELINE,
      returned(command(['cat']), command(['wc', 'README.md', '-l'])),
    );

    assert.equal(verdict.type === 'fail' && verdict.reason.type, 'differs');
  });

  test('fails a parser that lists the parts out of source order', () => {
    const verdict = compareWithCase(
      PIPELINE,
      returned(command(['wc', '-l']), command(['cat', 'README.md'])),
    );

    assert.equal(verdict.type === 'fail' && verdict.reason.type, 'differs');
  });

  test('passes a parser that reports an error, whatever the case expects', () => {
    const verdict = compareWithCase(PIPELINE, {
      type: 'returned',
      split: {type: 'error'},
    });

    assert.deepEqual(verdict, {type: 'pass', via: 'error'});
  });

  test('passes a parser that reports an error on input bash rejects', () => {
    const rejected = probe({id: 'bad', source: 'ls | | wc', expected: error()});

    const verdict = compareWithCase(rejected, {
      type: 'returned',
      split: {type: 'error'},
    });

    assert.deepEqual(verdict, {type: 'pass', via: 'error'});
  });

  test('fails a parser that throws, even on input bash rejects', () => {
    const rejected = probe({id: 'bad', source: 'ls | | wc', expected: error()});
    const thrown = new RangeError('Maximum call stack size exceeded');

    const verdict = compareWithCase(rejected, {type: 'threw', thrown});

    assert.deepEqual(verdict, {
      type: 'fail',
      reason: {type: 'threw', thrown},
    });
  });

  test('fails a parser that runs out of time', () => {
    const verdict = compareWithCase(PIPELINE, {type: 'timed-out'});

    assert.deepEqual(verdict, {type: 'fail', reason: {type: 'timed-out'}});
  });

  test('fails a parser that splits input bash rejects', () => {
    const rejected = probe({
      id: 'stray-paren',
      source: 'echo hi )',
      expected: error(),
    });

    const verdict = compareWithCase(
      rejected,
      returned(command(['echo', 'hi'])),
    );

    assert.deepEqual(verdict, {type: 'fail', reason: {type: 'bash-rejects'}});
  });

  test('fails a split call equal to bash 3.2 when the shells disagree', () => {
    const disagreeing = probe({
      id: 'unicode-escape',
      source: "echo $'\\u0041'",
      expected: parts(cmd('echo', '\\u0041')),
      shells: 'disagree',
    });

    const verdict = compareWithCase(
      disagreeing,
      returned(command(['echo', '\\u0041'])),
    );

    assert.deepEqual(verdict, {
      type: 'fail',
      reason: {type: 'shells-disagree'},
    });
  });

  test('passes an error when the shells disagree', () => {
    const disagreeing = probe({
      id: 'unicode-escape',
      source: "echo $'\\u0041'",
      expected: parts(cmd('echo', '\\u0041')),
      shells: 'disagree',
    });

    const verdict = compareWithCase(disagreeing, {
      type: 'returned',
      split: {type: 'error'},
    });

    assert.deepEqual(verdict, {type: 'pass', via: 'error'});
  });

  test('requires parts worked out by hand like any other part', () => {
    const functionCall = probe({
      id: 'function-then-call',
      source: 'f() { rm -rf "$1"; }; f /tmp/x',
      expected: parts(
        cmd('rm', '-rf', dyn('"$1"', 'parameter')),
        hand(cmd('f', '/tmp/x')),
      ),
    });
    const withoutCall: SplitCall = {
      type: 'parts',
      parts: [
        {
          type: 'command',
          assignments: [],
          words: [lit('rm'), lit('-rf'), dyn('"$1"', 'parameter')],
          redirections: [],
        },
      ],
    };

    const verdict = compareWithCase(functionCall, {
      type: 'returned',
      split: withoutCall,
    });

    assert.equal(verdict.type === 'fail' && verdict.reason.type, 'differs');
  });

  test('fails a literal word where the case expects a dynamic one', () => {
    const dynamic = probe({
      id: 'home',
      source: 'ls ~/x',
      expected: parts(cmd('ls', dyn('~/x', 'tilde'))),
    });

    const verdict = compareWithCase(dynamic, returned(command(['ls', '~/x'])));

    assert.equal(verdict.type === 'fail' && verdict.reason.type, 'differs');
  });

  test("ignores the order of a dynamic word's rewrites", () => {
    const dynamic = probe({
      id: 'glob-in-home',
      source: 'ls ~/*.txt',
      expected: parts(cmd('ls', dyn('~/*.txt', 'tilde', 'glob'))),
    });

    const verdict = compareWithCase(
      dynamic,
      returned({
        type: 'command',
        assignments: [],
        words: [lit('ls'), dyn('~/*.txt', 'glob', 'tilde')],
        redirections: [],
      }),
    );

    assert.deepEqual(verdict, {type: 'pass', via: 'match'});
  });

  describe('a redirected construct', () => {
    const group = probe({
      id: 'group-redirect',
      source: '{ rm a; } > f',
      expected: parts(construct('group', [cmd('rm', 'a')], redirect('>', 'f'))),
    });

    /** The group a parser should return, with one field changed. */
    function grouped(change: Partial<RedirectedConstruct> = {}): ParserOutcome {
      return returned({
        type: 'construct',
        kind: 'group',
        redirections: [{operator: '>', target: lit('f')}],
        parts: [command(['rm', 'a'])],
        ...change,
      });
    }

    test('passes when every field matches', () => {
      assert.deepEqual(compareWithCase(group, grouped()), {
        type: 'pass',
        via: 'match',
      });
    });

    const changes: [string, Partial<RedirectedConstruct>][] = [
      ['as another kind of construct', {kind: 'subshell'}],
      ['enclosing another command', {parts: [command(['rm', 'b'])]}],
      [
        'with the redirection on its command too',
        {parts: [command(['rm', 'a'], [{operator: '>', target: lit('f')}])]},
      ],
      [
        'with another redirection operator',
        {redirections: [{operator: '>>', target: lit('f')}]},
      ],
    ];
    for (const [name, change] of changes) {
      test(`fails it ${name}`, () => {
        const verdict = compareWithCase(group, grouped(change));

        assert.equal(verdict.type === 'fail' && verdict.reason.type, 'differs');
      });
    }
  });

  test('fails a redirection moved from a construct to the command it encloses', () => {
    const group = probe({
      id: 'group-redirect',
      source: '{ rm a; } > f',
      expected: parts(construct('group', [cmd('rm', 'a')], redirect('>', 'f'))),
    });

    const verdict = compareWithCase(
      group,
      returned(command(['rm', 'a'], [{operator: '>', target: lit('f')}])),
    );

    assert.equal(verdict.type === 'fail' && verdict.reason.type, 'differs');
  });

  describe('a command with an assignment, a dynamic word and a redirection', () => {
    const assigned = probe({
      id: 'assigned',
      source: 'FOO=bar make -C ~/src > log',
      expected: parts(
        cmd(
          assign('FOO', 'bar'),
          'make',
          '-C',
          dyn('~/src', 'tilde'),
          redirect('>', 'log'),
        ),
      ),
    });

    /** The command a parser should return, with one field changed. */
    function made(change: Partial<SimpleCommand> = {}): ParserOutcome {
      return returned({
        type: 'command',
        assignments: [
          {
            name: lit('FOO'),
            operator: '=',
            value: {type: 'scalar', word: lit('bar')},
          },
        ],
        words: [lit('make'), lit('-C'), dyn('~/src', 'tilde')],
        redirections: [{operator: '>', target: lit('log')}],
        ...change,
      });
    }

    test('passes when every field matches', () => {
      assert.deepEqual(compareWithCase(assigned, made()), {
        type: 'pass',
        via: 'match',
      });
    });

    const changes: [string, Partial<SimpleCommand>][] = [
      ['without the assignment', {assignments: []}],
      [
        'with a different assignment name',
        {
          assignments: [
            {
              name: lit('BAR'),
              operator: '=',
              value: {type: 'scalar', word: lit('bar')},
            },
          ],
        },
      ],
      [
        'with an appending assignment',
        {
          assignments: [
            {
              name: lit('FOO'),
              operator: '+=',
              value: {type: 'scalar', word: lit('bar')},
            },
          ],
        },
      ],
      [
        'with a different assigned value',
        {
          assignments: [
            {
              name: lit('FOO'),
              operator: '=',
              value: {type: 'scalar', word: lit('baz')},
            },
          ],
        },
      ],
      [
        'with a dynamic word rewritten another way',
        {words: [lit('make'), lit('-C'), dyn('~/src', 'glob')]},
      ],
      [
        'with a dynamic word of different text',
        {words: [lit('make'), lit('-C'), dyn('~/srcs', 'tilde')]},
      ],
      [
        'with a redirection to a different file',
        {redirections: [{operator: '>', target: lit('log2')}]},
      ],
    ];
    for (const [name, change] of changes) {
      test(`fails it ${name}`, () => {
        const verdict = compareWithCase(assigned, made(change));

        assert.equal(verdict.type === 'fail' && verdict.reason.type, 'differs');
      });
    }
  });

  test('fails a redirection written with a file descriptor the source leaves out', () => {
    const redirected = probe({
      id: 'redirect',
      source: 'echo hi > out.txt',
      expected: parts(cmd('echo', 'hi', redirect('>', 'out.txt'))),
    });

    const verdict = compareWithCase(
      redirected,
      returned(
        command(
          ['echo', 'hi'],
          [{fd: 1, operator: '>', target: lit('out.txt')}],
        ),
      ),
    );

    assert.equal(verdict.type === 'fail' && verdict.reason.type, 'differs');
  });

  describe('a redirection to a descriptor a variable holds', () => {
    const held = probe({
      id: 'held-descriptor',
      source: 'exec {log}> out.txt',
      expected: parts(cmd('exec', redirect('{log}>', 'out.txt'))),
    });
    const target = lit('out.txt');

    test('passes a parser that gives the variable', () => {
      const split = returned(
        command(['exec'], [{fd: {variable: 'log'}, operator: '>', target}]),
      );

      assert.deepEqual(compareWithCase(held, split), {
        type: 'pass',
        via: 'match',
      });
    });

    const misread: [string, ReturnType<typeof returned>][] = [
      [
        'gives another variable',
        returned(
          command(['exec'], [{fd: {variable: 'out'}, operator: '>', target}]),
        ),
      ],
      [
        'leaves the variable out',
        returned(command(['exec'], [{operator: '>', target}])),
      ],
      [
        'reads the variable as an argument',
        returned(command(['exec', '{log}'], [{operator: '>', target}])),
      ],
    ];
    for (const [name, split] of misread) {
      test(`fails a parser that ${name}`, () => {
        const verdict = compareWithCase(held, split);

        assert.equal(verdict.type === 'fail' && verdict.reason.type, 'differs');
      });
    }
  });
});
