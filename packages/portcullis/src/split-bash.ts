import {assertNever} from '@dotconfig/shared/assert-never';
import {
  type Redirection as BashRedirection,
  type CompoundCommand,
  forEachChild,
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

/** The compound command that owns a list of redirections. */
function constructKind(command: CompoundCommand): ConstructKind {
  switch (command.type) {
    case 'BraceGroup':
      return 'group';
    case 'Subshell':
      return 'subshell';
    case 'For':
    case 'Select':
    case 'ArithmeticFor':
    case 'While':
      return 'loop';
    case 'If':
      return 'if';
    case 'Case':
      return 'case';
    case 'ArithmeticCommand':
      return 'double-paren';
    case 'TestCommand':
      return 'double-bracket';
    default:
      return assertNever(command);
  }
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
export function splitBash(source: string): SplitCall {
  const parts: Part[] = [];
  const pending: Pending[] = [
    {node: parse(source), base: 0, parts, pattern: false},
  ];
  const found = [];
  let maySetPromptValue = false;
  let expandsPrompt = false;
  for (let item = pending.pop(); item; item = pending.pop()) {
    const {node, parent, base} = item;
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
              : constructKind(node.command),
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
  return {type: 'parts', parts};
}
