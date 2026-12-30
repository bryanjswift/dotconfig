import {assertNever} from '@dotconfig/shared/assert-never';
import type * as Bash from 'unbash';
import type {Assignment, Rewrite, Word} from './split-call.ts';

/** Keep literal text after quote removal, even after a bare home prefix. */
function word(text: string, value: string, rewrites: Set<Rewrite>): Word {
  const [first, ...rest] = rewrites;
  if (first === undefined) {
    return {type: 'literal', value};
  } else if (
    first === 'tilde' &&
    rest.length === 0 &&
    (text === '~' || text.startsWith('~/'))
  ) {
    return {
      type: 'dynamic',
      text,
      rewrites: [first],
      homeSuffix: value.slice(1),
    };
  } else {
    return {type: 'dynamic', text, rewrites: [first, ...rest]};
  }
}

/**
 * Quotes and brace alternatives can contain rewrites at this word's level.
 * Don't descend into a substitution or parameter operand: it owns its own
 * rewrites. The script walk still visits its commands.
 */
function collectRewrites(
  parts: readonly Bash.WordPart[] | undefined,
  rewrites: Set<Rewrite>,
): void {
  for (const part of parts ?? []) {
    switch (part.type) {
      case 'Literal':
      case 'SingleQuoted':
      case 'AnsiCQuoted':
        break;
      case 'DoubleQuoted':
      case 'LocaleString':
        collectRewrites(part.parts, rewrites);
        break;
      case 'BraceExpansion':
        rewrites.add('brace');
        collectRewrites(part.parts, rewrites);
        break;
      case 'Glob':
      case 'ExtendedGlob':
        rewrites.add('glob');
        collectRewrites(part.parts, rewrites);
        break;
      case 'SimpleExpansion':
      case 'ParameterExpansion':
        rewrites.add('parameter');
        break;
      case 'CommandExpansion':
        rewrites.add('command-substitution');
        break;
      case 'ProcessSubstitution':
        rewrites.add('process-substitution');
        break;
      case 'ArithmeticExpansion':
        rewrites.add('arithmetic');
        break;
      default:
        assertNever(part);
    }
  }
}

/** An unquoted tilde is plain text in the parser's word parts. */
function wordRewrites(input: Bash.Word): Set<Rewrite> {
  const rewrites = new Set<Rewrite>();
  if (input.text.startsWith('~')) rewrites.add('tilde');
  collectRewrites(input.parts, rewrites);
  return rewrites;
}

/** A command name, ordinary argument, array element or redirect target. */
export function shellWord(input: Bash.Word): Word {
  return word(input.text, input.value, wordRewrites(input));
}

/** Reconstruct the subscript as part of the name, not a separate argument. */
function assignedName(input: Bash.Assignment): Word {
  const {name, index} = input;
  return index
    ? word(
        `${name}[${index.text}]`,
        `${name}[${index.value}]`,
        wordRewrites(index),
      )
    : {type: 'literal', value: name};
}

/** Only an unquoted, unescaped colon can start another tilde prefix. */
function hasTildeAfterColon(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text.startsWith(':~', i)) return true;
  }
  return false;
}

/** Only literal segments can introduce an unquoted path-list entry. */
function hasPathListTilde(input: Bash.Word): boolean {
  return input.parts
    ? input.parts.some(
        (part) => part.type === 'Literal' && hasTildeAfterColon(part.text),
      )
    : hasTildeAfterColon(input.text);
}

/** Here-strings and scalar assignments skip filename and brace expansion. */
function singleValueRewrites(input: Bash.Word): Set<Rewrite> {
  const rewrites = wordRewrites(input);
  rewrites.delete('glob');
  rewrites.delete('brace');
  return rewrites;
}

/** Scalar assignments also expand tildes in path lists. */
function scalar(input: Bash.Word): Word {
  const rewrites = singleValueRewrites(input);
  if (hasPathListTilde(input)) rewrites.add('tilde');
  return word(input.text, input.value, rewrites);
}

/** A prefix assignment leaves the name and the assigned words separate. */
export function assignment(input: Bash.Assignment): Assignment {
  const {value} = input;
  return {
    name: assignedName(input),
    operator: input.append ? '+=' : '=',
    value:
      value.type === 'ArrayValue'
        ? {type: 'array', words: value.elements.map(shellWord)}
        : {type: 'scalar', word: scalar(value)},
  };
}

/** Keep each argument as one word, including declaration assignments. */
export function argument(input: Bash.CommandArgument): Word {
  if (input.type === 'Word') {
    // Bash also expands assignment tildes in ordinary arguments, without
    // suppressing filename or brace expansion as a real assignment would.
    const prefix = /^[A-Za-z_]\w*\+?=/.exec(input.text)?.[0];
    const rewrites = wordRewrites(input);
    if (
      prefix &&
      (input.text[prefix.length] === '~' || hasPathListTilde(input))
    ) {
      rewrites.add('tilde');
    }
    return word(input.text, input.value, rewrites);
  } else {
    return declarationArgument(input);
  }
}

/** Declaration commands receive an assignment as one argument. */
function declarationArgument(input: Bash.Assignment): Word {
  const {name, value, operator} = assignment(input);
  const rewrites = new Set<Rewrite>();
  const words = value.type === 'scalar' ? [value.word] : value.words;
  for (const part of [name, ...words]) {
    if (part.type === 'dynamic') {
      for (const rewrite of part.rewrites) rewrites.add(rewrite);
    }
  }
  if (
    name.type === 'literal' &&
    value.type === 'scalar' &&
    value.word.type === 'literal'
  ) {
    return {type: 'literal', value: name.value + operator + value.word.value};
  } else {
    // A literal array assignment passes only the variable name.
    return word(input.text, input.name, rewrites);
  }
}

/** Apply the operator's expansion rules, preserving a missing target. */
export function redirectTarget(input: Bash.Redirection): Word | undefined {
  switch (input.type) {
    case 'HereDoc':
      return heredoc(input);
    case 'HereString': {
      const {target} = input;
      return (
        target && word(target.text, target.value, singleValueRewrites(target))
      );
    }
    case 'Redirect':
      return input.target && shellWord(input.target);
    default:
      return assertNever(input);
  }
}

/**
 * Heredocs end in a newline even at EOF. Quoting the delimiter preserves
 * backslashes; otherwise they can quote $, `, backslash or newline.
 */
function heredoc(input: Bash.HereDoc): Word {
  let text = input.body.text;
  if (text && !text.endsWith('\n')) text += '\n';
  if (input.operator === '<<-') text = text.replace(/^\t+/gm, '');
  if (input.delimiter?.quoted) return {type: 'literal', value: text};
  const rewrites = new Set<Rewrite>();
  collectRewrites(input.body.parts, rewrites);
  const value = text.replace(/\\([$`\\]|\n)/g, (_, escaped: string) =>
    escaped === '\n' ? '' : escaped,
  );
  return word(text, value, rewrites);
}
