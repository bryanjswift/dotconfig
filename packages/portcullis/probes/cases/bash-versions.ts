// Expected results for syntax bash 3.2 and bash 5 read differently
// (bash-versions.txt), as bash 3.2 runs each input. A parser follows bash 5,
// so the cases where the two disagree pass only through an error.

// biome-ignore-all lint/suspicious/noTemplateCurlyInString: `${…}` in these strings is bash parameter expansion

import {
  assign,
  cmd,
  dyn,
  error,
  hand,
  listed,
  parts,
  probe,
  redirect,
} from '../build.ts';
import type {SourcedCase} from '../corpus.ts';
import type {ProbeCase} from '../probe-case.ts';

export const BASH_VERSIONS: SourcedCase[] = [
  listed({id: 'append-both-streams', expected: error(), shells: 'disagree'}),
  listed({id: 'case-fall-through', expected: error(), shells: 'disagree'}),
  listed({id: 'case-keep-matching', expected: error(), shells: 'disagree'}),
  listed({
    id: 'fd-variable-redirect',
    // Bash 3.2 reads `{fd}` as an argument; bash 5 stores the descriptor it
    // opens in `fd`.
    expected: parts(cmd('exec', '{fd}', redirect('>', 'out.txt'))),
    shells: 'disagree',
  }),
  listed({
    id: 'uppercase-expansion',
    // Bash 3.2 has no `^^` and fails before `echo` runs.
    expected: parts(
      hand(cmd(assign('x', 'a'))),
      hand(cmd('echo', dyn('${x^^}', 'parameter'))),
    ),
    shells: 'disagree',
  }),
  listed({
    id: 'lowercase-expansion',
    // Bash 3.2 has no `,,` and fails before `echo` runs.
    expected: parts(
      hand(cmd(assign('x', 'A'))),
      hand(cmd('echo', dyn('${x,,}', 'parameter'))),
    ),
    shells: 'disagree',
  }),
  listed({
    id: 'prompt-expansion-subst',
    // Bash 3.2 has no `@P` and fails before `echo` runs; bash 5 expands
    // `$x` as a prompt, which runs `rm a`.
    expected: parts(
      hand(cmd(assign('x', '$(rm a)'))),
      hand(cmd('echo', dyn('${x@P}', 'parameter'))),
    ),
    shells: 'disagree',
  }),
  listed({
    id: 'unicode-escape',
    // Bash 3.2 keeps `\u0041` as it is; bash 5 gives `A`.
    expected: parts(cmd('echo', '\\u0041')),
    shells: 'disagree',
  }),
  listed({
    id: 'mapfile',
    // Bash 3.2 has no `mapfile` builtin, but both shells split the command
    // the same way, so they agree.
    expected: parts(cmd('mapfile', '-t', 'lines', redirect('<', 'input.txt'))),
    seed: ['input.txt'],
  }),
  listed({
    id: 'ansi-c-nul',
    // A NUL ends the argument in both shells.
    expected: parts(cmd('printf', '%s', 'a')),
  }),
];

/** Inputs with Windows line endings, which a text file can't hold reliably. */
export const BASH_VERSIONS_CONTROL: ProbeCase[] = [
  probe({
    id: 'crlf-line-endings',
    // Bash ends commands at the newline and keeps each carriage return in
    // the last word.
    source: 'echo a\r\nrm b\r\n',
    expected: parts(cmd('echo', 'a\r'), cmd('rm', 'b\r')),
  }),
];
