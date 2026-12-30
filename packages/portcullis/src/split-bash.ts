import {
  type Redirection as BashRedirection,
  type CompoundCommand,
  forEachChild,
  type PipelinePrefix,
  parse,
  type SyntaxNode,
} from 'unbash';
import {argument, assignment, redirectTarget, shellWord} from './bash-words.ts';
import type {
  ConstructKind,
  Part,
  Redirection,
  SplitCall,
} from './split-call.ts';

/**
 * Bash syntax the evaluator needs to account for beyond the parts alone.
 * `negation` is a pipeline prefix. A `!` inside `[[ … ]]` belongs to the test.
 */
export type BashConstruct =
  | ConstructKind
  | '&&'
  | '||'
  | '|'
  | '|&'
  | 'sequence'
  | 'background'
  | 'time'
  | 'negation'
  | 'coproc'
  | 'command-substitution'
  | 'process-substitution';

/** A split with the syntax present anywhere in the call, or a whole-call error. */
export type BashSplit =
  | Extract<SplitCall, {type: 'error'}>
  | (Extract<SplitCall, {type: 'parts'}> & {
      /** The parser found no statements, not just no simple command parts. */
      empty: boolean;
      /** Kinds present, not their order, count or nesting. Includes redirected constructs. */
      constructs: ReadonlySet<BashConstruct>;
    });

/** Record syntax the parts alone can't distinguish, including in nested scripts. */
function recordSyntax(node: SyntaxNode, constructs: Set<BashConstruct>): void {
  switch (node.type) {
    case 'Script':
    case 'CompoundList':
      if (node.commands.length > 1) constructs.add('sequence');
      break;
    case 'Function':
      constructs.add('function');
      break;
    case 'Coproc':
      constructs.add('coproc');
      break;
    case 'CommandExpansion':
    case 'ArithmeticCommandExpansion':
      constructs.add('command-substitution');
      break;
    case 'ProcessSubstitution':
      constructs.add('process-substitution');
      break;
    case 'Pipeline':
    case 'AndOr':
      for (const operator of node.operators) constructs.add(operator);
      if (node.type === 'Pipeline') {
        for (const prefix of node.prefixes) {
          constructs.add(PIPELINE_PREFIXES[prefix.type]);
        }
      }
      break;
    case 'Statement':
      if (node.background) constructs.add('background');
      break;
    default:
      if (isCompound(node)) constructs.add(COMPOUND_KINDS[node.type]);
  }
}

const PIPELINE_PREFIXES: Record<PipelinePrefix['type'], BashConstruct> = {
  Time: 'time',
  Negation: 'negation',
};

/** Use the same names whether or not the construct owns a redirection. */
const COMPOUND_KINDS: Record<CompoundCommand['type'], ConstructKind> = {
  BraceGroup: 'group',
  Subshell: 'subshell',
  For: 'loop',
  Select: 'loop',
  ArithmeticFor: 'loop',
  While: 'loop',
  If: 'if',
  Case: 'case',
  ArithmeticCommand: 'double-paren',
  TestCommand: 'double-bracket',
};

function isCompound(node: SyntaxNode): node is CompoundCommand {
  return Object.hasOwn(COMPOUND_KINDS, node.type);
}

/** Preserve explicit descriptors. A missing target means a recovery tree. */
function redirects(
  inputs: readonly BashRedirection[],
): Redirection[] | undefined {
  const result: Redirection[] = [];
  for (const input of inputs) {
    const {descriptor, operator} = input;
    const target = redirectTarget(input);
    if (!target) return undefined;
    const redirect: Redirection = {operator, target};
    if (descriptor) {
      redirect.fd =
        descriptor.type === 'FileDescriptor'
          ? descriptor.value
          : {variable: descriptor.name};
    }
    result.push(redirect);
  }
  return result;
}

/** A node awaiting inspection, with its place in the enclosing call. */
type Pending = {
  /** The syntax to inspect, including lazily parsed substitutions. */
  node: SyntaxNode;
  /** Direct owner, absent for the outermost script. */
  parent?: SyntaxNode;
  /** Whether this node belongs to a pattern on the right of a [[ match. */
  pattern: boolean;
  /** Origin of the current script; escaped backticks restart offsets at zero. */
  base: number;
  /** Where to put parts enclosed by this syntax. */
  parts: Part[];
};

/**
 * Split a bash call without executing it or expanding its words. Report a
 * whole-call error on parser diagnostics or when a complete split isn't
 * reliable, even for valid syntax such as a prompt built from assignments.
 * Leave literal script arguments intact and judgments to the caller.
 */
export function splitBash(source: string): BashSplit {
  const parts: Part[] = [];
  const constructs = new Set<BashConstruct>();
  const script = parse(source);
  const pending: Pending[] = [{node: script, base: 0, parts, pattern: false}];
  const found = [];
  let maySetPromptValue = false;
  let expandsPrompt = false;
  for (let item = pending.pop(); item; item = pending.pop()) {
    const {node, parent, base} = item;
    recordSyntax(node, constructs);
    const pos = base + node.pos;
    let enclosedParts = item.parts;
    switch (node.type) {
      case 'Script':
        if (node.errors?.length) return {type: 'error'};
        // Only a standalone simple command rules out other commands or
        // loop bindings supplying a prompt value within this call.
        if (
          parent ||
          node.commands.length !== 1 ||
          node.commands[0]?.command.type !== 'Command'
        ) {
          maySetPromptValue = true;
        }
        break;
      case 'Assignment':
        maySetPromptValue = true;
        break;
      case 'Default':
        if (node.operator.endsWith('=')) maySetPromptValue = true;
        break;
      case 'Transform':
        if (node.operand.value === 'P') expandsPrompt = true;
        break;
      case 'ArithmeticWord':
        // At its depth limit unbash can collapse a whole expression into
        // an opaque word, losing substitutions without a diagnostic.
        if (!node.parts?.length && /\$[({]|`/.test(node.value)) {
          return {type: 'error'};
        }
        break;
      case 'ExtendedGlob':
        // Non-interactive bash disables extglob except in test patterns.
        if (!item.pattern) return {type: 'error'};
        break;
      case 'Command': {
        const redirections = redirects(node.redirects);
        if (!redirections) return {type: 'error'};
        const part: Part = {
          type: 'command',
          assignments: node.prefix
            .filter((prefix) => prefix.type === 'Assignment')
            .map(assignment),
          words: node.name
            ? [shellWord(node.name), ...node.args.map(argument)]
            : [],
          redirections,
        };
        found.push({pos, part, destination: item.parts});
        break;
      }
      case 'Redirected': {
        const [first, ...rest] = redirects(node.redirects) ?? [];
        if (!first) return {type: 'error'};
        enclosedParts = [];
        const part: Part = {
          type: 'construct',
          kind:
            parent?.type === 'Function'
              ? 'function'
              : COMPOUND_KINDS[node.command.type],
          redirections: [first, ...rest],
          parts: enclosedParts,
        };
        found.push({pos, part, destination: item.parts});
        break;
      }
      default:
        // Even syntax that isn't a part can contain commands.
        break;
    }
    forEachChild(node, (child) =>
      pending.push({
        node: child,
        parent: node,
        pattern:
          node.type === 'TestBinary'
            ? child === node.right && ['=', '==', '!='].includes(node.operator)
            : item.pattern && child.type !== 'Script',
        // A construct encloses its body, not its own redirect targets.
        parts:
          node.type === 'Redirected' && child !== node.command
            ? item.parts
            : enclosedParts,
        base:
          child.type === 'Script' && child.source !== undefined
            ? pos + 1
            : base,
      }),
    );
  }
  // Prompt expansion can run commands assembled from assigned values.
  // The parser only sees the parameter, not those commands.
  if (maySetPromptValue && expandsPrompt) return {type: 'error'};
  // A heredoc body follows the rest of the line, not its redirection.
  found.sort((a, b) => a.pos - b.pos);
  for (const {part, destination} of found) destination.push(part);
  return {
    type: 'parts',
    parts,
    constructs,
    empty: script.commands.length === 0,
  };
}
