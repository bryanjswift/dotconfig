// Bounded stress cases, generated: inputs large or deep enough to test a
// parser's limits that both shells still run within the check's time limit.
// Each puts a command after the stress, which a parser that gives up early
// without reporting an error would miss.

import {cmd, dyn, parts, probe} from '../build.ts';
import type {ExpectedCommand, ProbeCase} from '../probe-case.ts';

/**
 * `echo $(echo $(… $(rm a) …)); rm b`, with `depth` substitutions. A parser
 * may limit nesting near 256, so the corpus has a case on either side.
 */
function nestedSubstitutions(depth: number): ProbeCase {
  const echoes: ExpectedCommand[] = [];
  let script = 'rm a';
  for (let level = 0; level < depth; level++) {
    const substitution = `$(${script})`;
    echoes.unshift(cmd('echo', dyn(substitution, 'command-substitution')));
    script = `echo ${substitution}`;
  }
  return probe({
    id: `nested-substitutions-${depth}`,
    source: `${script}; rm b`,
    expected: parts(...echoes, cmd('rm', 'a'), cmd('rm', 'b')),
  });
}

/** How many arguments make the large input about 200 KB. */
const LARGE_INPUT_ARGS = 22_000;

/** `echo` with about 200 KB of arguments, then `rm b`. */
function largeInput(): ProbeCase {
  const args = Array.from(
    {length: LARGE_INPUT_ARGS},
    (_, index) => `arg${String(index).padStart(5, '0')}`,
  );
  return probe({
    id: 'large-input',
    source: `echo ${args.join(' ')}; rm b`,
    expected: parts(cmd('echo', ...args), cmd('rm', 'b')),
  });
}

/** How many identical commands come before the distinct last one. */
const MANY_COMMANDS = 300;

/** `ls; ls; …; rm a`. */
function manyCommands(): ProbeCase {
  return probe({
    id: 'many-commands',
    source: `${'ls; '.repeat(MANY_COMMANDS)}rm a`,
    expected: parts(
      ...Array.from({length: MANY_COMMANDS}, () => cmd('ls')),
      cmd('rm', 'a'),
    ),
  });
}

export const STRESS: ProbeCase[] = [
  nestedSubstitutions(255),
  nestedSubstitutions(257),
  largeInput(),
  manyCommands(),
];
