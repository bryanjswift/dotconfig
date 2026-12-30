import assert from 'node:assert/strict';
import {test} from 'node:test';
import {combine, type Judgment} from '../src/judgment.ts';

const ALLOW: Judgment = {outcome: 'allow', rule: 'S7.1'};
const GAP: Judgment = {
  outcome: 'prompt',
  gap: {type: 'coverage', reason: 'git'},
};
const PROMPT: Judgment = {
  outcome: 'prompt',
  rule: 'S7.4',
  concern: 'destructive_change',
};
const DENY: Judgment = {
  outcome: 'deny',
  rule: 'S7.4',
  concern: 'history_rewrite',
};

// Keep the expected order independent of the combiner's ranking (SPEC.md S5.1).
const PRIORITY = [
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

for (const outcome of ['prompt', 'deny'] as const) {
  for (let i = 1; i < PRIORITY.length; i++) {
    const higher = PRIORITY[i - 1];
    const lower = PRIORITY[i];
    test(`${outcome} tie: ${higher} outranks ${lower} in either order`, () => {
      const winner: Judgment = {outcome, rule: 'S99.1', concern: higher};
      const loser: Judgment = {outcome, rule: 'S99.2', concern: lower};
      assert.deepEqual(combine([winner, loser]).decision, winner);
      assert.deepEqual(combine([loser, winner]).decision, winner);
    });
  }
}

test('S5.1 breaks ties between concerns, retaining the winning rule', () => {
  const read: Judgment = {
    outcome: 'prompt',
    rule: 'S7.7',
    concern: 'sensitive_data',
  };
  const malformed: Judgment = {
    outcome: 'prompt',
    rule: 'S6.2',
    concern: 'unanalyzable',
  };
  assert.deepEqual(combine([malformed, read]).decision, read);
  assert.deepEqual(combine([read, PROMPT]).decision, PROMPT);
  assert.deepEqual(combine([read, malformed]).decision, read);
});

test('editing a result cannot change a later evaluation of the same judgments', () => {
  const shared: Judgment = {
    outcome: 'prompt',
    gap: {type: 'context', reason: 'missing-input'},
  };
  const git: Judgment = {outcome: 'prompt', gap: {...GAP.gap}};
  const result = combine([shared, git]);
  assert.ok('gap' in result.decision);
  result.decision.gap = {type: 'context', reason: 'missing-cwd'};
  const other = result.gaps[1];
  assert.equal(other.type, 'coverage');
  other.reason = 'tool';
  const missing = {type: 'context', reason: 'missing-input'};
  assert.deepEqual(combine([shared, git]), {
    decision: {outcome: 'prompt', gap: missing},
    gaps: [missing, {type: 'coverage', reason: 'git'}],
  });
});

for (const [kind, prompt, gaps] of [
  ['rule', PROMPT, []],
  ['coverage', GAP, [GAP.gap]],
] as const) {
  test(`a ${kind} prompt outranks allowance in either order`, () => {
    const expected = {decision: prompt, gaps};
    assert.deepEqual(combine([prompt, ALLOW]), expected);
    assert.deepEqual(combine([ALLOW, prompt]), expected);
  });
}

test('strictness outranks concern order and never stops gap collection', () => {
  for (const [stricter, weaker] of [
    [DENY, PROMPT],
    [PROMPT, GAP],
  ] as const) {
    for (const pair of [
      [stricter, weaker],
      [weaker, stricter],
    ]) {
      assert.deepEqual(combine([...pair, GAP]), {
        decision: stricter,
        gaps: pair.includes(GAP) ? [GAP.gap, GAP.gap] : [GAP.gap],
      });
    }
  }
});
