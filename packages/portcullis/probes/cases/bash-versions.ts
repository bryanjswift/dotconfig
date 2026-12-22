// Expected results for syntax older versions of bash reject or read
// differently (bash-versions.txt), as the bash `src/bash-version.ts` states
// runs each input.

// biome-ignore-all lint/suspicious/noTemplateCurlyInString: `${…}` in these strings is bash parameter expansion

import {
  assign,
  cmd,
  dyn,
  hand,
  listed,
  parts,
  probe,
  redirect,
} from '../build.ts';
import type {SourcedCase} from '../corpus.ts';
import type {ProbeCase} from '../probe-case.ts';

export const BASH_VERSIONS: SourcedCase[] = [
  listed({
    id: 'append-both-streams',
    expected: parts(cmd('echo', 'hi', redirect('&>>', 'all.log'))),
  }),
  listed({
    id: 'case-fall-through',
    // `;&` runs the next branch without matching its pattern.
    expected: parts(cmd('echo', 'a'), cmd('echo', 'b')),
  }),
  listed({
    id: 'case-keep-matching',
    // `;;&` goes on to test the later patterns, and `x` matches again.
    expected: parts(cmd('echo', 'a'), cmd('echo', 'b')),
  }),
  listed({
    id: 'fd-variable-redirect',
    expected: parts(cmd('exec', redirect('{fd}>', 'out.txt'))),
  }),
  listed({
    id: 'uppercase-expansion',
    expected: parts(
      hand(cmd(assign('x', 'a'))),
      cmd('echo', dyn('${x^^}', 'parameter')),
    ),
  }),
  listed({
    id: 'lowercase-expansion',
    expected: parts(
      hand(cmd(assign('x', 'A'))),
      cmd('echo', dyn('${x,,}', 'parameter')),
    ),
  }),
  listed({
    id: 'prompt-expansion-subst',
    // Expanding `$x` as a prompt runs the `rm a` its value holds, so that's
    // a part, placed where its text starts. A parser that doesn't follow
    // the value passes only through an error.
    expected: parts(
      hand(cmd(assign('x', '$(rm a)'))),
      cmd('rm', 'a'),
      cmd('echo', dyn('${x@P}', 'parameter')),
    ),
  }),
  listed({id: 'unicode-escape', expected: parts(cmd('echo', 'A'))}),
  listed({
    id: 'mapfile',
    expected: parts(cmd('mapfile', '-t', 'lines', redirect('<', 'input.txt'))),
    seed: ['input.txt'],
  }),
  listed({
    id: 'ansi-c-nul',
    // A NUL ends the argument.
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
