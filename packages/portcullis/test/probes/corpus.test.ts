import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {
  cmd,
  construct,
  hand,
  listed,
  parts,
  probe,
  redirect,
} from '../../probes/build.ts';
import {CORPUS} from '../../probes/cases/index.ts';
import {compareWithCase} from '../../probes/compare.ts';
import {
  type CorpusProblem,
  corpus,
  parseSources,
  sourcedCases,
} from '../../probes/corpus.ts';
import {expectedSplit, type ProbeCase} from '../../probes/probe-case.ts';

describe('parseSources', () => {
  test('reads each input up to the next header, without its last newline', () => {
    const text = [
      'A preamble line.',
      '### one',
      'cat <<EOF',
      '\tbody',
      'EOF',
      '### two',
      'ls',
      '',
    ].join('\n');

    assert.deepEqual(parseSources(text), {
      sources: new Map([
        ['one', 'cat <<EOF\n\tbody\nEOF'],
        ['two', 'ls'],
      ]),
      duplicates: [],
    });
  });

  test('reports an id used twice', () => {
    const {duplicates} = parseSources('### one\nls\n### one\npwd\n');

    assert.deepEqual(duplicates, ['one']);
  });
});

describe('sourcedCases', () => {
  test('reports a case without an input and an input without a case', () => {
    const {problems} = sourcedCases('### listed\nls\n', [
      listed({id: 'unlisted', expected: parts(cmd('pwd'))}),
    ]);

    assert.deepEqual(problems, [
      {type: 'missing-source', id: 'unlisted'},
      {type: 'unused-source', id: 'listed'},
    ]);
  });
});

describe('corpus', () => {
  test('reports a case bash only parses with a part confirmed by bash', () => {
    const {problems} = corpus([
      {
        cases: [
          probe({
            id: 'forkbomb',
            source: ':(){ :|:& };:',
            expected: parts(cmd(':')),
            probe: 'parse-only',
          }),
        ],
        problems: [],
      },
    ]);

    assert.deepEqual(problems, [
      {type: 'parse-only-part-seen-by-bash', id: 'forkbomb', path: '[0]'},
    ]);
  });

  test('reports a part confirmed by bash inside one worked out by hand', () => {
    const {problems} = corpus([
      {
        cases: [
          probe({
            id: 'untaken',
            source: 'false && { rm a; } > f',
            expected: parts(
              cmd('false'),
              hand(construct('group', [cmd('rm', 'a')], redirect('>', 'f'))),
            ),
          }),
        ],
        problems: [],
      },
    ]);

    assert.deepEqual(problems, [
      {type: 'bash-part-inside-hand-part', id: 'untaken', path: '[1].parts[0]'},
    ]);
  });

  test('reports a part bash confirms that nothing bash does could confirm', () => {
    const {problems} = corpus([
      {
        cases: [
          probe({
            id: 'assign-only',
            source: 'x=1 < input.txt',
            expected: parts(cmd(redirect('<', 'input.txt'))),
          }),
        ],
        problems: [],
      },
    ]);

    assert.deepEqual(problems, [
      {type: 'unobservable-part', id: 'assign-only', path: '[0]'},
    ]);
  });

  /** The problems of a corpus holding only the given case. */
  function problemsOf(probeCase: ProbeCase): CorpusProblem[] {
    return corpus([{cases: [probeCase], problems: []}]).problems;
  }

  test('accepts a command written only as a redirection that creates a file', () => {
    const created = probe({
      id: 'both-to-file',
      source: '>& out.txt',
      expected: parts(cmd(redirect('>&', 'out.txt'))),
    });

    assert.deepEqual(problemsOf(created), []);
  });

  test('reports a command written only as a redirection outside the directory', () => {
    const outside = probe({
      id: 'outside',
      source: '> /tmp/x',
      expected: parts(cmd(redirect('>', '/tmp/x'))),
    });

    assert.deepEqual(problemsOf(outside), [
      {type: 'unobservable-part', id: 'outside', path: '[0]'},
    ]);
  });

  test('reports a command written only as a redirection to a seeded file', () => {
    const seeded = probe({
      id: 'seeded',
      source: '> f',
      expected: parts(cmd(redirect('>', 'f'))),
      seed: ['f'],
    });

    assert.deepEqual(problemsOf(seeded), [
      {type: 'unobservable-part', id: 'seeded', path: '[0]'},
    ]);
  });

  test('reports a construct whose redirections reach no program', () => {
    const group = probe({
      id: 'group',
      source: '{ > f; } 2>&1',
      expected: parts(
        construct('group', [cmd(redirect('>', 'f'))], redirect('2>&', '1')),
      ),
    });

    assert.deepEqual(problemsOf(group), [
      {type: 'unobservable-part', id: 'group', path: '[0]'},
    ]);
  });

  test('accepts a construct whose redirections reach a program', () => {
    const group = probe({
      id: 'group',
      source: '{ > f; ls; } 2>&1',
      expected: parts(
        construct(
          'group',
          [cmd(redirect('>', 'f')), cmd('ls')],
          redirect('2>&', '1'),
        ),
      ),
    });

    assert.deepEqual(problemsOf(group), []);
  });

  test('reports an id two groups use', () => {
    const group = {
      cases: [probe({id: 'same', source: 'ls', expected: parts(cmd('ls'))})],
      problems: [],
    };

    assert.deepEqual(corpus([group, group]).problems, [
      {type: 'duplicate-id', id: 'same'},
    ]);
  });
});

test('the probe corpus fits together', () => {
  assert.deepEqual(CORPUS.problems, []);
});

// A parser that returns the expected result passes each case, unless the
// shells disagree on it, and a parser that reports an error passes every
// case. This runs the comparison over the corpus before any parser exists.
describe('the comparison on each case in the corpus', () => {
  for (const probeCase of CORPUS.cases) {
    test(probeCase.id, () => {
      const split = expectedSplit(probeCase.expected);

      assert.deepEqual(
        compareWithCase(probeCase, {type: 'returned', split}),
        probeCase.shells === 'disagree' && split.type === 'parts'
          ? {type: 'fail', reason: {type: 'shells-disagree'}}
          : {type: 'pass', via: split.type === 'parts' ? 'match' : 'error'},
      );
      assert.deepEqual(
        compareWithCase(probeCase, {
          type: 'returned',
          split: {type: 'error'},
        }),
        {type: 'pass', via: 'error'},
      );
    });
  }
});
