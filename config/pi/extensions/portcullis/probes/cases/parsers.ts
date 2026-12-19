// Expected results for the corpus in bash-parsers.md (parsers.txt).

import {cmd, dyn, error, listed, parts, redirect} from '../build.ts';
import type {SourcedCase} from '../corpus.ts';

export const PARSERS: SourcedCase[] = [
  listed({id: 'git-status', expected: parts(cmd('git', 'status'))}),
  listed({
    id: 'rg-pipe',
    expected: parts(cmd('rg', '-n', 'foo', 'src'), cmd('head')),
  }),
  listed({
    id: 'heredoc-unquoted',
    expected: parts(
      cmd(
        'cat',
        redirect(
          '<<',
          dyn('hello $USER $(whoami)\n', 'parameter', 'command-substitution'),
        ),
        redirect('>', 'out.txt'),
      ),
      cmd('whoami'),
    ),
  }),
  listed({id: 'BAD-double-pipe', expected: error()}),
  listed({
    id: 'PROBE-redirect-mid-args',
    expected: parts(cmd('rm', redirect('>', '/dev/null'), '-rf', '/tmp/x')),
  }),
  listed({
    id: 'PROBE-heredoc-backslash-line',
    expected: parts(cmd('cat', redirect('<<', '$x\nmore\n'))),
  }),
];
