import type {Judgment} from './judgment.ts';
import {type PathContext, readPath} from './read-path.ts';
import {type BashConstruct, splitBash} from './split-bash.ts';
import type {SimpleCommand, Word} from './split-call.ts';

/** Connectors need no rule beyond the judgments of their parts. */
function constructGap(construct: BashConstruct) {
  switch (construct) {
    case '|':
    case '|&':
    case '&&':
    case '||':
    case 'sequence':
      return undefined;
    default:
      return construct;
  }
}

/** Only syntax not handled by the Bash judge can be a coverage gap. */
export type UnsupportedConstruct = NonNullable<ReturnType<typeof constructGap>>;

const READ_COMMANDS = new Set(['pwd', 'ls', 'cat', 'head', 'tail', 'wc']);
const UNSUPPORTED: Judgment = {
  outcome: 'prompt',
  gap: {type: 'coverage', reason: 'syntax'},
};

/** Judge syntax independently: some constructs contribute no command parts. */
export function judgeBash(
  source: string,
  cwd: string | undefined,
  paths: PathContext,
): Judgment[] {
  const split = splitBash(source);
  if (split.type === 'error') {
    return [{outcome: 'prompt', rule: 'S6.2', concern: 'unanalyzable'}];
  } else if (split.empty) {
    return [{outcome: 'allow', rule: 'S4.1'}];
  }
  const judgments: Judgment[] = [];
  for (const construct of split.constructs) {
    const reason = constructGap(construct);
    if (reason !== undefined) {
      judgments.push({outcome: 'prompt', gap: {type: 'coverage', reason}});
    }
  }
  for (const part of split.parts) {
    if (part.type === 'construct') continue;
    if (part.assignments.length || part.redirections.length) {
      judgments.push(UNSUPPORTED);
    }
    judgments.push(...judgeCommand(part, cwd, paths));
  }
  return judgments;
}

/** A command rule never settles a path operand on its own. */
function judgeCommand(
  {words}: SimpleCommand,
  cwd: string | undefined,
  paths: PathContext,
): Judgment[] {
  const [command, ...args] = words;
  const program = command?.type === 'literal' ? command.value : undefined;
  if (sensitiveSource(program, args)) {
    return [{outcome: 'prompt', rule: 'S7.5', concern: 'sensitive_data'}];
  } else if (program && READ_COMMANDS.has(program)) {
    return judgeReadCommand(program, args, cwd, paths);
  } else {
    const reason = program === 'git' ? 'git' : 'command';
    return [{outcome: 'prompt', gap: {type: 'coverage', reason}}];
  }
}

/** Check every operand even if an earlier path or option already prompts. */
function judgeReadCommand(
  program: string,
  args: Word[],
  cwd: string | undefined,
  paths: PathContext,
): Judgment[] {
  const judgments: Judgment[] = [{outcome: 'allow', rule: 'S7.1'}];
  for (const operand of operands(program, args)) {
    if (operand === 'unsupported-option') {
      judgments.push({
        outcome: 'prompt',
        gap: {type: 'coverage', reason: 'option'},
      });
    } else {
      judgments.push(...readWord(operand, cwd, paths));
    }
  }
  return judgments;
}

/** Judge only paths settled by quote removal and the supplied home. */
function readWord(
  word: Word,
  cwd: string | undefined,
  paths: PathContext,
): Judgment[] {
  if (word.type === 'literal') {
    return readPath(word.value, cwd, paths, 'bash');
  } else if (word.homeSuffix !== undefined) {
    return readPath(paths.home + word.homeSuffix, cwd, paths, 'bash');
  } else {
    return [UNSUPPORTED];
  }
}

/** Match Appendix F producers, not strings printed by another command. */
function sensitiveSource(program: string | undefined, args: Word[]): boolean {
  switch (program) {
    case 'printenv':
      return true;
    case 'set':
      return args.length === 0;
    case 'env':
      // With a utility operand env is a wrapper, not an environment dump.
      return args.every(
        (arg) =>
          arg.type === 'literal' &&
          (arg.value.startsWith('-') || arg.value.includes('=')),
      );
    case 'export':
    case 'declare':
      for (const arg of args) {
        if (arg.type !== 'literal' || !/^-[a-zA-Z]+$/.test(arg.value)) break;
        if (arg.value.includes('p')) return true;
      }
      return false;
    case 'security': {
      const action = args[0];
      return (
        action?.type === 'literal' &&
        (action.value === 'find-generic-password' ||
          action.value === 'find-internet-password')
      );
    }
    default:
      return false;
  }
}

/**
 * Skip switches, numeric head/tail counts and standard input, not paths
 * after `--`. Only ls implicitly reads the working directory.
 */
function* operands(
  program: string,
  args: Word[],
): Generator<Word | 'unsupported-option'> {
  let options = true;
  let hasPath = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (
      options &&
      arg.type === 'literal' &&
      arg.value.startsWith('-') &&
      arg.value !== '-'
    ) {
      if (arg.value === '--') {
        options = false;
      } else if (program === 'wc' && arg.value.startsWith('--files')) {
        // The files listed by --files0-from aren't literal operands.
        yield 'unsupported-option';
      } else if (
        (program === 'head' || program === 'tail') &&
        /^-[nc]$/.test(arg.value)
      ) {
        const count = args[i + 1];
        if (count?.type === 'literal' && /^[+-]?\d+$/.test(count.value)) i++;
      }
      continue;
    }
    options = false;
    if (arg.type === 'literal' && arg.value === '-' && program !== 'ls') {
      continue;
    }
    hasPath = true;
    yield arg;
  }
  if (program === 'ls' && !hasPath) yield {type: 'literal', value: '.'};
}
