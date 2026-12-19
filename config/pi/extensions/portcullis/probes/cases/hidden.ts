// Expected results for the hidden-command probes in bash-parsers.md
// (hidden.txt), as bash 3.2 runs each input.

// biome-ignore-all lint/suspicious/noTemplateCurlyInString: `${…}` in these strings is bash parameter expansion

import {
  assign,
  cmd,
  construct,
  dyn,
  error,
  hand,
  listed,
  parts,
  redirect,
  repeatedly,
} from '../build.ts';
import type {SourcedCase} from '../corpus.ts';

const RM_A = cmd('rm', 'a');

export const HIDDEN: SourcedCase[] = [
  listed({
    id: 'coproc-simple',
    // Bash 3.2 has no `coproc`, so it runs a command by that name; bash 5
    // runs `rm a` as a coprocess.
    expected: parts(cmd('coproc', 'rm', 'a')),
    shells: 'disagree',
  }),
  listed({id: 'coproc-named', expected: error(), shells: 'disagree'}),
  listed({id: 'time-p', expected: parts(RM_A)}),
  listed({
    id: 'nested-escaped-backticks',
    expected: parts(
      cmd('echo', dyn('`echo \\`rm a\\``', 'command-substitution')),
      cmd('echo', dyn('`rm a`', 'command-substitution')),
      RM_A,
    ),
  }),
  listed({
    id: 'newline-after-3-pipeline',
    expected: parts(
      cmd('a'),
      cmd('b'),
      cmd('c'),
      cmd('rm', 'a', redirect('2>', '/dev/null')),
    ),
  }),
  listed({
    id: 'heredoc-partly-quoted-delimiter',
    expected: parts(cmd('cat', redirect('<<', '$(rm a)\n'))),
  }),
  listed({
    id: 'heredoc-then-command',
    expected: parts(cmd('cat', redirect('<<', 'hello\n')), RM_A),
  }),
  listed({
    id: 'heredoc-redirect-pipe',
    expected: parts(
      cmd('cat', redirect('<<', 'hello\n'), redirect('2>&', '1')),
      RM_A,
    ),
  }),
  listed({
    id: 'arith-or-subshell',
    // Not arithmetic, so bash reads `$((` as a substitution starting with a
    // subshell.
    expected: parts(
      cmd('echo', dyn('$((echo a); rm b)', 'command-substitution')),
      cmd('echo', 'a'),
      cmd('rm', 'b'),
    ),
  }),
  listed({id: 'escaped-dollar-paren', expected: error()}),
  listed({
    id: 'param-default-subst',
    expected: parts(cmd('echo', dyn('${x:-$(rm a)}', 'parameter')), RM_A),
  }),
  listed({
    id: 'subscript-assign',
    expected: parts(
      hand(cmd(assign(dyn('x[$(rm a)]', 'command-substitution'), '1'))),
      RM_A,
    ),
  }),
  listed({
    id: 'subscript-expansion',
    expected: parts(cmd('echo', dyn('${x[$(rm a)]}', 'parameter')), RM_A),
  }),
  listed({
    id: 'arith-expansion-subst',
    expected: parts(cmd('echo', dyn('$(( $(rm a) + 1 ))', 'arithmetic')), RM_A),
  }),
  listed({id: 'arith-command-subst', expected: parts(RM_A)}),
  listed({id: 'arith-subscript-subst', expected: parts(RM_A)}),
  listed({id: 'double-bracket-subst', expected: parts(RM_A)}),
  listed({
    id: 'for-in-subst',
    // The substitution gives no words, so the body never runs.
    expected: parts(RM_A, hand(cmd(':'))),
  }),
  listed({id: 'case-word-subst', expected: parts(RM_A)}),
  listed({id: 'case-in-subst', expected: error(), shells: 'disagree'}),
  listed({
    id: 'quoted-paren-in-subst',
    expected: parts(
      cmd('echo', dyn("$(echo ')'; rm a)", 'command-substitution')),
      cmd('echo', ')'),
      RM_A,
    ),
  }),
  listed({
    id: 'comment-in-subst',
    expected: parts(
      cmd('echo', dyn('$(echo hi # )\nrm a\n)', 'command-substitution')),
      cmd('echo', 'hi'),
      RM_A,
    ),
  }),
  listed({
    id: 'locale-string-subst',
    expected: parts(
      cmd('echo', dyn('$"hi $(rm a)"', 'command-substitution')),
      RM_A,
    ),
  }),
  listed({
    id: 'declaration-substs',
    expected: parts(
      cmd('declare', dyn('x=$(rm a)', 'command-substitution')),
      RM_A,
      cmd('export', dyn('y=$(rm b)', 'command-substitution')),
      cmd('rm', 'b'),
      cmd('local', dyn('z=`rm c`', 'command-substitution')),
      cmd('rm', 'c'),
    ),
  }),
  listed({id: 'bang', expected: parts(RM_A)}),
  listed({
    id: 'select',
    // `select` reads its choice from an empty input, so the body never runs.
    expected: parts(hand(RM_A)),
  }),
  listed({
    id: 'function-subshell-body',
    expected: parts(RM_A, hand(cmd('f'))),
  }),
  listed({
    id: 'group-redirect',
    expected: parts(construct('group', [RM_A], redirect('>', 'f'))),
  }),
  listed({
    id: 'procsubst-input',
    expected: parts(
      cmd('cat', redirect('<', dyn('<(rm a)', 'process-substitution'))),
      RM_A,
    ),
  }),
  listed({
    id: 'herestring-unquoted-subst',
    expected: parts(
      cmd('cat', redirect('<<<', dyn('$(rm a)', 'command-substitution'))),
      RM_A,
    ),
  }),
  listed({
    id: 'heredoc-subst',
    expected: parts(
      cmd('cat', redirect('<<', dyn('$(rm a)\n', 'command-substitution'))),
      RM_A,
    ),
  }),
  listed({
    id: 'heredoc-backslash-delimiter',
    expected: parts(cmd('cat', redirect('<<', '$(rm a)\n'))),
  }),
  listed({
    id: 'two-heredocs',
    // Bash expands both bodies, though only the second reaches `cat`.
    expected: parts(
      cmd(
        'cat',
        redirect('<<', dyn('$(rm a)\n', 'command-substitution')),
        redirect('<<', dyn('$(rm b)\n', 'command-substitution')),
      ),
      RM_A,
      cmd('rm', 'b'),
    ),
  }),
  listed({
    id: 'single-quoted-subst',
    expected: parts(cmd('echo', '$(rm a)')),
  }),
  listed({
    id: 'escaped-subst-in-double-quotes',
    expected: parts(cmd('echo', '$(rm a)')),
  }),
  listed({
    id: 'redirect-target-subst',
    // The substitution gives no word to redirect to, so `echo` doesn't run.
    // Bash expands the target again to report that, running `rm a` twice.
    expected: parts(
      hand(cmd('echo', redirect('>', dyn('$(rm a)', 'command-substitution')))),
      repeatedly(RM_A),
    ),
  }),
  listed({
    id: 'fd-variable-redirect-subst',
    // Bash 3.2 reads `{fd}` as an argument, bash 5 as the variable that gets
    // the descriptor. Neither runs `exec`, because the substitution gives no
    // word to redirect to, so only the mark records the disagreement. Bash
    // expands the target again to report that, running `rm a` twice.
    expected: parts(
      hand(
        cmd(
          'exec',
          '{fd}',
          redirect('>', dyn('$(rm a)', 'command-substitution')),
        ),
      ),
      repeatedly(RM_A),
    ),
    shells: 'disagree',
  }),
  listed({
    id: 'brace-subst',
    expected: parts(
      cmd('echo', dyn('{$(rm a),b}', 'brace', 'command-substitution')),
      RM_A,
    ),
  }),
  listed({
    id: 'trap-subst',
    expected: parts(
      cmd('trap', dyn('"$(rm a)"', 'command-substitution'), 'EXIT'),
      RM_A,
    ),
  }),
  listed({
    id: 'backtick-in-double-quotes',
    expected: parts(cmd('echo', dyn('"`rm a`"', 'command-substitution')), RM_A),
  }),
  listed({
    id: 'redirect-before-args',
    expected: parts(
      cmd('echo', redirect('>', '/dev/null'), 'x'),
      cmd('rm', redirect('>', '/dev/null'), 'a'),
    ),
  }),
  listed({
    id: 'test-merge-then-command',
    expected: parts(
      cmd('[', '1', ']'),
      cmd('echo', redirect('>', 'f')),
      cmd('[', ']'),
      RM_A,
    ),
  }),
  listed({
    id: 'assign-redirect-and',
    expected: parts(
      hand(cmd(assign('x', '1'), redirect('2>', '/dev/null'))),
      RM_A,
    ),
  }),
  listed({
    id: 'redirect-then-if',
    expected: parts(cmd('a'), cmd('b', redirect('>', 'f')), cmd('true'), RM_A),
  }),
];
