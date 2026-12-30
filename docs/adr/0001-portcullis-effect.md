# Keep Portcullis’s decision-making independent of Effect

## Context

Judging a call means combining the results of rules that apply to its
parts. Running a call in the sandbox means managing processes and cleaning
up resources even when the command fails or the caller stops waiting.

[Effect](https://effect.website/docs/v4/onboarding) provides tools for
managing that work. Using it throughout the package would also require
contributors to understand Effect to read and test the rules.

## Decision

Use pure TypeScript functions to split calls, judge their parts and combine
judgments. Use Effect where typed failures, resource management, concurrency
or interruption simplify an operation.

Use the standalone macOS sandbox as the first substantial application of
Effect. Reassess the choice after the sandbox experiment, before adopting
Effect for live integration.

## Consequences

- Contributors can read, run and test the rules without an Effect runtime.
- A decision to deny or prompt is a successful evaluation, not an
  operational failure.
- Managing sandbox resources and handling interruption should require less
  custom coordination than using promises alone.
- Contributors working on both the rules and the operations that supply
  their inputs need to understand both programming models.
- Operational code must translate failures that affect a judgment into
  values the rules can use, such as a reason why a path is unknown.
