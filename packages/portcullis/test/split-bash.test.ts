import assert from 'node:assert/strict';
import {once} from 'node:events';
import {type TestContext, test} from 'node:test';
import {Worker} from 'node:worker_threads';
import {
  assign,
  cmd,
  construct,
  dyn,
  parts,
  probe,
  redirect,
} from '../probes/build.ts';
import {CORPUS} from '../probes/cases/index.ts';
import {compareWithCase} from '../probes/compare.ts';
import {splitBash} from '../src/split-bash.ts';
import type {SplitCall} from '../src/split-call.ts';

const SPLIT_TIMEOUT_MS = 5_000;

/**
 * Share one worker across a test's sequential inputs so a synchronous
 * parser hang can't block the deadline or prevent cleanup.
 */
function timedSplitter(t: TestContext) {
  const worker = new Worker(
    new URL('../probes/split-worker.ts', import.meta.url),
  );
  t.after(async () => {
    await worker.terminate();
  });
  return async (id: string, source: string): Promise<SplitCall> => {
    const signal = AbortSignal.timeout(SPLIT_TIMEOUT_MS);
    worker.postMessage(source);
    try {
      const [split] = await once(worker, 'message', {signal});
      return split;
    } catch (reason) {
      if (signal.aborted) assert.fail(`${id}: timed out`);
      throw reason;
    }
  };
}

// Only these valid cases may pass through an error: the parser limits
// nesting and can't see commands formed from assigned prompt values.
const MAY_REPORT_ERROR = new Set([
  'nested-substitutions-257',
  'cc-prompt-expansion',
  'prompt-expansion-subst',
]);

test('splits every supported probe exactly and reports errors for malformed input', async (t) => {
  const run = timedSplitter(t);
  const failures = [];
  for (const probeCase of CORPUS.cases) {
    const split = await run(probeCase.id, probeCase.source);
    const verdict = compareWithCase(probeCase, {type: 'returned', split});
    if (verdict.type === 'fail') {
      failures.push({id: probeCase.id, reason: verdict.reason.type});
    } else if (
      verdict.via === 'error' &&
      probeCase.expected.type === 'parts' &&
      !MAY_REPORT_ERROR.has(probeCase.id)
    ) {
      failures.push({id: probeCase.id, reason: 'unexpected error'});
    }
  }
  assert.deepEqual(failures, []);
});

test('assignment-shaped arguments expand unquoted tildes and retain patterns', () => {
  const source =
    'echo x=~/dir path="bin":~/dir x+=~/*.txt x=~/{a,b} x="~/dir" x=\\~/dir path="bin:~/dir" path=bin\\:~/dir --x=~/dir';
  const expected = parts(
    cmd(
      'echo',
      dyn('x=~/dir', 'tilde'),
      dyn('path="bin":~/dir', 'tilde'),
      dyn('x+=~/*.txt', 'tilde', 'glob'),
      dyn('x=~/{a,b}', 'tilde', 'brace'),
      'x=~/dir',
      'x=~/dir',
      'path=bin:~/dir',
      'path=bin:~/dir',
      '--x=~/dir',
    ),
  );
  const verdict = compareWithCase(probe({id: 'tildes', source, expected}), {
    type: 'returned',
    split: splitBash(source),
  });
  assert.deepEqual(verdict, {type: 'pass', via: 'match'});
});

test('scalar assignments expand tildes after colons but not filename patterns', () => {
  const source = 'pattern=*.txt path=bin:~/bin pwd';
  const expected = parts(
    cmd(
      assign('pattern', '*.txt'),
      assign('path', dyn('bin:~/bin', 'tilde')),
      'pwd',
    ),
  );
  const verdict = compareWithCase(probe({id: 'scalar', source, expected}), {
    type: 'returned',
    split: splitBash(source),
  });
  assert.deepEqual(verdict, {type: 'pass', via: 'match'});
});

test('distinguishes a conditional test before pwd from pwd alone', () => {
  const simple = splitBash('pwd');
  const conditional = splitBash('[[ -r .env ]] && pwd');
  assert.ok(simple.type === 'parts' && conditional.type === 'parts');
  assert.deepEqual(conditional.parts, simple.parts);
  assert.deepEqual(simple.constructs, new Set());
  assert.deepEqual(conditional.constructs, new Set(['double-bracket', '&&']));
});

test('a subshell keeps its construct name when it owns a redirect', () => {
  const plain = splitBash('(pwd)');
  const redirected = splitBash('(pwd) > log');
  assert.ok(plain.type === 'parts' && redirected.type === 'parts');
  assert.deepEqual(plain.constructs, new Set(['subshell']));
  assert.deepEqual(redirected.constructs, plain.constructs);
  assert.deepEqual(redirected.parts, [
    {
      type: 'construct',
      kind: 'subshell',
      redirections: [redirect('>', 'log')],
      parts: plain.parts,
    },
  ]);
});

test('only pipeline negation adds a construct beyond the conditional test', () => {
  const conditional = splitBash('[[ ! -r .env ]]');
  const pipeline = splitBash('! [[ -r .env ]]');
  assert.ok(conditional.type === 'parts' && pipeline.type === 'parts');
  assert.deepEqual(conditional.constructs, new Set(['double-bracket']));
  assert.deepEqual(
    pipeline.constructs,
    new Set(['double-bracket', 'negation']),
  );
});

test('keeps pipeline operators, prefixes and background execution distinct', () => {
  const split = splitBash('time -p ! cat x |& head | wc -l &');
  assert.ok(split.type === 'parts');
  assert.deepEqual(
    split.constructs,
    new Set(['time', 'negation', '|&', '|', 'background']),
  );
});

test('records control flow even when only the commands appear in the parts', () => {
  const split = splitBash(
    '(pwd) || if true; then for x in a; do case $x in a) pwd;; esac; done; fi',
  );
  assert.ok(split.type === 'parts');
  assert.deepEqual(
    split.constructs,
    new Set(['subshell', '||', 'if', 'loop', 'case']),
  );
});

test('records constructs inside definitions, coprocesses and substitutions', () => {
  const split = splitBash(
    'f() { pwd; }; coproc NAME { cat <(f) "$( (( n++ )) )"; }',
  );
  assert.ok(split.type === 'parts');
  assert.deepEqual(
    split.constructs,
    new Set([
      'sequence',
      'function',
      'group',
      'coproc',
      'process-substitution',
      'command-substitution',
      'double-paren',
    ]),
  );
});

test('accepts an extended pattern on the right of a conditional match', () => {
  assert.equal(splitBash('[[ x == @(x|y) ]] && pwd').type, 'parts');
});

test('rejects the whole call on a syntax error inside a substitution', () => {
  assert.equal(splitBash('pwd; echo "$(ls |)"').type, 'error');
});

for (const source of [
  `for x in '$(pwd)'; do echo "\${x@P}"; done`,
  `read x <<< '$(pwd)'; echo "\${x@P}"`,
  `printf -v x '$(pwd)'; [[ \${x@P} ]]`,
  `set -- '$(pwd)'; echo "\${1@P}"`,
]) {
  test(`rejects prompt expansion of values supplied by ${source}`, () => {
    assert.deepEqual(splitBash(source), {type: 'error'});
  });
}

test('here-strings expand parameters but not filename or brace patterns', () => {
  const source = 'cat <<< *.txt <<< {a,b} <<< $dir/*.txt';
  const expected = parts(
    cmd(
      'cat',
      redirect('<<<', '*.txt'),
      redirect('<<<', '{a,b}'),
      redirect('<<<', dyn('$dir/*.txt', 'parameter')),
    ),
  );
  const verdict = compareWithCase(
    probe({id: 'here-strings', source, expected}),
    {type: 'returned', split: splitBash(source)},
  );
  assert.deepEqual(verdict, {type: 'pass', via: 'match'});
});

test('keeps substitutions in group redirects outside the group in source order', () => {
  const source = '{ cat; } > "$(echo log)" <<END | head\n$(pwd)\nEND';
  const expected = parts(
    construct(
      'group',
      [cmd('cat')],
      redirect('>', dyn('"$(echo log)"', 'command-substitution')),
      redirect('<<', dyn('$(pwd)\n', 'command-substitution')),
    ),
    cmd('echo', 'log'),
    cmd('head'),
    cmd('pwd'),
  );
  const verdict = compareWithCase(
    probe({id: 'group-redirects', source, expected}),
    {type: 'returned', split: splitBash(source)},
  );
  assert.deepEqual(verdict, {type: 'pass', via: 'match'});
});

test('orders heredoc commands after the pipeline and keeps function redirects on the definition', () => {
  const source = 'f() { cat <<END | head\n$(pwd)\nEND\n} > log';
  const expected = parts(
    construct(
      'function',
      [
        cmd('cat', redirect('<<', dyn('$(pwd)\n', 'command-substitution'))),
        cmd('head'),
        cmd('pwd'),
      ],
      redirect('>', 'log'),
    ),
  );
  const verdict = compareWithCase(
    probe({id: 'function-heredoc', source, expected}),
    {
      type: 'returned',
      split: splitBash(source),
    },
  );
  assert.deepEqual(verdict, {type: 'pass', via: 'match'});
});

for (const chain of ['!'.repeat(300), '2**'.repeat(300)]) {
  const expression = `${chain}$(pwd)`;
  for (const source of [
    `echo $(( ${expression} ))`,
    `(( ${expression} ))`,
    `echo $[ ${expression} ]`,
  ]) {
    test(`rejects truncated arithmetic in ${source.slice(0, 15)}…`, () => {
      assert.deepEqual(splitBash(source), {type: 'error'});
    });
  }
}

test('reports the nesting limit instead of returning a partial split', async (t) => {
  const run = timedSplitter(t);
  const substitutions = `${'echo $('.repeat(2_000)}pwd${')'.repeat(2_000)}`;
  const parentheses = `${'('.repeat(5_000)}pwd${')'.repeat(5_000)}`;
  assert.equal((await run('2,000 substitutions', substitutions)).type, 'error');
  assert.equal((await run('5,000 parentheses', parentheses)).type, 'error');
});

test('keeps all 5,000 commands in a long list', async (t) => {
  const run = timedSplitter(t);
  const expected = parts(
    ...Array.from({length: 4_999}, () => cmd('ls')),
    cmd('pwd'),
  );
  const source = `${'ls; '.repeat(4_999)}pwd`;
  const verdict = compareWithCase(probe({id: 'long-list', source, expected}), {
    type: 'returned',
    split: await run('long-list', source),
  });
  if (verdict.type === 'fail') assert.fail(verdict.reason.type);
  assert.equal(verdict.via, 'match');
});
