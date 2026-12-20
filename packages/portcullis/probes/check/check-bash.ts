// The check against bash (issue #123). Runs every probe case under macOS's
// /bin/bash 3.2, which pi runs commands with, and under Homebrew's bash 5,
// each inside `sandbox.sb`. When both shells confirm every case, it writes
// the confirmation record that `node --test` reads. Run it from the
// Portcullis folder:
//
//   node probes/check/check-bash.ts [--case <id>]... [--keep]
//
// `--case` checks only the named cases and leaves the record alone; `--keep`
// leaves the run's directory in place for inspection.

import {mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {assertNever} from '@dotconfig/shared/assert-never';
import {CORPUS} from '../cases/index.ts';
import type {ProbeCase} from '../probe-case.ts';
import {
  caseHash,
  checkHash,
  decideRecord,
  formatRecord,
  RECORD_PATH,
  type RecordDecision,
  readCheckFiles,
} from './confirmation-record.ts';
import {
  type Confirmation,
  confirmCase,
  type Problem,
  type Shell,
} from './observe.ts';
import {
  checkSandbox,
  prepareRun,
  runCase,
  type ShellUnderTest,
  selfTestSandbox,
  writeOverrides,
} from './run.ts';
import {
  BASH_32,
  type FoundShell,
  findBash5,
  findBash32,
  listBuiltins,
} from './shells.ts';

/**
 * Reads the arguments, finds the shells and runs the check in a temporary
 * directory. Returns the process's exit status: 2 when the check can't run
 * or stops, 1 when the corpus doesn't fit together, a case is unconfirmed or
 * bash 5 is missing, and 0 otherwise.
 */
async function main(): Promise<number> {
  const {values} = parseArgs({
    options: {
      case: {type: 'string', multiple: true},
      keep: {type: 'boolean', default: false},
    },
  });
  if (CORPUS.problems.length > 0) {
    for (const problem of CORPUS.problems) {
      console.error(`corpus: ${JSON.stringify(problem)}`);
    }
    return 1;
  }
  const only = values.case === undefined ? undefined : new Set(values.case);
  const known = new Set(CORPUS.cases.map((probe) => probe.id));
  const unknown = [...(only ?? [])].filter((id) => !known.has(id));
  if (unknown.length > 0) {
    console.error(
      `No case has the id ${unknown.join(', ')}; the check runs nothing.`,
    );
    return 2;
  }
  const cases =
    only === undefined
      ? CORPUS.cases
      : CORPUS.cases.filter((probe) => only.has(probe.id));

  const bash32 = findBash32();
  if (bash32 === undefined) {
    console.error(`${BASH_32} is not bash 3.2; the check runs nothing.`);
    return 2;
  }
  const bash5 = findBash5();

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'portcullis-probes-')));
  try {
    return await runCheck(root, cases, bash32, bash5, only === undefined);
  } finally {
    if (values.keep) {
      console.log(`Kept the run's directory: ${root}`);
    } else {
      rmSync(root, {recursive: true, force: true});
    }
  }
}

/**
 * Prepares the stand-ins and each shell's builtin overrides in `root`, then
 * runs the cases. Returns the process's exit status: 2, running nothing,
 * when a shell can't list its builtins, since they'd run unrecorded.
 */
async function runCheck(
  root: string,
  cases: ProbeCase[],
  bash32: FoundShell,
  bash5: FoundShell | undefined,
  allCases: boolean,
): Promise<number> {
  const setup = prepareRun(root);
  const underTest = (found: FoundShell): ShellUnderTest | undefined => {
    const builtins = listBuiltins(found);
    if (builtins === undefined) {
      console.error(
        `${found.path} can't list its builtins with \`compgen -b\`; the check runs nothing.`,
      );
      return undefined;
    }
    return {
      shell: found.shell,
      path: found.path,
      version: found.version,
      overrides: writeOverrides(setup, found.shell, builtins),
    };
  };
  const bash32UnderTest = underTest(bash32);
  if (bash32UnderTest === undefined) {
    return 2;
  }
  if (bash5 === undefined) {
    return runCases(setup, cases, bash32UnderTest, undefined, allCases);
  }
  const bash5UnderTest = underTest(bash5);
  if (bash5UnderTest === undefined) {
    return 2;
  }
  return runCases(setup, cases, bash32UnderTest, bash5UnderTest, allCases);
}

/**
 * Checks that the sandbox passes its startup check and that the check can
 * fail, then runs each case under each shell and writes the record
 * when `decideRecord` says to. Returns the process's exit status.
 */
async function runCases(
  setup: ReturnType<typeof prepareRun>,
  cases: ProbeCase[],
  bash32: ShellUnderTest,
  bash5: ShellUnderTest | undefined,
  allCases: boolean,
): Promise<number> {
  for (const shell of bash5 === undefined ? [bash32] : [bash32, bash5]) {
    // The probe profile first, so a sandbox that can't start at all is
    // reported as such rather than as a self-test mismatch.
    const startup = await checkSandbox(setup, shell);
    if (startup.type === 'failed') {
      console.error(
        `The sandbox failed its startup check under ${shell.shell} ` +
          `(${startup.reason}): ${startup.detail}\nNo probe ran.`,
      );
      return 2;
    }
    const selfTest = await selfTestSandbox(setup, shell);
    if (selfTest.type === 'failed') {
      const {reported} = selfTest;
      console.error(
        `Under ${shell.shell}, the sandbox's startup check should report ` +
          `${selfTest.expected} for the ${selfTest.profile} profile, but ` +
          (reported.type === 'failed'
            ? `reports ${reported.reason}: ${reported.detail}`
            : 'passes it') +
          '\nNo probe ran.',
      );
      return 2;
    }
  }
  const confirmed: Record<string, string> = {};
  let unconfirmed = 0;
  for (const [index, probe] of cases.entries()) {
    const run32 = await runCase(setup, bash32, probe, index);
    if (run32.type !== 'run') {
      console.error(stopMessage(probe, bash32.shell, run32));
      return 2;
    }
    let run5: Parameters<typeof confirmCase>[2] = 'missing';
    if (bash5 !== undefined) {
      const result = await runCase(setup, bash5, probe, index);
      if (result.type !== 'run') {
        console.error(stopMessage(probe, bash5.shell, result));
        return 2;
      }
      run5 = result.run;
    }
    const confirmation = confirmCase(probe, run32.run, run5);
    if (confirmation.type === 'confirmed') {
      confirmed[probe.id] = caseHash(probe);
    } else {
      unconfirmed++;
      console.log(describeConfirmation(probe, confirmation));
    }
  }
  console.log(
    `${cases.length - unconfirmed} of ${cases.length} cases confirmed.`,
  );
  const decision = decideRecord({
    shells: {'bash 3.2': bash32.version, 'bash 5': bash5?.version},
    full: allCases,
    check: checkHash(readCheckFiles()),
    confirmed,
    unconfirmed,
  });
  switch (decision.type) {
    case 'write':
      writeFileSync(RECORD_PATH, formatRecord(decision.record));
      console.log(`Wrote ${RECORD_PATH}.`);
      break;
    case 'keep':
      console.log(keepMessage(decision.reason));
      break;
    default:
      return assertNever(decision);
  }
  return unconfirmed === 0 && bash5 !== undefined ? 0 : 1;
}

/** Why the run left the record unchanged, for the person running the check. */
function keepMessage(
  reason: (RecordDecision & {type: 'keep'})['reason'],
): string {
  switch (reason) {
    case 'bash-5-missing':
      return 'Bash 5 is not installed, so the marks are unconfirmed and the record is unchanged.';
    case 'some-cases':
      return 'Only the named cases ran, so the record is unchanged.';
    case 'unconfirmed':
      return 'Some cases are unconfirmed, so the record is unchanged.';
    default:
      return assertNever(reason);
  }
}

/** Why the check stopped on a case, for the person running it. */
function stopMessage(
  probe: ProbeCase,
  shell: Shell,
  result: Exclude<Awaited<ReturnType<typeof runCase>>, {type: 'run'}>,
): string {
  switch (result.type) {
    case 'sandbox-failed':
      return (
        `The sandbox failed to start for ${probe.id} under ${shell}: ` +
        `${result.stderr}\nThe check stopped.`
      );
    case 'malformed-record':
      return (
        `A stand-in wrote a record with a malformed ${result.field} for ` +
        `${probe.id} under ${shell} (${result.file}). The check stopped.`
      );
    default:
      return assertNever(result);
  }
}

/** A case's id and each problem that keeps it unconfirmed, one per line. */
function describeConfirmation(
  probe: ProbeCase,
  confirmation: Confirmation & {type: 'unconfirmed'},
): string {
  const lines = confirmation.problems.map(
    (problem) => `  - ${describeProblem(problem)}`,
  );
  return [`${probe.id}: unconfirmed`, ...lines].join('\n');
}

/** What a problem means, for the person running the check. */
function describeProblem(problem: Problem): string {
  switch (problem.type) {
    case 'accepted':
      return `${problem.shell} accepts the input, but the case expects an error`;
    case 'rejected':
      return `${problem.shell} rejects the input, but the case expects parts`;
    case 'crashed':
      return `${problem.shell} crashed with ${problem.signal}`;
    case 'timed-out':
      return `${problem.shell} didn't finish in time`;
    case 'unexpected-command':
      return (
        `${problem.shell} ran a command no part confirmed by bash expects: ` +
        JSON.stringify(problem.command)
      );
    case 'missing-command':
      return `${problem.shell} ran nothing that fits part ${problem.path}`;
    case 'command-not-found':
      return `${problem.shell}: ${problem.line}`;
    case 'unexpected-file':
      return `${problem.shell} created ${problem.path}, which no redirection expects`;
    case 'missing-file':
      return `${problem.shell} didn't create ${problem.path}`;
    case 'shells-disagree':
      return [
        'bash 5 disagrees with the expected result; mark the case:',
        ...problem.bash5.map((inner) => `    - ${describeProblem(inner)}`),
      ].join('\n');
    case 'bash-5-missing':
      return 'bash 5 is not installed';
    default:
      return assertNever(problem);
  }
}

process.exitCode = await main();
