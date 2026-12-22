// Decides whether what bash did with a case's input confirms the case's
// expected result (issue #123, "What the check against bash confirms").
// `run.ts` produces the observations; this module only judges them.

import {posix} from 'node:path';
import {assertNever} from '@dotconfig/shared/assert-never';
import type {
  Assignment,
  Redirection,
  RedirectionOperator,
  Word,
} from '../../src/split-call.ts';
import type {
  ExpectedCommand,
  ExpectedPart,
  ExpectedResult,
  ProbeCase,
} from '../probe-case.ts';

/** What one stand-in recorded about a command bash ran. */
export type CommandRecord = {
  /** The command's name followed by its arguments, as bash passed them. */
  argv: string[];
  /**
   * The environment variables the command got beyond the run's own, such as
   * those from a `NAME=value` prefix, by name.
   */
  env: Record<string, string>;
  /** The command's open file descriptors, in ascending order. */
  fds: OpenFd[];
  /** What its stand-in wrote to its output; absent when it wrote nothing. */
  wrote?: string;
};

/** An open file descriptor and what it points at. */
export type OpenFd = {
  /** The descriptor's number. */
  fd: number;
  /** What it points at. */
  points: FdTarget;
};

/** What an open file descriptor points at. */
export type FdTarget =
  | {
      type: 'file';
      /**
       * Relative to the working directory when the file is inside it,
       * otherwise absolute, such as `/dev/null`.
       */
      path: string;
      /** How the descriptor was opened. */
      mode: OpenMode;
    }
  | {
      /** One of the run's own standard streams, unchanged by the input. */
      type: 'standard';
      /** Which stream: standard input, output or error. */
      fd: 0 | 1 | 2;
    }
  | {
      /** A pipe, which bash 5 also uses for a short heredoc. */
      type: 'stream';
      /**
       * What the command could read from it. Recorded for descriptor 0 only;
       * absent elsewhere.
       */
      content?: string;
    }
  | {
      /** The temporary file bash 3.2 writes a heredoc or here-string to. */
      type: 'heredoc';
      /**
       * What the command could read from it. Recorded for descriptor 0 only;
       * absent elsewhere.
       */
      content?: string;
    }
  | {
      /**
       * The temporary file bash collects the output of a `${ …; }`
       * substitution in.
       */
      type: 'substitution-output';
    }
  | {type: 'other'};

/**
 * How a descriptor on a file was opened: for reading, writing from the
 * start, appending, or both reading and writing.
 */
export type OpenMode = 'read' | 'write' | 'append' | 'read-write';

/** What one shell did with a case's input. */
export type ShellRun =
  | {
      /** `bash -n` rejected the input. */
      type: 'rejected';
    }
  | {
      /** `bash -n` accepted the input, which the check didn't run. */
      type: 'accepted';
    }
  | {
      /** `bash -n` accepted the input, and the check ran it. */
      type: 'ran';
      /** What each command bash ran recorded, in the order of the records. */
      commands: CommandRecord[];
      /** Each "command not found" line bash wrote. */
      notFound: string[];
      /** Files the run left in the working directory, relative to it. */
      createdFiles: string[];
    }
  | {
      type: 'crashed';
      /** The signal that ended bash, such as `SIGSEGV`. */
      signal: string;
    }
  | {type: 'timed-out'};

/** Every shell the check runs probes with, in the order it runs them. */
export const SHELLS = ['bash 3.2', 'bash 5'] as const;

/** Which shell an observation came from. */
export type Shell = (typeof SHELLS)[number];

/** Whether bash confirms a case, and what stops it when it doesn't. */
export type Confirmation =
  | {type: 'confirmed'}
  | {type: 'unconfirmed'; problems: [Problem, ...Problem[]]};

/** One reason bash doesn't confirm a case. */
export type Problem =
  | {
      /** The case expects an error, but bash accepted the input. */
      type: 'accepted';
      /** The shell that accepted it. */
      shell: Shell;
    }
  | {
      /** The case expects parts, but bash rejected the input. */
      type: 'rejected';
      /** The shell that rejected it. */
      shell: Shell;
    }
  | {
      type: 'crashed';
      /** The shell that crashed. */
      shell: Shell;
      /** The signal that ended it, such as `SIGSEGV`. */
      signal: string;
    }
  | {
      type: 'timed-out';
      /** The shell that didn't finish in time. */
      shell: Shell;
    }
  | {
      /** Bash ran a command no part confirmed by bash accounts for. */
      type: 'unexpected-command';
      /** The shell that ran it. */
      shell: Shell;
      /** What the command's stand-in or builtin override recorded. */
      command: CommandRecord;
    }
  | {
      /** A part confirmed by bash matches no command bash ran. */
      type: 'missing-command';
      /** The shell whose run lacks it. */
      shell: Shell;
      /** The part's position in the expected result, such as `[2]` or `[0].parts[1]`. */
      path: string;
    }
  | {
      /** Bash looked up a command it couldn't find. */
      type: 'command-not-found';
      /** The shell that looked it up. */
      shell: Shell;
      /** Bash's message, as it wrote it. */
      line: string;
    }
  | {
      /** Bash left a file no redirection of a part it runs creates. */
      type: 'unexpected-file';
      /** The shell whose run left it. */
      shell: Shell;
      /** The file, relative to the working directory. */
      path: string;
    }
  | {
      /** A redirection of a part bash runs should have created a file. */
      type: 'missing-file';
      /** The shell whose run lacks it. */
      shell: Shell;
      /** The file, relative to the working directory. */
      path: string;
    }
  | {
      /** Bash 5 disagrees with the expected result, but the case isn't marked. */
      type: 'shells-disagree';
      /** What keeps bash 5's run from confirming the expected result. */
      bash5: [Problem, ...Problem[]];
    }
  | {
      /** Bash 5 isn't installed, so the case's marks can't be confirmed. */
      type: 'bash-5-missing';
    };

/**
 * Whether bash 3.2's run confirms a case's expected result, and bash 5's run
 * its mark for whether the two shells disagree.
 */
export function confirmCase(
  probeCase: ProbeCase,
  bash32: ShellRun,
  bash5: ShellRun | 'missing',
): Confirmation {
  const problems = runProblems(probeCase, bash32, 'bash 3.2');
  if (bash5 === 'missing') {
    problems.push({type: 'bash-5-missing'});
  } else if (bash5.type === 'crashed' || bash5.type === 'timed-out') {
    problems.push(...runProblems(probeCase, bash5, 'bash 5'));
  } else if (problems.length === 0 && probeCase.shells === 'agree') {
    // Bash 3.2 confirms the expected result, so bash 5 doing something the
    // expected result doesn't allow is a disagreement. Bash 5 isn't compared
    // with bash 3.2's run, so differences the expected result can't show,
    // such as how often a repeated command runs, need no mark (decided on
    // issue #123).
    const [first, ...rest] = runProblems(probeCase, bash5, 'bash 5');
    if (first !== undefined) {
      problems.push({type: 'shells-disagree', bash5: [first, ...rest]});
    }
  }
  const [first, ...rest] = problems;
  return first === undefined
    ? {type: 'confirmed'}
    : {type: 'unconfirmed', problems: [first, ...rest]};
}

/** What keeps one shell's run from confirming a case's expected result. */
function runProblems(
  probeCase: ProbeCase,
  run: ShellRun,
  shell: Shell,
): Problem[] {
  const {expected} = probeCase;
  switch (run.type) {
    case 'crashed':
      return [{type: 'crashed', shell, signal: run.signal}];
    case 'timed-out':
      return [{type: 'timed-out', shell}];
    case 'rejected':
      return expected.type === 'error' ? [] : [{type: 'rejected', shell}];
    case 'accepted':
      if (expected.type === 'error') {
        return [{type: 'accepted', shell}];
      } else if (probeCase.probe === 'parse-only') {
        return [];
      } else {
        // A case the check should have run, but nothing was observed.
        return runMismatches(probeCase, expected, emptyRun(), shell);
      }
    case 'ran':
      return expected.type === 'error'
        ? [{type: 'accepted', shell}]
        : runMismatches(probeCase, expected, run, shell);
    default:
      return assertNever(run);
  }
}

/** A run in which bash ran nothing and created no files. */
function emptyRun(): ShellRun & {type: 'ran'} {
  return {type: 'ran', commands: [], notFound: [], createdFiles: []};
}

/**
 * A command bash should run, with the redirections of the constructs that
 * enclose it, outermost first.
 */
type ConfirmableCommand = {
  /** The command as the case expects it. */
  command: ExpectedCommand;
  /** The redirections of the constructs around it, outermost first. */
  enclosing: Redirection[];
  /** Where the part sits in the expected result, for reports. */
  path: string;
  /**
   * Whether another command in the case has more than one heredoc or
   * here-string on its input. While bash expands a later one's body, it
   * leaves the earlier one as the input of the commands that expansion runs.
   */
  mayInheritHeredoc: boolean;
};

/** How a run differs from the parts a case expects. */
function runMismatches(
  probeCase: ProbeCase,
  expected: ExpectedResult & {type: 'parts'},
  run: ShellRun & {type: 'ran'},
  shell: Shell,
): Problem[] {
  const confirmable = confirmableCommands(expected.parts, [], '').map(
    (entry, index, all) => ({
      ...entry,
      mayInheritHeredoc: all.some(
        (other, otherIndex) =>
          otherIndex !== index &&
          other.command.redirections.filter(isHeredocInput).length > 1,
      ),
    }),
  );
  const writers = run.commands.filter(({wrote}) => wrote !== undefined);
  const recordMatches = matchCommands(confirmable, run.commands, writers);
  const matchedParts = new Set(recordMatches);
  const repeating = confirmable.filter(
    ({command}) => command.seenBy === 'bash-repeatedly',
  );
  const problems: Problem[] = [];
  run.commands.forEach((command, index) => {
    const accounted =
      recordMatches[index] !== undefined ||
      repeating.some((expected) => fits(expected, command, writers));
    if (!accounted) {
      problems.push({type: 'unexpected-command', shell, command});
    }
  });
  confirmable.forEach(({path}, index) => {
    if (!matchedParts.has(index)) {
      problems.push({type: 'missing-command', shell, path});
    }
  });
  for (const line of run.notFound) {
    problems.push({type: 'command-not-found', shell, line});
  }
  problems.push(...fileProblems(probeCase, expected.parts, run, shell));
  return problems;
}

/**
 * The commands bash should run, wherever the expected result nests them. A
 * command with no words runs no program, so only the files its redirections
 * create confirm it.
 */
function confirmableCommands(
  parts: ExpectedPart[],
  enclosing: Redirection[],
  prefix: string,
): Omit<ConfirmableCommand, 'mayInheritHeredoc'>[] {
  return parts.flatMap(
    (part, index): Omit<ConfirmableCommand, 'mayInheritHeredoc'>[] => {
      const path = `${prefix}[${index}]`;
      switch (part.type) {
        case 'command':
          return part.seenBy !== 'hand' && part.words.length > 0
            ? [{command: part, enclosing, path}]
            : [];
        case 'construct':
          return confirmableCommands(
            part.parts,
            [...enclosing, ...part.redirections],
            `${path}.parts`,
          );
        default:
          return assertNever(part);
      }
    },
  );
}

/**
 * Pairs each record with a different expected command it fits, pairing as many
 * as possible, so each command bash confirms accounts for one run of it.
 * `writers` are the run's records of commands that wrote something. Returns,
 * for each record, the index of its command, or `undefined` when none is left
 * for it.
 */
function matchCommands(
  confirmable: ConfirmableCommand[],
  records: CommandRecord[],
  writers: CommandRecord[],
): (number | undefined)[] {
  const fitting = confirmable.map((expected) =>
    records.flatMap((record, index) =>
      fits(expected, record, writers) ? [index] : [],
    ),
  );
  const recordMatches: (number | undefined)[] = records.map(() => undefined);

  // Kuhn's augmenting paths. Trying free records first keeps a corpus of
  // many identical commands close to linear.
  const assign = (part: number, visited: Set<number>): boolean => {
    const candidates = fitting[part] ?? [];
    const free = candidates.find(
      (index) => !visited.has(index) && recordMatches[index] === undefined,
    );
    if (free !== undefined) {
      visited.add(free);
      recordMatches[free] = part;
      return true;
    }
    for (const index of candidates) {
      if (visited.has(index)) {
        continue;
      }
      visited.add(index);
      const holder = recordMatches[index];
      if (holder === undefined || assign(holder, visited)) {
        recordMatches[index] = part;
        return true;
      }
    }
    return false;
  };
  confirmable.forEach((_, part) => {
    assign(part, new Set());
  });
  return recordMatches;
}

/**
 * Whether a record could be what bash ran for an expected command, given the
 * run's records of commands that wrote something.
 */
function fits(
  expected: ConfirmableCommand,
  record: CommandRecord,
  writers: CommandRecord[],
): boolean {
  const {command, enclosing, mayInheritHeredoc} = expected;
  return (
    wordsFit(command.words, record.argv) &&
    environmentFits(command.assignments, record.env) &&
    descriptorsFit(
      enclosing,
      command.redirections,
      record.fds,
      (input) =>
        mayInheritHeredoc ||
        !holdsHeredoc(
          input,
          writers.filter((writer) => writer !== record),
        ),
    )
  );
}

/**
 * Whether an input no redirection accounts for holds a heredoc or
 * here-string. Bash gives one through a pipe, or a temporary file for a long
 * one. A pipe that holds text no stand-in wrote holds a heredoc.
 */
function holdsHeredoc(input: FdTarget, writers: CommandRecord[]): boolean {
  switch (input.type) {
    case 'heredoc':
      return true;
    case 'stream': {
      const {content = ''} = input;
      return (
        content !== '' &&
        !writers.some(({wrote = ''}) => mayHoldOutput(content, wrote))
      );
    }
    default:
      return false;
  }
}

/**
 * Whether a pipe's content could include what a command wrote. Nearly any
 * text contains blank output, such as a bare `echo`'s newline, so that
 * accounts only for content that's all blank.
 */
function mayHoldOutput(content: string, output: string): boolean {
  return output.trim() === ''
    ? output !== '' && content.trim() === ''
    : content.includes(output);
}

/** Whether a redirection gives the input a heredoc or here-string. */
function isHeredocInput({fd, operator}: Redirection): boolean {
  return (
    (operator === '<<' || operator === '<<-' || operator === '<<<') &&
    (fd ?? 0) === 0
  );
}

/**
 * Whether bash could have produced `argv` from the words: literal words in
 * place, and each dynamic word standing for any number of arguments.
 */
function wordsFit(words: Word[], argv: string[]): boolean {
  // The numbers of arguments the words so far can account for, ascending.
  // Literal words keep the list short, so a command with many arguments
  // costs time in proportion to them.
  let reachable = [0];
  for (const word of words) {
    const [first] = reachable;
    if (first === undefined) {
      return false;
    } else if (word.type === 'literal') {
      reachable = reachable
        .filter((count) => argv[count] === word.value)
        .map((count) => count + 1);
    } else {
      reachable = Array.from(
        {length: argv.length - first + 1},
        (_, offset) => first + offset,
      );
    }
  }
  return reachable.includes(argv.length);
}

/**
 * Whether the command's extra environment is what its assignments give it.
 * Arrays and subscripted names aren't exported, so they aren't checked; a
 * name bash works out at run time accounts for any variable.
 */
function environmentFits(
  assignments: Assignment[],
  env: Record<string, string>,
): boolean {
  const exported = new Map<string, Word>();
  let dynamicName = false;
  for (const {name, value} of assignments) {
    if (name.type === 'dynamic') {
      dynamicName = true;
    } else if (value.type === 'scalar' && !name.value.includes('[')) {
      exported.set(name.value, value.word);
    }
  }
  for (const [name, word] of exported) {
    const actual = env[name];
    if (actual === undefined) {
      return false;
    } else if (word.type === 'literal' && word.value !== actual) {
      return false;
    }
  }
  return dynamicName || Object.keys(env).every((name) => exported.has(name));
}

/** Where the redirections leave a file descriptor. */
type Wanted =
  | {
      type: 'file';
      /** The file, as `workingPath` gives it. */
      path: string;
      /** How the redirection opens it. */
      mode: OpenMode;
    }
  | {type: 'closed'}
  | {
      type: 'stream';
      /** What the command reads from it; absent when bash works it out. */
      content?: string;
    }
  | {
      /**
       * Somewhere bash works out at run time: open, and no longer on the
       * standard stream it started as.
       */
      type: 'moved';
    }
  | {
      /** Wherever the descriptor pointed before any redirection. */
      type: 'as-before';
      /** The descriptor whose starting place is wanted. */
      fd: number;
    };

/**
 * Whether the command's open descriptors are what its redirections, after
 * those of the constructs enclosing it, leave. Descriptors no redirection
 * touches must still be the run's own streams or pipes, and `inputFits`
 * decides whether the command may have what an untouched input holds.
 */
function descriptorsFit(
  enclosing: Redirection[],
  own: Redirection[],
  fds: OpenFd[],
  inputFits: (input: FdTarget) => boolean,
): boolean {
  const descriptors: Descriptors = {table: new Map(), allocated: []};
  for (const redirection of enclosing) {
    applyRedirection(descriptors, redirection, true);
  }
  for (const redirection of own) {
    applyRedirection(descriptors, redirection, false);
  }
  const {table, allocated} = descriptors;
  const observed = new Map(fds.map(({fd, points}) => [fd, points]));
  for (const [fd, {wanted, fromConstruct}] of table) {
    const points = observed.get(fd);
    // A pipe inside the construct, or a substitution's output, replaces
    // the construct's redirection of the standard input or output.
    const replacedByPipe =
      fromConstruct &&
      fd <= 1 &&
      (points?.type === 'stream' || points?.type === 'substitution-output');
    if (!wantedMet(wanted, fd, points) && !replacedByPipe) {
      return false;
    }
  }
  // Bash takes the lowest free descriptor each time, so the first ones the
  // table doesn't explain are those it allocated, in order.
  const allocatedFds = fds
    .filter(({fd}) => fd >= FIRST_ALLOCATED_FD && !table.has(fd))
    .slice(0, allocated.length);
  if (
    !allocated.every((wanted, index) => {
      const open = allocatedFds[index];
      return open !== undefined && wantedMet(wanted, open.fd, open.points);
    })
  ) {
    return false;
  }
  return fds.every(
    (open) =>
      table.has(open.fd) ||
      allocatedFds.includes(open) ||
      isSavedOutput(open, fds) ||
      (isUntouched(open.fd, open.points) &&
        (open.fd !== 0 || inputFits(open.points))),
  );
}

/**
 * Whether a descriptor is the copy of the run's output bash keeps while a
 * `${ …; }` substitution runs in the same shell. The commands inside inherit
 * the copy as well as the file that collects their output.
 */
function isSavedOutput({fd, points}: OpenFd, fds: OpenFd[]): boolean {
  return (
    fd >= FIRST_ALLOCATED_FD &&
    points.type === 'standard' &&
    points.fd === 1 &&
    fds.some((open) => open.points.type === 'substitution-output')
  );
}

/** The lowest descriptor bash allocates for a redirection such as `{fd}>`. */
const FIRST_ALLOCATED_FD = 10;

/** Where redirections leave the descriptors they touch. */
type Descriptors = {
  /** Each descriptor a redirection names by number or by default. */
  table: Map<number, {wanted: Wanted; fromConstruct: boolean}>;
  /** The descriptors bash allocated for variables, in the order it did. */
  allocated: Wanted[];
};

/**
 * The descriptor a redirection acts on: a number, or `allocated` for a new
 * one bash picks and stores in a variable.
 */
type EffectFd = number | 'allocated';

/**
 * What a redirection does, as bash reads its operator and target: opens its
 * target on one or more descriptors with a mode, duplicates or closes a
 * descriptor, points one somewhere bash works out at run time, or gives one
 * a heredoc or here-string to read.
 */
type RedirectionEffect =
  | {
      type: 'open';
      /** The descriptors the target is opened on. */
      fds: [EffectFd, ...EffectFd[]];
      /** The file, as written. */
      target: Word;
      /** How the file is opened. */
      mode: OpenMode;
    }
  | {
      type: 'duplicate';
      /** The descriptor that becomes a copy. */
      fd: EffectFd;
      /** The descriptor it copies. */
      source: number;
    }
  | {
      type: 'close';
      /** The descriptor closed. */
      fd: number;
    }
  | {
      /**
       * `{fd}>&-`, which closes the descriptor a variable holds. Which one
       * isn't known, so nothing is expected of it.
       */
      type: 'close-held';
    }
  | {
      /** `n>&word` or `n<&word` with a word that isn't a number or `-`. */
      type: 'moved';
      /** The descriptor redirected. */
      fd: EffectFd;
    }
  | {
      type: 'stream';
      /** The descriptor read from. */
      fd: EffectFd;
      /** What it reads; absent when bash works it out. */
      content?: string;
    };

/** What one redirection does to the descriptors it touches. */
function redirectionEffect({
  fd,
  operator,
  target,
}: Redirection): RedirectionEffect {
  const descriptor =
    typeof fd === 'object' ? 'allocated' : (fd ?? defaultFd(operator));
  switch (operator) {
    case '<':
      return {type: 'open', fds: [descriptor], target, mode: 'read'};
    // With `noclobber` off, as in every probe, `>|` opens a file as `>` does.
    case '>':
    case '>|':
      return {type: 'open', fds: [descriptor], target, mode: 'write'};
    case '>>':
      return {type: 'open', fds: [descriptor], target, mode: 'append'};
    case '<>':
      return {type: 'open', fds: [descriptor], target, mode: 'read-write'};
    case '&>':
      return {type: 'open', fds: [1, 2], target, mode: 'write'};
    case '&>>':
      return {type: 'open', fds: [1, 2], target, mode: 'append'};
    case '>&':
    case '<&':
      if (target.type === 'literal' && /^\d+$/.test(target.value)) {
        return {
          type: 'duplicate',
          fd: descriptor,
          source: Number(target.value),
        };
      } else if (target.type === 'literal' && target.value === '-') {
        return descriptor === 'allocated'
          ? {type: 'close-held'}
          : {type: 'close', fd: descriptor};
      } else if (operator === '>&' && fd === undefined) {
        // `>&word` with a word that isn't a number means `&>word`.
        return {type: 'open', fds: [1, 2], target, mode: 'write'};
      } else {
        return {type: 'moved', fd: descriptor};
      }
    case '<<':
    case '<<-':
      return target.type === 'literal'
        ? {type: 'stream', fd: descriptor, content: target.value}
        : {type: 'stream', fd: descriptor};
    case '<<<':
      return target.type === 'literal'
        ? {type: 'stream', fd: descriptor, content: `${target.value}\n`}
        : {type: 'stream', fd: descriptor};
    default:
      return assertNever(operator);
  }
}

/** Records where one redirection leaves the descriptors it touches. */
function applyRedirection(
  {table, allocated}: Descriptors,
  redirection: Redirection,
  fromConstruct: boolean,
): void {
  const set = (descriptor: EffectFd, wanted: Wanted) => {
    if (descriptor === 'allocated') {
      allocated.push(wanted);
    } else {
      table.set(descriptor, {wanted, fromConstruct});
    }
  };
  const effect = redirectionEffect(redirection);
  switch (effect.type) {
    case 'open':
      for (const fd of effect.fds) {
        set(fd, fileWanted(effect.target, effect.mode));
      }
      return;
    case 'duplicate':
      set(
        effect.fd,
        table.get(effect.source)?.wanted ?? {
          type: 'as-before',
          fd: effect.source,
        },
      );
      return;
    case 'close':
      set(effect.fd, {type: 'closed'});
      return;
    case 'close-held':
      return;
    case 'moved':
      set(effect.fd, {type: 'moved'});
      return;
    case 'stream':
      set(
        effect.fd,
        effect.content === undefined
          ? {type: 'stream'}
          : {type: 'stream', content: effect.content},
      );
      return;
    default:
      assertNever(effect);
  }
}

/** The descriptor an operator redirects when none is written. */
function defaultFd(operator: RedirectionOperator): number {
  switch (operator) {
    case '<':
    case '<>':
    case '<&':
    case '<<':
    case '<<-':
    case '<<<':
      return 0;
    case '>':
    case '>>':
    case '>|':
    case '&>':
    case '&>>':
    case '>&':
      return 1;
    default:
      return assertNever(operator);
  }
}

/**
 * A descriptor open on the target with the given mode or, when bash works
 * the target out at run time, moved off the stream it started as.
 */
function fileWanted(target: Word, mode: OpenMode): Wanted {
  return target.type === 'literal'
    ? {type: 'file', path: workingPath(target.value), mode}
    : {type: 'moved'};
}

/**
 * A redirection target as the stand-ins report it: relative to the working
 * directory unless it's absolute.
 */
export function workingPath(target: string): string {
  const normalized = posix.normalize(target);
  return normalized.startsWith('./') ? normalized.slice(2) : normalized;
}

/** Whether the descriptor `fd` points where the redirections want it. */
function wantedMet(
  wanted: Wanted,
  fd: number,
  points: FdTarget | undefined,
): boolean {
  switch (wanted.type) {
    case 'file':
      return (
        points?.type === 'file' &&
        points.path === wanted.path &&
        points.mode === wanted.mode
      );
    case 'closed':
      return points === undefined;
    case 'stream':
      return (
        (points?.type === 'stream' || points?.type === 'heredoc') &&
        (wanted.content === undefined ||
          fd !== 0 ||
          points.content === wanted.content)
      );
    case 'moved':
      return (
        points !== undefined &&
        !(points.type === 'standard' && points.fd === fd)
      );
    case 'as-before':
      return points !== undefined && isUntouched(wanted.fd, points);
    default:
      return assertNever(wanted);
  }
}

/**
 * Whether a descriptor points where it would if nothing redirected it: the
 * run's own stream, a pipe, or, for the input, the /dev/null bash gives a
 * background job. Bash 3.2 also leaves a heredoc's temporary file open for
 * commands run while it expands a heredoc's body; `descriptorsFit` decides
 * when that may be their input.
 */
function isUntouched(fd: number, points: FdTarget): boolean {
  return (
    (points.type === 'standard' && points.fd === fd) ||
    points.type === 'stream' ||
    points.type === 'heredoc' ||
    points.type === 'substitution-output' ||
    (fd === 0 && points.type === 'file' && points.path === '/dev/null')
  );
}

/**
 * The file a redirection creates in the working directory, which the check
 * looks for: `path` for a file named as written, `any` for one whose name
 * bash works out at run time, and `none` when the redirection writes no file
 * there.
 */
export type CreatedFile =
  | {type: 'path'; path: string}
  | {type: 'any'}
  | {type: 'none'};

/**
 * The file a redirection creates in the working directory. A target outside
 * it, absolute or above it, creates nothing there, since the sandbox refuses
 * the write.
 */
export function createdFile(redirection: Redirection): CreatedFile {
  const effect = redirectionEffect(redirection);
  if (effect.type !== 'open' || effect.mode === 'read') {
    return {type: 'none'};
  }
  const {target} = effect;
  if (target.type === 'dynamic') {
    return {type: 'any'};
  }
  const path = workingPath(target.value);
  return path.startsWith('/') || path.startsWith('../')
    ? {type: 'none'}
    : {type: 'path', path};
}

/**
 * Whether the check can confirm a part bash runs: a command that runs a
 * program or creates a file the case doesn't seed, or a construct that
 * creates such a file or whose redirections reach a program it encloses.
 * The corpus marks any other part as worked out by hand.
 */
export function isConfirmable(part: ExpectedPart, seed: string[]): boolean {
  const seeded = new Set(seed.map(workingPath));
  const createsChecked = (redirection: Redirection) => {
    const file = createdFile(redirection);
    return file.type === 'path' && !seeded.has(file.path);
  };
  switch (part.type) {
    case 'command':
      return part.words.length > 0 || part.redirections.some(createsChecked);
    case 'construct':
      return (
        part.redirections.some(createsChecked) ||
        confirmableCommands(part.parts, [], '').length > 0
      );
    default:
      return assertNever(part);
  }
}

/**
 * How the files the run left differ from those the redirections of parts
 * bash runs should create. Seeded files already exist, so writing them
 * creates nothing.
 */
function fileProblems(
  probeCase: ProbeCase,
  parts: ExpectedPart[],
  run: ShellRun & {type: 'ran'},
  shell: Shell,
): Problem[] {
  const wanted = new Set<string>();
  let anyFile = false;
  for (const redirection of confirmableRedirections(parts)) {
    const file = createdFile(redirection);
    switch (file.type) {
      case 'path':
        wanted.add(file.path);
        break;
      case 'any':
        anyFile = true;
        break;
      case 'none':
        break;
      default:
        return assertNever(file);
    }
  }
  const created = new Set(run.createdFiles);
  const seeded = new Set(probeCase.seed.map(workingPath));
  const problems: Problem[] = [];
  for (const path of run.createdFiles) {
    if (!wanted.has(path) && !anyFile) {
      problems.push({type: 'unexpected-file', shell, path});
    }
  }
  for (const path of wanted) {
    if (!created.has(path) && !seeded.has(path)) {
      problems.push({type: 'missing-file', shell, path});
    }
  }
  return problems;
}

/** The redirections written on parts bash runs, constructs included. */
function confirmableRedirections(parts: ExpectedPart[]): Redirection[] {
  return parts.flatMap((part): Redirection[] => {
    switch (part.type) {
      case 'command':
        return part.seenBy !== 'hand' ? part.redirections : [];
      case 'construct':
        return [
          ...(part.seenBy !== 'hand' ? part.redirections : []),
          ...confirmableRedirections(part.parts),
        ];
      default:
        return assertNever(part);
    }
  });
}
