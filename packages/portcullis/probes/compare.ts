// Decides whether a parser passes a probe case (SPEC.md S6.3). The parser
// passes when its split call equals the case's expected result, or when it
// reports an error, which S6.2 turns into `unanalyzable`.

import {isDeepStrictEqual} from 'node:util';
import {assertNever} from '@dotconfig/shared/assert-never';
import type {
  AssignedValue,
  Assignment,
  Part,
  Redirection,
  SplitCall,
  Word,
} from '../src/split-call.ts';
import {expectedSplit, type ProbeCase} from './probe-case.ts';

/**
 * How a parser's run on a case's source ended. Running it, and stopping it
 * when it takes too long, is the caller's job.
 */
export type ParserOutcome =
  | {
      type: 'returned';
      /** What the parser returned: a split call, or an error it reported. */
      split: SplitCall;
    }
  | {
      type: 'threw';
      /** Whatever the parser threw, which needn't be an `Error`. */
      thrown: unknown;
    }
  | {type: 'timed-out'};

/** Whether a parser passes a case and, when it doesn't, why. */
export type Verdict =
  | {
      type: 'pass';
      /** `match` when the split call equals the expected result. */
      via: 'match' | 'error';
    }
  | {
      type: 'fail';
      /** Why the parser fails the case. */
      reason: FailReason;
    };

/** Why a parser fails a case. */
export type FailReason =
  | {
      type: 'threw';
      /** Whatever the parser threw, which needn't be an `Error`. */
      thrown: unknown;
    }
  | {type: 'timed-out'}
  | {
      /**
       * Bash 3.2 and 5 disagree on the input, so only an error passes, even a
       * split call equal to bash 3.2's.
       */
      type: 'shells-disagree';
    }
  | {
      /** Bash rejects the input, but the parser split it. */
      type: 'bash-rejects';
    }
  | {
      /** The parser's split call differs from the expected one. */
      type: 'differs';
      /** The expected result, without its marks. */
      expected: SplitCall;
      /** What the parser returned. */
      actual: SplitCall;
    };

/** Whether a parser's outcome on the case's source passes the case. */
export function compareWithCase(
  probeCase: ProbeCase,
  outcome: ParserOutcome,
): Verdict {
  switch (outcome.type) {
    case 'threw':
      return {type: 'fail', reason: {type: 'threw', thrown: outcome.thrown}};
    case 'timed-out':
      return {type: 'fail', reason: {type: 'timed-out'}};
    case 'returned':
      return compareSplit(probeCase, outcome.split);
    default:
      return assertNever(outcome);
  }
}

/** Whether a split call the parser returned passes the case. */
function compareSplit(probeCase: ProbeCase, actual: SplitCall): Verdict {
  if (actual.type === 'error') {
    return {type: 'pass', via: 'error'};
  }
  const expected = expectedSplit(probeCase.expected);
  if (probeCase.shells === 'disagree') {
    return {type: 'fail', reason: {type: 'shells-disagree'}};
  } else if (expected.type === 'error') {
    return {type: 'fail', reason: {type: 'bash-rejects'}};
  } else if (isDeepStrictEqual(canonical(expected), canonical(actual))) {
    return {type: 'pass', via: 'match'};
  } else {
    return {type: 'fail', reason: {type: 'differs', expected, actual}};
  }
}

/**
 * A split call with only the format's own fields, and each dynamic word's
 * rewrites sorted, so two calls that say the same thing compare equal.
 */
function canonical(split: SplitCall): SplitCall {
  switch (split.type) {
    case 'error':
      return {type: 'error'};
    case 'parts':
      return {type: 'parts', parts: split.parts.map(canonicalPart)};
    default:
      return assertNever(split);
  }
}

/** A part with only the format's fields, its words made canonical. */
function canonicalPart(part: Part): Part {
  switch (part.type) {
    case 'command':
      return {
        type: 'command',
        assignments: part.assignments.map(canonicalAssignment),
        words: part.words.map(canonicalWord),
        redirections: part.redirections.map(canonicalRedirection),
      };
    case 'construct': {
      const [first, ...rest] = part.redirections;
      return {
        type: 'construct',
        kind: part.kind,
        redirections: [
          canonicalRedirection(first),
          ...rest.map(canonicalRedirection),
        ],
        parts: part.parts.map(canonicalPart),
      };
    }
    default:
      return assertNever(part);
  }
}

/** An assignment with only the format's fields. */
function canonicalAssignment(assignment: Assignment): Assignment {
  return {
    name: canonicalWord(assignment.name),
    operator: assignment.operator,
    value: canonicalValue(assignment.value),
  };
}

/** An assigned value with only the format's fields. */
function canonicalValue(value: AssignedValue): AssignedValue {
  switch (value.type) {
    case 'scalar':
      return {type: 'scalar', word: canonicalWord(value.word)};
    case 'array':
      return {type: 'array', words: value.words.map(canonicalWord)};
    default:
      return assertNever(value);
  }
}

/**
 * A redirection with only the format's fields, leaving `fd` out when none is
 * written.
 */
function canonicalRedirection(redirection: Redirection): Redirection {
  const {fd, operator} = redirection;
  const target = canonicalWord(redirection.target);
  if (fd === undefined) {
    return {operator, target};
  } else if (typeof fd === 'number') {
    return {fd, operator, target};
  } else {
    return {fd: {variable: fd.variable}, operator, target};
  }
}

/**
 * A word with only the format's fields. A dynamic word's rewrites are sorted
 * and listed once each, so their order and repeats don't count.
 */
function canonicalWord(word: Word): Word {
  switch (word.type) {
    case 'literal':
      return {type: 'literal', value: word.value};
    case 'dynamic': {
      const [first, ...rest] = [...new Set(word.rewrites)].sort();
      return first === undefined
        ? {type: 'dynamic', rewrites: word.rewrites, text: word.text}
        : {type: 'dynamic', rewrites: [first, ...rest], text: word.text};
    }
    default:
      return assertNever(word);
  }
}
