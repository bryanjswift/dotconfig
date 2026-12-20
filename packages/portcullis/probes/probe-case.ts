// A case in the probe corpus (SPEC.md S6.3): an input, the result splitting it
// must give, and the marks the check against bash reads. `compare.ts` decides
// whether a parser passes a case.

import {assertNever} from '@dotconfig/shared/assert-never';
import type {
  Part,
  RedirectedConstruct,
  SimpleCommand,
  SplitCall,
} from '../src/split-call.ts';

/** One probe: an input for a `bash` call and what splitting it must give. */
export type ProbeCase = {
  /** A name unique in the corpus, such as `heredoc-unquoted`. */
  id: string;
  /** The `bash` call's command, as pi would pass it to `/bin/bash -c`. */
  source: string;
  /** What splitting the source must give, with its parts' marks. */
  expected: ExpectedResult;
  /**
   * Whether bash 3.2, which pi runs commands with, and bash 5 disagree on the
   * input. Parsers follow bash 5, so where the two disagree a case passes only
   * through an error.
   */
  shells: 'agree' | 'disagree';
  /**
   * Whether the check against bash runs the input or only checks that bash
   * accepts it. `parse-only` is for input whose effects the check can't
   * contain, such as a fork bomb; every part of such a case is worked out by
   * hand.
   */
  probe: 'run' | 'parse-only';
  /**
   * Empty files the check creates in the working directory before running the
   * input, for the redirections that read them.
   */
  seed: string[];
  /**
   * Commands the input reaches only through a word bash works out at run
   * time, such as `vi` in `"${EDITOR:-vi}"`. No part names them, so the case
   * lists them for the check to give them stand-ins.
   */
  standIns: string[];
};

/**
 * A case's expected result: the split-call format, with each part marked by
 * who confirms it.
 */
export type ExpectedResult =
  | {
      type: 'parts';
      /** The parts in source order, each marked by who confirms it. */
      parts: ExpectedPart[];
    }
  | {type: 'error'};

/**
 * Who confirms a part. `bash` parts are checked against what bash runs.
 * `hand` parts are worked out by hand only, because bash doesn't run them or
 * the check can't see them run: commands in branches bash doesn't take, calls
 * to functions defined in the case, commands named by a path, and commands
 * written only as assignments.
 */
export type SeenBy = 'bash' | 'hand';

/** A part of an expected result, marked by who confirms it. */
export type ExpectedPart = ExpectedCommand | ExpectedConstruct;

/**
 * Who confirms a command. Bash confirms a `bash` command running once, and a
 * `bash-repeatedly` one running one or more times, as in a loop or a
 * redirection target bash expands again to report an error.
 */
export type CommandSeenBy = SeenBy | 'bash-repeatedly';

/** A simple command in an expected result. */
export type ExpectedCommand = SimpleCommand & {seenBy: CommandSeenBy};

/** A redirected construct in an expected result, with its parts marked too. */
export type ExpectedConstruct = Omit<RedirectedConstruct, 'parts'> & {
  /** Who confirms the construct's redirections. */
  seenBy: SeenBy;
  /** The parts the construct encloses, in source order, each marked. */
  parts: ExpectedPart[];
};

/** The split call a case expects, without its marks. */
export function expectedSplit(expected: ExpectedResult): SplitCall {
  switch (expected.type) {
    case 'error':
      return {type: 'error'};
    case 'parts':
      return {type: 'parts', parts: expected.parts.map(unmarked)};
    default:
      return assertNever(expected);
  }
}

/** A part of an expected result as the split-call format states it. */
function unmarked(part: ExpectedPart): Part {
  switch (part.type) {
    case 'command':
      return {
        type: 'command',
        assignments: part.assignments,
        words: part.words,
        redirections: part.redirections,
      };
    case 'construct':
      return {
        type: 'construct',
        kind: part.kind,
        redirections: part.redirections,
        parts: part.parts.map(unmarked),
      };
    default:
      return assertNever(part);
  }
}
