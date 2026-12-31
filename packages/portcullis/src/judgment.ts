import type {UnsupportedConstruct} from './judge-bash.ts';

/** Reasons replay couldn't follow a path, grouped without exposing input. */
export type ResolutionFailure =
  'permission-denied' | 'symlink-loop' | 'resolution-failed';

/** Replay findings are not concerns. Only fixed categories belong in a report. */
export type Gap =
  | {
      type: 'coverage';
      /** The part no implemented rule handles. */
      reason:
        | 'git'
        | 'command'
        | 'tool'
        | 'syntax'
        | 'option'
        | 'redirection'
        | UnsupportedConstruct;
    }
  | {
      type: 'context';
      /** A fact this judgment needed but replay couldn't supply. */
      reason:
        | 'missing-name'
        | 'missing-cwd'
        | 'missing-input'
        | ResolutionFailure;
    };

// S5.1, in tie-breaking order.
const CONCERNS = [
  'destructive_change',
  'history_rewrite',
  'outside_project',
  'sensitive_data',
  'suspicious_host',
  'external_effect',
  'system_change',
  'unanalyzable',
  'other',
] as const;

/** The result of one rule or a prompt because no rule can settle the part. */
export type Judgment =
  | {
      outcome: 'allow';
      /** The rule permitting this part, or S4.1 for a call with no parts. */
      rule: 'S4.1' | 'S7.1' | 'S7.7';
    }
  | {
      outcome: 'prompt';
      /** What prevents this part from counting as allowed. */
      gap: Gap;
    }
  | {
      outcome: 'prompt' | 'deny';
      /** The requirement responsible for this decision. */
      rule: `S${number}.${number}`;
      /** The rule's S5.1 tag. */
      concern: (typeof CONCERNS)[number];
    };

/** Replay counts one decision and, independently, all gaps. */
export type Evaluation = {
  /** The strictest judgment, including its explanation. */
  decision: Judgment;
  /**
   * Every gap affecting evaluation, whether or not it decided the outcome.
   * Count these separately from RecordedCall.gaps: the reader records causes
   * even for facts the judgment didn't need, such as cwd for an absolute path.
   */
  gaps: Gap[];
};

const STRICTNESS = {allow: 0, prompt: 1, deny: 2} satisfies Record<
  Judgment['outcome'],
  number
>;

/** Prefer rule-required prompts over gaps at the same strictness (S4.2). */
function outranks(candidate: Judgment, current: Judgment): boolean {
  if (candidate.outcome !== current.outcome) {
    return STRICTNESS[candidate.outcome] > STRICTNESS[current.outcome];
  } else if ('concern' in candidate) {
    return (
      !('concern' in current) ||
      CONCERNS.indexOf(candidate.concern) < CONCERNS.indexOf(current.concern)
    );
  } else {
    return false;
  }
}

/** Combine judgments without stopping at the first prompt or denial. */
export function combine(judgments: readonly Judgment[]): Evaluation {
  let decision = judgments.at(0);
  if (!decision) {
    const gap: Gap = {type: 'coverage', reason: 'syntax'};
    return {decision: {outcome: 'prompt', gap}, gaps: [gap]};
  }
  const gaps: Gap[] = [];
  for (const judgment of judgments) {
    if ('gap' in judgment) gaps.push({...judgment.gap});
    if (outranks(judgment, decision)) decision = judgment;
  }
  // Judges can reuse the same rule result across recorded calls.
  const winner =
    'gap' in decision ? {...decision, gap: {...decision.gap}} : {...decision};
  return {decision: winner, gaps};
}
