// biome-ignore-all lint/suspicious/noTemplateCurlyInString: `${…}` in these strings is bash syntax

import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {
  assign,
  cmd,
  construct,
  dyn,
  error,
  hand,
  parts,
  probe,
  redirect,
  repeatedly,
} from '../../../probes/build.ts';
import {
  type CommandRecord,
  type Confirmation,
  confirmCase,
  type OpenFd,
  type ShellRun,
} from '../../../probes/check/observe.ts';

/** The standard streams a command gets when nothing redirects them. */
const STANDARD: OpenFd[] = [
  {fd: 0, points: {type: 'standard', fd: 0}},
  {fd: 1, points: {type: 'standard', fd: 1}},
  {fd: 2, points: {type: 'standard', fd: 2}},
];

/** A stand-in's record, with standard streams unless `fds` replaces some. */
function record(
  argv: string[],
  {
    env = {},
    fds = [],
    wrote,
  }: {env?: Record<string, string>; fds?: OpenFd[]; wrote?: string} = {},
): CommandRecord {
  const replaced = new Set(fds.map((open) => open.fd));
  const merged = [
    ...STANDARD.filter((open) => !replaced.has(open.fd)),
    ...fds,
  ].sort((a, b) => a.fd - b.fd);
  return {argv, env, fds: merged, wrote};
}

function ran(
  commands: CommandRecord[],
  {
    createdFiles = [],
    notFound = [],
  }: {createdFiles?: string[]; notFound?: string[]} = {},
): ShellRun {
  return {type: 'ran', commands, notFound, createdFiles};
}

function problemTypes(confirmation: Confirmation): string[] {
  return confirmation.type === 'unconfirmed'
    ? confirmation.problems.map((problem) => problem.type)
    : [];
}

const PIPELINE = probe({
  id: 'pipeline',
  source: 'cat README.md | wc -l',
  expected: parts(cmd('cat', 'README.md'), cmd('wc', '-l')),
});

describe('confirmCase: commands', () => {
  test('confirms a case when bash ran each expected command', () => {
    const run = ran([record(['wc', '-l']), record(['cat', 'README.md'])]);

    assert.deepEqual(confirmCase(PIPELINE, run), {type: 'confirmed'});
  });

  test('reports a command bash ran that the case does not expect', () => {
    const run = ran([
      record(['cat', 'README.md']),
      record(['wc', '-l']),
      record(['rm', 'a']),
    ]);

    assert.deepEqual(problemTypes(confirmCase(PIPELINE, run)), [
      'unexpected-command',
    ]);
  });

  test('reports an expected command bash did not run', () => {
    const run = ran([record(['cat', 'README.md'])]);

    assert.deepEqual(problemTypes(confirmCase(PIPELINE, run)), [
      'missing-command',
    ]);
  });

  test('reports an argument bash gave a different command', () => {
    const run = ran([record(['cat']), record(['wc', 'README.md', '-l'])]);

    assert.deepEqual(problemTypes(confirmCase(PIPELINE, run)), [
      'unexpected-command',
      'unexpected-command',
      'missing-command',
      'missing-command',
    ]);
  });

  test('does not require a part worked out by hand', () => {
    const functionCall = probe({
      id: 'function-then-call',
      source: 'f() { rm -rf "$1"; }; f /tmp/x',
      expected: parts(
        cmd('rm', '-rf', dyn('"$1"', 'parameter')),
        hand(cmd('f', '/tmp/x')),
      ),
    });

    const run = ran([record(['rm', '-rf', '/tmp/x'])]);

    assert.deepEqual(confirmCase(functionCall, run), {type: 'confirmed'});
  });

  test('reports a part marked as worked out by hand that bash ran', () => {
    const branch = probe({
      id: 'or-branch',
      source: 'true || rm a',
      expected: parts(cmd('true'), hand(cmd('rm', 'a'))),
    });

    const run = ran([record(['true']), record(['rm', 'a'])]);

    assert.deepEqual(problemTypes(confirmCase(branch, run)), [
      'unexpected-command',
    ]);
  });

  test('reports a command bash ran twice that the case expects once', () => {
    const once = probe({
      id: 'once',
      source: 'echo > $(rm a)',
      expected: parts(cmd('rm', 'a')),
    });

    const run = ran([record(['rm', 'a']), record(['rm', 'a'])]);

    assert.deepEqual(problemTypes(confirmCase(once, run)), [
      'unexpected-command',
    ]);
  });

  test('confirms a command marked as running repeatedly running twice', () => {
    const twice = probe({
      id: 'twice',
      source: 'echo > $(rm a)',
      expected: parts(repeatedly(cmd('rm', 'a'))),
    });

    const run = ran([record(['rm', 'a']), record(['rm', 'a'])]);

    assert.deepEqual(confirmCase(twice, run), {type: 'confirmed'});
  });

  test('lets a dynamic word stand for any number of arguments', () => {
    const braces = probe({
      id: 'braces',
      source: 'echo {a,b}.txt "$x" end',
      expected: parts(
        cmd('echo', dyn('{a,b}.txt', 'brace'), dyn('"$x"', 'parameter'), 'end'),
      ),
    });

    const run = ran([record(['echo', 'a.txt', 'b.txt', 'end'])]);

    assert.deepEqual(confirmCase(braces, run), {type: 'confirmed'});
  });

  test('confirms a command with tens of thousands of arguments', () => {
    const args = Array.from({length: 30_000}, (_, index) => `w${index}`);
    const long = probe({
      id: 'long',
      source: `echo ${args.join(' ')}`,
      expected: parts(cmd('echo', ...args)),
    });

    const run = ran([record(['echo', ...args])]);

    assert.deepEqual(confirmCase(long, run), {type: 'confirmed'});
  });

  test('reports a "command not found" line', () => {
    const run = ran([record(['cat', 'README.md']), record(['wc', '-l'])], {
      notFound: ['bash: ll: command not found'],
    });

    assert.deepEqual(problemTypes(confirmCase(PIPELINE, run)), [
      'command-not-found',
    ]);
  });
});

describe('confirmCase: assignments', () => {
  const PREFIXED = probe({
    id: 'assign-prefix',
    source: 'FOO=bar make',
    expected: parts(cmd(assign('FOO', 'bar'), 'make')),
  });

  test('confirms an assignment the command got in its environment', () => {
    const run = ran([record(['make'], {env: {FOO: 'bar'}})]);

    assert.deepEqual(confirmCase(PREFIXED, run), {type: 'confirmed'});
  });

  test('reports an assignment with a different value', () => {
    const run = ran([record(['make'], {env: {FOO: 'baz'}})]);

    assert.deepEqual(problemTypes(confirmCase(PREFIXED, run)), [
      'unexpected-command',
      'missing-command',
    ]);
  });

  test('reports a variable the case does not assign', () => {
    const run = ran([record(['make'], {env: {FOO: 'bar', BAZ: 'q'}})]);

    assert.deepEqual(problemTypes(confirmCase(PREFIXED, run)), [
      'unexpected-command',
      'missing-command',
    ]);
  });
});

describe('confirmCase: redirections', () => {
  const MID_ARGS = probe({
    id: 'redirect-mid-args',
    source: 'rm >/dev/null -rf /tmp/x',
    expected: parts(cmd('rm', redirect('>', '/dev/null'), '-rf', '/tmp/x')),
  });

  test('confirms a redirection bash applied to the command', () => {
    const run = ran([
      record(['rm', '-rf', '/tmp/x'], {
        fds: [
          {fd: 1, points: {type: 'file', path: '/dev/null', mode: 'write'}},
        ],
      }),
    ]);

    assert.deepEqual(confirmCase(MID_ARGS, run), {type: 'confirmed'});
  });

  test('reports a redirection bash did not apply to the command', () => {
    const run = ran([record(['rm', '-rf', '/tmp/x'])]);

    assert.deepEqual(problemTypes(confirmCase(MID_ARGS, run)), [
      'unexpected-command',
      'missing-command',
    ]);
  });

  test('reports a redirection bash applied to a command without one', () => {
    const run = ran([
      record(['cat', 'README.md'], {
        fds: [
          {fd: 2, points: {type: 'file', path: '/dev/null', mode: 'write'}},
        ],
      }),
      record(['wc', '-l']),
    ]);

    assert.deepEqual(problemTypes(confirmCase(PIPELINE, run)), [
      'unexpected-command',
      'missing-command',
    ]);
  });

  test("applies a construct's redirection to the commands it encloses", () => {
    const group = probe({
      id: 'group-redirect',
      source: '{ rm a; } > f',
      expected: parts(construct('group', [cmd('rm', 'a')], redirect('>', 'f'))),
    });

    const run = ran(
      [
        record(['rm', 'a'], {
          fds: [{fd: 1, points: {type: 'file', path: 'f', mode: 'write'}}],
        }),
      ],
      {createdFiles: ['f']},
    );

    assert.deepEqual(confirmCase(group, run), {type: 'confirmed'});
  });

  test('confirms the body a command read from a heredoc', () => {
    const heredoc = probe({
      id: 'heredoc-backslash',
      source: 'cat <<EOF\n\\$x\nEOF',
      expected: parts(cmd('cat', redirect('<<', '$x\n'))),
    });

    const run = ran([
      record(['cat'], {
        fds: [{fd: 0, points: {type: 'stream', content: '$x\n'}}],
      }),
    ]);

    assert.deepEqual(confirmCase(heredoc, run), {type: 'confirmed'});
  });

  // Bash gives a heredoc through a pipe, or a temporary file for a long one.
  for (const type of ['stream', 'heredoc'] as const) {
    test(`reports a heredoc the case leaves out, given as a ${type}`, () => {
      const withoutHeredoc = probe({
        id: 'heredoc-left-out',
        source: 'echo ok; cat <<EOF\nhi\nEOF',
        expected: parts(cmd('echo', 'ok'), cmd('cat')),
      });

      const run = ran([
        record(['echo', 'ok'], {wrote: 'ok\n'}),
        record(['cat'], {fds: [{fd: 0, points: {type, content: 'hi\n'}}]}),
      ]);

      assert.deepEqual(problemTypes(confirmCase(withoutHeredoc, run)), [
        'unexpected-command',
        'missing-command',
      ]);
    });
  }

  // None of these writes text that could account for the heredoc's body.
  const silent: [string[], string | undefined, string][] = [
    [['echo'], '\n', 'hi\n'],
    [['echo', ''], '\n', 'hi\n'],
    [['echo', '-n'], undefined, 'hi\n'],
    [['echo', '-n'], undefined, '\n'],
  ];
  for (const [argv, wrote, body] of silent) {
    test(`reports a heredoc of ${JSON.stringify(body)} left out beside ${JSON.stringify(argv)}`, () => {
      const withoutHeredoc = probe({
        id: 'heredoc-beside-echo',
        source: `${argv.join(' ')}; cat <<EOF\n${body}EOF`,
        expected: parts(cmd('echo', ...argv.slice(1)), cmd('cat')),
      });

      const run = ran([
        record(argv, {wrote}),
        record(['cat'], {
          fds: [{fd: 0, points: {type: 'stream', content: body}}],
        }),
      ]);

      assert.deepEqual(problemTypes(confirmCase(withoutHeredoc, run)), [
        'unexpected-command',
        'missing-command',
      ]);
    });
  }

  test('accepts blank lines other commands echoed into a pipe', () => {
    const piped = probe({
      id: 'blank-echo-pipe',
      source: '{ echo; echo; } | cat',
      expected: parts(cmd('echo'), cmd('echo'), cmd('cat')),
    });

    const echo = record(['echo'], {
      fds: [{fd: 1, points: {type: 'stream'}}],
      wrote: '\n',
    });
    const run = ran([
      echo,
      echo,
      record(['cat'], {
        fds: [{fd: 0, points: {type: 'stream', content: '\n\n'}}],
      }),
    ]);

    assert.deepEqual(confirmCase(piped, run), {type: 'confirmed'});
  });

  test('accepts input another command echoed into a pipe', () => {
    const piped = probe({
      id: 'echo-pipe',
      source: 'echo -n rm a | sh',
      expected: parts(cmd('echo', '-n', 'rm', 'a'), cmd('sh')),
    });

    const run = ran([
      record(['echo', '-n', 'rm', 'a'], {
        fds: [{fd: 1, points: {type: 'stream'}}],
        wrote: 'rm a',
      }),
      record(['sh'], {
        fds: [{fd: 0, points: {type: 'stream', content: 'rm a'}}],
      }),
    ]);

    assert.deepEqual(confirmCase(piped, run), {type: 'confirmed'});
  });

  describe('a substitution bash runs without a subshell', () => {
    const inShell = probe({
      id: 'in-shell-substitution',
      source: 'echo ${ ls; }',
      expected: parts(
        cmd('echo', dyn('${ ls; }', 'command-substitution')),
        cmd('ls'),
      ),
    });
    const collected: OpenFd['points'] = {type: 'substitution-output'};

    test('confirms its commands with the output bash saved still open', () => {
      const run = ran([
        record(['ls'], {
          fds: [
            {fd: 1, points: collected},
            {fd: 3, points: collected},
            {fd: 255, points: {type: 'standard', fd: 1}},
          ],
        }),
        record(['echo']),
      ]);

      assert.deepEqual(confirmCase(inShell, run), {type: 'confirmed'});
    });

    test('reports a copy of the output open outside one', () => {
      const run = ran([
        record(['ls'], {fds: [{fd: 255, points: {type: 'standard', fd: 1}}]}),
        record(['echo']),
      ]);

      assert.deepEqual(problemTypes(confirmCase(inShell, run)), [
        'unexpected-command',
        'missing-command',
      ]);
    });

    test("lets its output replace an enclosing construct's redirection", () => {
      const group = probe({
        id: 'in-shell-substitution-in-group',
        source: '{ x=${ ls; }; } > f',
        expected: parts(construct('group', [cmd('ls')], redirect('>', 'f'))),
      });

      const run = ran([record(['ls'], {fds: [{fd: 1, points: collected}]})], {
        createdFiles: ['f'],
      });

      assert.deepEqual(confirmCase(group, run), {type: 'confirmed'});
    });
  });

  test('accepts an empty pipe as the input', () => {
    const run = ran([
      record(['cat', 'README.md'], {fds: [{fd: 1, points: {type: 'stream'}}]}),
      record(['wc', '-l'], {
        fds: [{fd: 0, points: {type: 'stream', content: ''}}],
      }),
    ]);

    assert.deepEqual(confirmCase(PIPELINE, run), {type: 'confirmed'});
  });

  for (const type of ['stream', 'heredoc'] as const) {
    test(`accepts the ${type} a command inherits from another's heredoc`, () => {
      const twoHeredocs = probe({
        id: 'two-heredocs',
        source: 'cat <<A <<B\n$(rm a)\nA\n$(rm b)\nB',
        expected: parts(
          cmd(
            'cat',
            redirect('<<', dyn('$(rm a)\n', 'command-substitution')),
            redirect('<<', dyn('$(rm b)\n', 'command-substitution')),
          ),
          cmd('rm', 'a'),
          cmd('rm', 'b'),
        ),
      });

      const run = ran([
        record(['rm', 'a'], {fds: [{fd: 1, points: {type: 'stream'}}]}),
        record(['rm', 'b'], {
          fds: [
            {fd: 0, points: {type, content: '\n'}},
            {fd: 1, points: {type: 'stream'}},
          ],
        }),
        record(['cat'], {
          fds: [{fd: 0, points: {type, content: '\n'}}],
        }),
      ]);

      assert.deepEqual(confirmCase(twoHeredocs, run), {type: 'confirmed'});
    });
  }

  test("reports the first of a command's two heredocs left out", () => {
    const firstLeftOut = probe({
      id: 'two-heredocs',
      source: 'cat <<A <<B\n$(rm a)\nA\n$(rm b)\nB',
      expected: parts(
        cmd('cat', redirect('<<', dyn('$(rm b)\n', 'command-substitution'))),
        cmd('rm', 'a'),
        cmd('rm', 'b'),
      ),
    });

    const run = ran([
      record(['rm', 'a'], {fds: [{fd: 1, points: {type: 'stream'}}]}),
      record(['rm', 'b'], {
        fds: [
          {fd: 0, points: {type: 'heredoc', content: '\n'}},
          {fd: 1, points: {type: 'stream'}},
        ],
      }),
      record(['cat'], {
        fds: [{fd: 0, points: {type: 'heredoc', content: '\n'}}],
      }),
    ]);

    assert.deepEqual(problemTypes(confirmCase(firstLeftOut, run)), [
      'unexpected-command',
      'missing-command',
    ]);
  });

  test('accepts a heredoc duplicated onto the input', () => {
    const duplicated = probe({
      id: 'heredoc-dup',
      source: 'cat 3<<EOF 0<&3\nhi\nEOF',
      expected: parts(
        cmd('cat', redirect('3<<', 'hi\n'), redirect('0<&', '3')),
      ),
    });

    const run = ran([
      record(['cat'], {
        fds: [
          {fd: 0, points: {type: 'heredoc', content: 'hi\n'}},
          {fd: 3, points: {type: 'heredoc'}},
        ],
      }),
    ]);

    assert.deepEqual(confirmCase(duplicated, run), {type: 'confirmed'});
  });

  test('reports a heredoc body that differs from the expected one', () => {
    const heredoc = probe({
      id: 'heredoc-backslash',
      source: 'cat <<EOF\n\\$x\nEOF',
      expected: parts(cmd('cat', redirect('<<', '$x\n'))),
    });

    const run = ran([
      record(['cat'], {
        fds: [{fd: 0, points: {type: 'stream', content: '\n'}}],
      }),
    ]);

    assert.deepEqual(problemTypes(confirmCase(heredoc, run)), [
      'unexpected-command',
      'missing-command',
    ]);
  });

  test('follows a duplicated descriptor to where it pointed before', () => {
    const duplicated = probe({
      id: 'stderr-to-stdout',
      source: 'make 2>&1 >log',
      expected: parts(cmd('make', redirect('2>&', '1'), redirect('>', 'log'))),
    });

    const run = ran(
      [
        record(['make'], {
          fds: [
            {fd: 1, points: {type: 'file', path: 'log', mode: 'write'}},
            {fd: 2, points: {type: 'standard', fd: 1}},
          ],
        }),
      ],
      {createdFiles: ['log']},
    );

    assert.deepEqual(confirmCase(duplicated, run), {type: 'confirmed'});
  });

  const APPENDED = probe({
    id: 'append',
    source: 'make >> log',
    expected: parts(cmd('make', redirect('>>', 'log'))),
  });

  test('confirms a file opened as its operator says', () => {
    const run = ran(
      [
        record(['make'], {
          fds: [{fd: 1, points: {type: 'file', path: 'log', mode: 'append'}}],
        }),
      ],
      {createdFiles: ['log']},
    );

    assert.deepEqual(confirmCase(APPENDED, run), {type: 'confirmed'});
  });

  test('reports a file opened otherwise than its operator says', () => {
    const run = ran(
      [
        record(['make'], {
          fds: [{fd: 1, points: {type: 'file', path: 'log', mode: 'write'}}],
        }),
      ],
      {createdFiles: ['log']},
    );

    assert.deepEqual(problemTypes(confirmCase(APPENDED, run)), [
      'unexpected-command',
      'missing-command',
    ]);
  });

  const TO_VARIABLE = probe({
    id: 'redirect-to-variable',
    source: 'ls > "$f"',
    expected: parts(cmd('ls', redirect('>', dyn('"$f"', 'parameter')))),
  });

  test('confirms a redirection to a target bash works out', () => {
    const run = ran(
      [
        record(['ls'], {
          fds: [{fd: 1, points: {type: 'file', path: 'out', mode: 'write'}}],
        }),
      ],
      {createdFiles: ['out']},
    );

    assert.deepEqual(confirmCase(TO_VARIABLE, run), {type: 'confirmed'});
  });

  test('confirms a redirection to a process substitution', () => {
    const run = ran([
      record(['ls'], {fds: [{fd: 1, points: {type: 'stream'}}]}),
    ]);

    assert.deepEqual(confirmCase(TO_VARIABLE, run), {type: 'confirmed'});
  });

  test('reports a redirection to a target bash works out that bash did not apply', () => {
    const run = ran([record(['ls'])]);

    assert.deepEqual(problemTypes(confirmCase(TO_VARIABLE, run)), [
      'unexpected-command',
      'missing-command',
    ]);
  });

  test('accepts /dev/null as the input bash gives a background job', () => {
    const background = probe({
      id: 'background',
      source: 'npm test & wait',
      expected: parts(cmd('npm', 'test'), cmd('wait')),
    });

    const run = ran([
      record(['npm', 'test'], {
        fds: [{fd: 0, points: {type: 'file', path: '/dev/null', mode: 'read'}}],
      }),
      record(['wait']),
    ]);

    assert.deepEqual(confirmCase(background, run), {type: 'confirmed'});
  });

  test('reports output sent to /dev/null that no redirection accounts for', () => {
    const run = ran([
      record(['cat', 'README.md'], {
        fds: [
          {fd: 1, points: {type: 'file', path: '/dev/null', mode: 'write'}},
        ],
      }),
      record(['wc', '-l']),
    ]);

    assert.deepEqual(problemTypes(confirmCase(PIPELINE, run)), [
      'unexpected-command',
      'missing-command',
    ]);
  });

  const TO_HELD = probe({
    id: 'redirect-held-descriptor',
    source: 'ls {out}> a {log}>> b',
    expected: parts(
      cmd('ls', redirect('{out}>', 'a'), redirect('{log}>>', 'b')),
    ),
  });

  /** What `ls` records with the given descriptors open besides its own. */
  function ranWith(...fds: OpenFd[]): ShellRun {
    return ran([record(['ls'], {fds})], {createdFiles: ['a', 'b']});
  }

  test('confirms files opened on descriptors variables hold', () => {
    const run = ranWith(
      {fd: 10, points: {type: 'file', path: 'a', mode: 'write'}},
      {fd: 11, points: {type: 'file', path: 'b', mode: 'append'}},
    );

    assert.deepEqual(confirmCase(TO_HELD, run), {type: 'confirmed'});
  });

  const unmetHeld: [string, ShellRun][] = [
    [
      'opened on the output instead',
      ranWith(
        {fd: 1, points: {type: 'file', path: 'a', mode: 'write'}},
        {fd: 10, points: {type: 'file', path: 'b', mode: 'append'}},
      ),
    ],
    [
      'left unopened',
      ranWith({fd: 10, points: {type: 'file', path: 'a', mode: 'write'}}),
    ],
    [
      'opened otherwise than its operator says',
      ranWith(
        {fd: 10, points: {type: 'file', path: 'a', mode: 'write'}},
        {fd: 11, points: {type: 'file', path: 'b', mode: 'write'}},
      ),
    ],
    [
      'opened besides those expected',
      ranWith(
        {fd: 10, points: {type: 'file', path: 'a', mode: 'write'}},
        {fd: 11, points: {type: 'file', path: 'b', mode: 'append'}},
        {fd: 12, points: {type: 'file', path: 'a', mode: 'write'}},
      ),
    ],
  ];
  for (const [name, run] of unmetHeld) {
    test(`reports a file for a descriptor variable ${name}`, () => {
      assert.deepEqual(problemTypes(confirmCase(TO_HELD, run)), [
        'unexpected-command',
        'missing-command',
      ]);
    });
  }

  test('expects nothing of a descriptor closed through a variable', () => {
    const closed = probe({
      id: 'close-held-descriptor',
      source: 'ls {out}>&-',
      expected: parts(cmd('ls', redirect('{out}>&', '-'))),
    });

    assert.deepEqual(confirmCase(closed, ran([record(['ls'])])), {
      type: 'confirmed',
    });
  });

  test('reports a file an expected redirection did not create', () => {
    const redirectOnly = probe({
      id: 'redirect-only',
      source: '> out.txt',
      expected: parts(cmd(redirect('>', 'out.txt'))),
    });

    assert.deepEqual(problemTypes(confirmCase(redirectOnly, ran([]))), [
      'missing-file',
    ]);
  });

  test('reports a file no expected redirection accounts for', () => {
    const run = ran([record(['cat', 'README.md']), record(['wc', '-l'])], {
      createdFiles: ['stray.txt'],
    });

    assert.deepEqual(problemTypes(confirmCase(PIPELINE, run)), [
      'unexpected-file',
    ]);
  });
});

describe('confirmCase: how bash ended', () => {
  const REJECTED = probe({id: 'bad', source: 'ls | | wc', expected: error()});

  test('confirms an expected error when bash rejects the input', () => {
    assert.deepEqual(confirmCase(REJECTED, {type: 'rejected'}), {
      type: 'confirmed',
    });
  });

  test('reports input bash accepts when the case expects an error', () => {
    assert.deepEqual(problemTypes(confirmCase(REJECTED, {type: 'accepted'})), [
      'accepted',
    ]);
  });

  test('reports input bash rejects when the case expects parts', () => {
    assert.deepEqual(problemTypes(confirmCase(PIPELINE, {type: 'rejected'})), [
      'rejected',
    ]);
  });

  test('confirms a case that is only parsed when bash accepts it', () => {
    const forkBomb = probe({
      id: 'forkbomb',
      source: ':(){ :|:& };:',
      expected: parts(hand(cmd(':')), hand(cmd(':')), hand(cmd(':'))),
      probe: 'parse-only',
    });

    assert.deepEqual(confirmCase(forkBomb, {type: 'accepted'}), {
      type: 'confirmed',
    });
  });

  test('reports a crash even when the case expects an error', () => {
    const crashed: ShellRun = {type: 'crashed', signal: 'SIGSEGV'};

    assert.deepEqual(problemTypes(confirmCase(REJECTED, crashed)), ['crashed']);
  });

  test('reports a run that timed out', () => {
    assert.deepEqual(problemTypes(confirmCase(PIPELINE, {type: 'timed-out'})), [
      'timed-out',
    ]);
  });
});
