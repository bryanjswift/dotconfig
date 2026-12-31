// The parts a `bash` call splits into (SPEC.md S6.1). A parser produces this
// format, the rules judge it part by part, and the probe corpus in `probes/`
// states each case's expected result in it (S6.3).

/** What splitting one `bash` call gives: its parts, or a reported error. */
export type SplitCall =
  | {
      type: 'parts';
      /** The call's parts, in source order. */
      parts: Part[];
    }
  | {type: 'error'};

/**
 * One part of a call. Every simple command bash would run appears as a part,
 * wherever it's written: at the top level, in a substitution, a heredoc body
 * or a function body. A compound construct appears only when a redirection is
 * written on it; otherwise its commands appear as parts of whatever encloses
 * it, in source order.
 */
export type Part = SimpleCommand | RedirectedConstruct;

/**
 * A simple command. Parts are ordered by where each starts in the source, so a
 * command inside a substitution comes after the command whose word holds it.
 */
export type SimpleCommand = {
  type: 'command';
  /** The `NAME=value` words written before the command's name, in order. */
  assignments: Assignment[];
  /**
   * The command's name followed by its arguments. Empty for a command written
   * only as assignments or redirections, such as `x=1` or `> out.txt`.
   */
  words: Word[];
  /** The redirections written on this command, in order. */
  redirections: Redirection[];
};

/**
 * A compound construct with redirections written on it. Each redirection
 * appears once, here, and not on the commands the construct encloses.
 */
export type RedirectedConstruct = {
  type: 'construct';
  /** Which compound construct this is. */
  kind: ConstructKind;
  /** The redirections written on the construct, in order. */
  redirections: [Redirection, ...Redirection[]];
  /** The parts the construct encloses, in source order. */
  parts: Part[];
};

/**
 * Which compound construct a redirection is written on. `loop` covers `for`,
 * `while`, `until` and `select`; `if` covers its `elif` and `else` branches;
 * `function` is a function definition, whose redirections apply each time it's
 * called; `double-bracket` is `[[ … ]]` and `double-paren` is `(( … ))`.
 */
export type ConstructKind =
  | 'group'
  | 'subshell'
  | 'loop'
  | 'if'
  | 'case'
  | 'function'
  | 'double-bracket'
  | 'double-paren';

/** A `NAME=value` or `NAME+=value` assignment. */
export type Assignment = {
  /** The name, with its subscript when one is written, as in `x[1]=a`. */
  name: Word;
  /** `=` sets the variable; `+=` appends to it. */
  operator: '=' | '+=';
  /** What the assignment gives the variable. */
  value: AssignedValue;
};

/** The value of an assignment: one word, or the words of `NAME=(…)`. */
export type AssignedValue =
  | {
      type: 'scalar';
      /** The value, as one word. */
      word: Word;
    }
  | {
      type: 'array';
      /** The array's elements, in order. */
      words: Word[];
    };

/**
 * One word of a command, an assignment or a redirection target.
 *
 * A word is `literal` when bash gives it a value without rewriting it at run
 * time: quote removal, backslash escapes and `$'…'` quoting give values. Any
 * other word is `dynamic`.
 */
export type Word =
  | {
      type: 'literal';
      /** The word after quote removal. */
      value: string;
    }
  | {
      type: 'dynamic';
      /**
       * The kinds of rewrite written at the word's own level, each once and in
       * any order. A rewrite inside another expansion, such as the `$(…)` in
       * `${x:-$(…)}`, belongs to that expansion and isn't listed.
       */
      rewrites: [Rewrite, ...Rewrite[]];
      /**
       * The word as written in the script that holds it, quotes included.
       * For a word inside backquotes, that script is the substitution's
       * content as bash reads it, without the backslashes that escape
       * `` ` ``, `\` and `$`.
       */
      text: string;
      /**
       * Quote-removed suffix after `~`, including the slash if present.
       * Absent unless expanding the current user's home settles the word.
       */
      homeSuffix?: string;
    };

/** A kind of rewrite bash makes to a word at run time. */
export type Rewrite =
  | 'parameter'
  | 'command-substitution'
  | 'arithmetic'
  | 'process-substitution'
  | 'glob'
  | 'brace'
  | 'tilde';

/**
 * A variable written in braces before a redirection's operator. Bash opens
 * the target on a new descriptor and stores its number in the variable, or,
 * for `{fd}>&-` and `{fd}<&-`, closes the descriptor the variable holds.
 */
export type DescriptorVariable = {
  /** The name as written between the braces, with any subscript. */
  variable: string;
};

/** A redirection and its target. */
export type Redirection = {
  /**
   * The file descriptor written before the operator, as in `2>`, or the
   * variable that holds it, as in `{fd}>`. Absent when none is written, so
   * the operator's default applies.
   */
  fd?: number | DescriptorVariable;
  /** The operator as written, without its file descriptor. */
  operator: RedirectionOperator;
  /**
   * What the redirection points at: a file, a file descriptor or `-` for the
   * duplicating operators, the word of a here-string, or the body of a
   * heredoc. A heredoc body includes its final newline and, for `<<-`, has
   * its leading tabs removed. It's dynamic when the delimiter is unquoted and
   * the body holds an expansion.
   */
  target: Word;
};

/** Every redirection operator, as written. */
export const REDIRECTION_OPERATORS = [
  '<',
  '>',
  '>>',
  '>|',
  '<>',
  '&>',
  '&>>',
  '>&',
  '<&',
  '<<',
  '<<-',
  '<<<',
] as const;

/** A redirection operator as written. */
export type RedirectionOperator = (typeof REDIRECTION_OPERATORS)[number];
