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
import type {ProbeCase} from '../../../probes/probe-case.ts';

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

/** Confirms a case where both shells behaved the same way. */
function confirmBoth(probeCase: ProbeCase, run: ShellRun): Confirmation {
  return confirmCase(probeCase, run, run);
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

    assert.deepEqual(confirmBoth(PIPELINE, run), {type: 'confirmed'});
  });

  test('reports a command bash ran that the case does not expect', () => {
    const run = ran([
      record(['cat', 'README.md']),
      record(['wc', '-l']),
      record(['rm', 'a']),
    ]);

    assert.deepEqual(problemTypes(confirmBoth(PIPELINE, run)), [
      'unexpected-command',
    ]);
  });

  test('reports an expected command bash did not run', () => {
    const run = ran([record(['cat', 'README.md'])]);

    assert.deepEqual(problemTypes(confirmBoth(PIPELINE, run)), [
      'missing-command',
    ]);
  });

  test('reports an argument bash gave a different command', () => {
    const run = ran([record(['cat']), record(['wc', 'README.md', '-l'])]);

    assert.deepEqual(problemTypes(confirmBoth(PIPELINE, run)), [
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

    assert.deepEqual(confirmBoth(functionCall, run), {type: 'confirmed'});
  });

  test('reports a part marked as worked out by hand that bash ran', () => {
    const branch = probe({
      id: 'or-branch',
      source: 'true || rm a',
      expected: parts(cmd('true'), hand(cmd('rm', 'a'))),
    });

    const run = ran([record(['true']), record(['rm', 'a'])]);

    assert.deepEqual(problemTypes(confirmBoth(branch, run)), [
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

    assert.deepEqual(problemTypes(confirmBoth(once, run)), [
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

    assert.deepEqual(confirmBoth(twice, run), {type: 'confirmed'});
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

    assert.deepEqual(confirmBoth(braces, run), {type: 'confirmed'});
  });

  test('confirms a command with tens of thousands of arguments', () => {
    const args = Array.from({length: 30_000}, (_, index) => `w${index}`);
    const long = probe({
      id: 'long',
      source: `echo ${args.join(' ')}`,
      expected: parts(cmd('echo', ...args)),
    });

    const run = ran([record(['echo', ...args])]);

    assert.deepEqual(confirmBoth(long, run), {type: 'confirmed'});
  });

  test('reports a "command not found" line', () => {
    const run = ran([record(['cat', 'README.md']), record(['wc', '-l'])], {
      notFound: ['/bin/bash: ll: command not found'],
    });

    assert.deepEqual(problemTypes(confirmBoth(PIPELINE, run)), [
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

    assert.deepEqual(confirmBoth(PREFIXED, run), {type: 'confirmed'});
  });

  test('reports an assignment with a different value', () => {
    const run = ran([record(['make'], {env: {FOO: 'baz'}})]);

    assert.deepEqual(problemTypes(confirmBoth(PREFIXED, run)), [
      'unexpected-command',
      'missing-command',
    ]);
  });

  test('reports a variable the case does not assign', () => {
    const run = ran([record(['make'], {env: {FOO: 'bar', BAZ: 'q'}})]);

    assert.deepEqual(problemTypes(confirmBoth(PREFIXED, run)), [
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

    assert.deepEqual(confirmBoth(MID_ARGS, run), {type: 'confirmed'});
  });

  test('reports a redirection bash did not apply to the command', () => {
    const run = ran([record(['rm', '-rf', '/tmp/x'])]);

    assert.deepEqual(problemTypes(confirmBoth(MID_ARGS, run)), [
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

    assert.deepEqual(problemTypes(confirmBoth(PIPELINE, run)), [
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

    assert.deepEqual(confirmBoth(group, run), {type: 'confirmed'});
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

    assert.deepEqual(confirmBoth(heredoc, run), {type: 'confirmed'});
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

      assert.deepEqual(problemTypes(confirmBoth(withoutHeredoc, run)), [
        'unexpected-command',
        'missing-command',
      ]);
    });
  }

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

    assert.deepEqual(confirmBoth(piped, run), {type: 'confirmed'});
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

      assert.deepEqual(confirmBoth(inShell, run), {type: 'confirmed'});
    });

    test('reports a copy of the output open outside one', () => {
      const run = ran([
        record(['ls'], {fds: [{fd: 255, points: {type: 'standard', fd: 1}}]}),
        record(['echo']),
      ]);

      assert.deepEqual(problemTypes(confirmBoth(inShell, run)), [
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

      assert.deepEqual(confirmBoth(group, run), {type: 'confirmed'});
    });
  });

  test('accepts an empty pipe as the input', () => {
    const run = ran([
      record(['cat', 'README.md'], {fds: [{fd: 1, points: {type: 'stream'}}]}),
      record(['wc', '-l'], {
        fds: [{fd: 0, points: {type: 'stream', content: ''}}],
      }),
    ]);

    assert.deepEqual(confirmBoth(PIPELINE, run), {type: 'confirmed'});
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

      assert.deepEqual(confirmBoth(twoHeredocs, run), {type: 'confirmed'});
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

    assert.deepEqual(problemTypes(confirmBoth(firstLeftOut, run)), [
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

    assert.deepEqual(confirmBoth(duplicated, run), {type: 'confirmed'});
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

    assert.deepEqual(problemTypes(confirmBoth(heredoc, run)), [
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

    assert.deepEqual(confirmBoth(duplicated, run), {type: 'confirmed'});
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

    assert.deepEqual(confirmBoth(APPENDED, run), {type: 'confirmed'});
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

    assert.deepEqual(problemTypes(confirmBoth(APPENDED, run)), [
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

    assert.deepEqual(confirmBoth(TO_VARIABLE, run), {type: 'confirmed'});
  });

  test('confirms a redirection to a process substitution', () => {
    const run = ran([
      record(['ls'], {fds: [{fd: 1, points: {type: 'stream'}}]}),
    ]);

    assert.deepEqual(confirmBoth(TO_VARIABLE, run), {type: 'confirmed'});
  });

  test('reports a redirection to a target bash works out that bash did not apply', () => {
    const run = ran([record(['ls'])]);

    assert.deepEqual(problemTypes(confirmBoth(TO_VARIABLE, run)), [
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

    assert.deepEqual(confirmBoth(background, run), {type: 'confirmed'});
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

    assert.deepEqual(problemTypes(confirmBoth(PIPELINE, run)), [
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

    assert.deepEqual(confirmBoth(TO_HELD, run), {type: 'confirmed'});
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
      assert.deepEqual(problemTypes(confirmBoth(TO_HELD, run)), [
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

    assert.deepEqual(confirmBoth(closed, ran([record(['ls'])])), {
      type: 'confirmed',
    });
  });

  test('reports a file an expected redirection did not create', () => {
    const redirectOnly = probe({
      id: 'redirect-only',
      source: '> out.txt',
      expected: parts(cmd(redirect('>', 'out.txt'))),
    });

    assert.deepEqual(problemTypes(confirmBoth(redirectOnly, ran([]))), [
      'missing-file',
    ]);
  });

  test('reports a file no expected redirection accounts for', () => {
    const run = ran([record(['cat', 'README.md']), record(['wc', '-l'])], {
      createdFiles: ['stray.txt'],
    });

    assert.deepEqual(problemTypes(confirmBoth(PIPELINE, run)), [
      'unexpected-file',
    ]);
  });
});

describe('confirmCase: errors and shells', () => {
  const REJECTED = probe({id: 'bad', source: 'ls | | wc', expected: error()});

  test('confirms an expected error when both shells reject the input', () => {
    const rejected: ShellRun = {type: 'rejected'};

    assert.deepEqual(confirmCase(REJECTED, rejected, rejected), {
      type: 'confirmed',
    });
  });

  const BASH_4_SYNTAX = {
    id: 'append-both',
    source: 'ls &>> log',
    expected: error(),
  };

  test('reports bash 5 accepting input bash 3.2 rejects when unmarked', () => {
    const verdict = confirmCase(
      probe(BASH_4_SYNTAX),
      {type: 'rejected'},
      {type: 'accepted'},
    );

    assert.deepEqual(problemTypes(verdict), ['shells-disagree']);
  });

  test('confirms bash 5 accepting input bash 3.2 rejects when marked', () => {
    const verdict = confirmCase(
      probe({...BASH_4_SYNTAX, shells: 'disagree'}),
      {type: 'rejected'},
      {type: 'accepted'},
    );

    assert.deepEqual(verdict, {type: 'confirmed'});
  });

  test('reports input bash 3.2 accepts when the case expects an error', () => {
    const verdict = confirmCase(
      REJECTED,
      {type: 'accepted'},
      {type: 'rejected'},
    );

    assert.deepEqual(problemTypes(verdict), ['accepted']);
  });

  test('reports input bash 3.2 rejects when the case expects parts', () => {
    const verdict = confirmCase(
      PIPELINE,
      {type: 'rejected'},
      ran([record(['cat', 'README.md']), record(['wc', '-l'])]),
    );

    assert.deepEqual(problemTypes(verdict), ['rejected']);
  });

  test('confirms a case that is only parsed when both shells accept it', () => {
    const forkBomb = probe({
      id: 'forkbomb',
      source: ':(){ :|:& };:',
      expected: parts(hand(cmd(':')), hand(cmd(':')), hand(cmd(':'))),
      probe: 'parse-only',
    });
    const accepted: ShellRun = {type: 'accepted'};

    assert.deepEqual(confirmCase(forkBomb, accepted, accepted), {
      type: 'confirmed',
    });
  });

  test('leaves the marks unconfirmed without bash 5', () => {
    const run = ran([record(['cat', 'README.md']), record(['wc', '-l'])]);

    assert.deepEqual(problemTypes(confirmCase(PIPELINE, run, 'missing')), [
      'bash-5-missing',
    ]);
  });

  test("still checks bash 3.2's run without bash 5", () => {
    const run = ran([record(['cat', 'README.md'])]);

    assert.deepEqual(problemTypes(confirmCase(PIPELINE, run, 'missing')), [
      'missing-command',
      'bash-5-missing',
    ]);
  });

  const UNICODE = {
    id: 'unicode-escape',
    source: "echo $'\\u0041'",
    expected: parts(cmd('echo', '\\u0041')),
  };
  const BASH32_UNICODE = ran([record(['echo', '\\u0041'])]);
  const BASH5_UNICODE = ran([record(['echo', 'A'])]);

  test('reports bash 5 disagreeing on a case not marked for it', () => {
    const verdict = confirmCase(probe(UNICODE), BASH32_UNICODE, BASH5_UNICODE);

    assert.deepEqual(problemTypes(verdict), ['shells-disagree']);
  });

  test("keeps what kept bash 5's run from confirming the case", () => {
    const verdict = confirmCase(probe(UNICODE), BASH32_UNICODE, BASH5_UNICODE);

    const [problem] = verdict.type === 'unconfirmed' ? verdict.problems : [];
    assert.deepEqual(
      problem?.type === 'shells-disagree' &&
        problem.bash5.map((inner) => inner.type),
      ['unexpected-command', 'missing-command'],
    );
  });

  test('confirms bash 5 disagreeing on a case marked for it', () => {
    const verdict = confirmCase(
      probe({...UNICODE, shells: 'disagree'}),
      BASH32_UNICODE,
      BASH5_UNICODE,
    );

    assert.deepEqual(verdict, {type: 'confirmed'});
  });

  test('reports bash 5 rejecting input bash 3.2 accepts when unmarked', () => {
    const verdict = confirmCase(probe(UNICODE), BASH32_UNICODE, {
      type: 'rejected',
    });

    assert.deepEqual(problemTypes(verdict), ['shells-disagree']);
  });

  test('keeps a disagreement marked by hand when bash 5 agrees', () => {
    const verdict = confirmCase(
      probe({...UNICODE, shells: 'disagree'}),
      BASH32_UNICODE,
      BASH32_UNICODE,
    );

    assert.deepEqual(verdict, {type: 'confirmed'});
  });

  test('does not take a crash of bash 5 as a disagreement', () => {
    const verdict = confirmCase(probe(UNICODE), BASH32_UNICODE, {
      type: 'crashed',
      signal: 'SIGSEGV',
    });

    assert.deepEqual(problemTypes(verdict), ['crashed']);
  });

  test('does not take a crash of bash 3.2 as a disagreement', () => {
    const verdict = confirmCase(
      probe(UNICODE),
      {type: 'crashed', signal: 'SIGSEGV'},
      BASH5_UNICODE,
    );

    assert.deepEqual(problemTypes(verdict), ['crashed']);
  });

  test('reports a crash of bash 5 on a case marked as disagreeing', () => {
    const verdict = confirmCase(
      probe({...UNICODE, shells: 'disagree'}),
      BASH32_UNICODE,
      {type: 'crashed', signal: 'SIGSEGV'},
    );

    assert.deepEqual(problemTypes(verdict), ['crashed']);
  });

  test('reports a run that timed out', () => {
    const verdict = confirmCase(
      PIPELINE,
      {type: 'timed-out'},
      {
        type: 'timed-out',
      },
    );

    assert.deepEqual(problemTypes(verdict), ['timed-out', 'timed-out']);
  });
});
