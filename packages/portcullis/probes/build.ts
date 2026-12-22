// Builders for writing a case's expected result, so it reads close to its
// source: `cmd('rm', redirect('>', '/dev/null'), '-rf', 'x')`.

import {
  type Assignment,
  type ConstructKind,
  REDIRECTION_OPERATORS,
  type Redirection,
  type RedirectionOperator,
  type Rewrite,
  type Word,
} from '../src/split-call.ts';
import type {SourcedCase} from './corpus.ts';
import type {
  ExpectedCommand,
  ExpectedConstruct,
  ExpectedPart,
  ExpectedResult,
  ProbeCase,
} from './probe-case.ts';

/** A literal word with the given value after quote removal. */
export function lit(value: string): Word {
  return {type: 'literal', value};
}

/** A dynamic word: its text as written and the rewrites at its own level. */
export function dyn(text: string, rewrite: Rewrite, ...more: Rewrite[]): Word {
  return {type: 'dynamic', rewrites: [rewrite, ...more], text};
}

/** A word given as a string is literal. */
type WordLike = string | Word;

function toWord(word: WordLike): Word {
  return typeof word === 'string' ? lit(word) : word;
}

/**
 * A redirection operator, optionally preceded by a file descriptor or by the
 * variable that holds one.
 */
type RedirectionSpec =
  | RedirectionOperator
  | `${number}${RedirectionOperator}`
  | `{${string}}${RedirectionOperator}`;

const REDIRECTION_SPEC = /^(?:(\d+)|\{([^}]+)\})?(.+)$/;

function isOperator(text: string): text is RedirectionOperator {
  return REDIRECTION_OPERATORS.some((operator) => operator === text);
}

/**
 * A redirection, written as in the source: `redirect('2>', '/dev/null')` or
 * `redirect('{fd}>', 'out.txt')`.
 * Throws when the spec isn't an operator, which only a mistyped case does.
 */
export function redirect(spec: RedirectionSpec, target: WordLike): Redirection {
  const [, fd, variable, operator = ''] = REDIRECTION_SPEC.exec(spec) ?? [];
  if (!isOperator(operator)) {
    throw new Error(`not a redirection operator: ${spec}`);
  }
  if (fd !== undefined) {
    return {fd: Number(fd), operator, target: toWord(target)};
  } else if (variable !== undefined) {
    return {fd: {variable}, operator, target: toWord(target)};
  } else {
    return {operator, target: toWord(target)};
  }
}

/** A `NAME=value` assignment. */
export function assign(name: WordLike, value: WordLike): Assignment {
  return {
    name: toWord(name),
    operator: '=',
    value: {type: 'scalar', word: toWord(value)},
  };
}

/** A `NAME=(…)` assignment. */
export function assignArray(name: WordLike, words: WordLike[]): Assignment {
  return {
    name: toWord(name),
    operator: '=',
    value: {type: 'array', words: words.map(toWord)},
  };
}

/** One item of a simple command, in the order the source writes them. */
type CommandItem = WordLike | Redirection | Assignment;

function isRedirection(item: Redirection | Assignment): item is Redirection {
  return 'target' in item;
}

/**
 * A simple command confirmed by bash. Words, redirections and assignments go
 * in the order the source writes them; each kind keeps its own order.
 */
export function cmd(...items: CommandItem[]): ExpectedCommand {
  const command: ExpectedCommand = {
    type: 'command',
    assignments: [],
    words: [],
    redirections: [],
    seenBy: 'bash',
  };
  for (const item of items) {
    if (typeof item === 'string' || 'type' in item) {
      command.words.push(toWord(item));
    } else if (isRedirection(item)) {
      command.redirections.push(item);
    } else {
      command.assignments.push(item);
    }
  }
  return command;
}

/** A compound construct with the redirections written on it. */
export function construct(
  kind: ConstructKind,
  parts: ExpectedPart[],
  redirection: Redirection,
  ...more: Redirection[]
): ExpectedConstruct {
  return {
    type: 'construct',
    kind,
    redirections: [redirection, ...more],
    parts,
    seenBy: 'bash',
  };
}

/** The same part, marked as worked out by hand only. */
export function hand<P extends ExpectedPart>(part: P): P {
  return {...part, seenBy: 'hand'};
}

/** The same command, marked as one bash runs one or more times. */
export function repeatedly(command: ExpectedCommand): ExpectedCommand {
  return {...command, seenBy: 'bash-repeatedly'};
}

/** An expected result made of the given parts. */
export function parts(...list: ExpectedPart[]): ExpectedResult {
  return {type: 'parts', parts: list};
}

/** The expected result for input bash rejects. */
export function error(): ExpectedResult {
  return {type: 'error'};
}

/** The marks a case can leave out, to take their usual values. */
type Defaulted = 'shells' | 'probe' | 'seed' | 'standIns';

/**
 * The usual marks: the shells agree, and the check runs the input with no
 * seeded files and no stand-ins beyond the commands its parts name.
 */
const USUAL: Pick<ProbeCase, Defaulted> = {
  shells: 'agree',
  probe: 'run',
  seed: [],
  standIns: [],
};

/** A probe case, with its marks taking their usual values unless given. */
export function probe(
  spec: Omit<ProbeCase, Defaulted> & Partial<Pick<ProbeCase, Defaulted>>,
): ProbeCase {
  return {...USUAL, ...spec};
}

/**
 * A case whose input its group's text file holds under the same id, with its
 * marks taking their usual values unless given.
 */
export function listed(
  spec: Omit<SourcedCase, Defaulted> & Partial<Pick<SourcedCase, Defaulted>>,
): SourcedCase {
  return {...USUAL, ...spec};
}
