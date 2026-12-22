// The check against bash (issue #123). Runs every probe case under the bash
// pi is configured with (`configured-shell.ts`), inside `sandbox.sb`. When
// bash confirms every case, it writes the confirmation record that
// `node --test` reads. Run it from the Portcullis folder:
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
  type ConfiguredShell,
  describeShellProblem,
  findConfiguredShell,
  listBuiltins,
  type SettingsPlace,
  thisCheckout,
} from './configured-shell.ts';
import {
  caseHash,
  checkHash,
  decideRecord,
  formatRecord,
  RECORD_PATH,
  type RecordDecision,
  readCheckFiles,
} from './confirmation-record.ts';
import {type Confirmation, confirmCase, type Problem} from './observe.ts';
import {
  checkSandbox,
  prepareRun,
  runCase,
  type ShellUnderTest,
  selfTestSandbox,
  writeOverrides,
} from './run.ts';

/**
 * Reads the arguments, finds the shell pi's settings name and runs the check
 * in a temporary directory. Returns the process's exit status: 2 when the
 * check can't run or stops, 1 when the corpus doesn't fit together or a case
 * is unconfirmed, and 0 otherwise.
 */
export async function checkBash(
  args: string[],
  place: SettingsPlace,
): Promise<number> {
  const {values} = parseArgs({
    args,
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

  const lookup = findConfiguredShell(place);
  if (lookup.type === 'problem') {
    console.error(
      `${describeShellProblem(lookup.problem)}\nThe check runs nothing.`,
    );
    return 2;
  }

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'portcullis-probes-')));
  try {
    return await runCheck(root, cases, lookup.shell, only === undefined);
  } finally {
    if (values.keep) {
      console.log(`Kept the run's directory: ${root}`);
    } else {
      rmSync(root, {recursive: true, force: true});
    }
  }
}

/**
 * Prepares the stand-ins and the shell's builtin overrides in `root`, then
 * runs the cases. Returns the process's exit status: 2, running nothing,
 * when the shell can't list its builtins, since they'd run unrecorded.
 */
async function runCheck(
  root: string,
  cases: ProbeCase[],
  configured: ConfiguredShell,
  allCases: boolean,
): Promise<number> {
  const setup = prepareRun(root);
  const builtins = listBuiltins(configured);
  if (builtins === undefined) {
    console.error(
      `${configured.path} can't list its builtins with \`compgen -b\`; the check runs nothing.`,
    );
    return 2;
  }
  console.log(`Checking with ${configured.path}, bash ${configured.version}.`);
  const shell = {...configured, overrides: writeOverrides(setup, builtins)};
  return runCases(setup, cases, shell, allCases);
}

/**
 * Checks that the sandbox passes its startup check and that the check can
 * fail, then runs each case and writes the record when `decideRecord` says
 * to. Returns the process's exit status.
 */
async function runCases(
  setup: ReturnType<typeof prepareRun>,
  cases: ProbeCase[],
  shell: ShellUnderTest,
  allCases: boolean,
): Promise<number> {
  // The probe profile first, so a sandbox that can't start at all is
  // reported as such rather than as a self-test mismatch.
  const startup = await checkSandbox(setup, shell);
  if (startup.type === 'failed') {
    console.error(
      `The sandbox failed its startup check (${startup.reason}): ` +
        `${startup.detail}\nNo probe ran.`,
    );
    return 2;
  }
  const selfTest = await selfTestSandbox(setup, shell);
  if (selfTest.type === 'failed') {
    const {reported} = selfTest;
    console.error(
      `The sandbox's startup check should report ${selfTest.expected} for ` +
        `the ${selfTest.profile} profile, but ` +
        (reported.type === 'failed'
          ? `reports ${reported.reason}: ${reported.detail}`
          : 'passes it') +
        '\nNo probe ran.',
    );
    return 2;
  }
  const confirmed: Record<string, string> = {};
  let unconfirmed = 0;
  for (const [index, probe] of cases.entries()) {
    const result = await runCase(setup, shell, probe, index);
    if (result.type !== 'run') {
      console.error(stopMessage(probe, result));
      return 2;
    }
    const confirmation = confirmCase(probe, result.run);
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
    bash: shell.version,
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
  return unconfirmed === 0 ? 0 : 1;
}

/** Why the run left the record unchanged, for the person running the check. */
function keepMessage(
  reason: (RecordDecision & {type: 'keep'})['reason'],
): string {
  switch (reason) {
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
  result: Exclude<Awaited<ReturnType<typeof runCase>>, {type: 'run'}>,
): string {
  switch (result.type) {
    case 'sandbox-failed':
      return (
        `The sandbox failed to start for ${probe.id}: ${result.stderr}\n` +
        'The check stopped.'
      );
    case 'malformed-record':
      return (
        `A stand-in wrote a record with a malformed ${result.field} for ` +
        `${probe.id} (${result.file}). The check stopped.`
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
      return 'bash accepts the input, but the case expects an error';
    case 'rejected':
      return 'bash rejects the input, but the case expects parts';
    case 'crashed':
      return `bash crashed with ${problem.signal}`;
    case 'timed-out':
      return "bash didn't finish in time";
    case 'unexpected-command':
      return (
        'bash ran a command no part confirmed by bash expects: ' +
        JSON.stringify(problem.command)
      );
    case 'missing-command':
      return `bash ran nothing that fits part ${problem.path}`;
    case 'command-not-found':
      return `bash reported: ${problem.line}`;
    case 'unexpected-file':
      return `bash created ${problem.path}, which no redirection expects`;
    case 'missing-file':
      return `bash didn't create ${problem.path}`;
    default:
      return assertNever(problem);
  }
}

if (import.meta.main) {
  process.exitCode = await checkBash(process.argv.slice(2), thisCheckout());
}
