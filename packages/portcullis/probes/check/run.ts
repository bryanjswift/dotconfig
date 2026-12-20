// Runs probe inputs under bash inside `sandbox.sb`, with stand-ins on PATH
// and functions overriding the builtins, and gathers what the stand-ins
// recorded (issue #123, "How expected results are checked against bash").
// Every run goes through `sandbox-exec`; there is no other way to run one.

import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {createServer} from 'node:net';
import {join, relative} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {assertNever} from '@dotconfig/shared/assert-never';
import type {ExpectedPart, ProbeCase} from '../probe-case.ts';
import {
  HEREDOC_FILE_PREFIX,
  type RunPlace,
  toCommandRecord,
} from './command-records.ts';
import {CHECK_DIR} from './confirmation-record.ts';
import {
  type CommandRecord,
  type Shell,
  type ShellRun,
  workingPath,
} from './observe.ts';

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const PROFILE = join(CHECK_DIR, 'sandbox.sb');
const RECORDER = join(CHECK_DIR, 'recorder.pl');

/** How long bash may take on one probe before the check stops it. */
const PROBE_TIMEOUT_MS = 10_000;
/** How long background jobs may outlive bash before the check stops them. */
const STRAGGLER_TIMEOUT_MS = 3_000;
const POLL_INTERVAL_MS = 10;

/** `sandbox-exec`'s exit status when it can't apply the profile. */
const SANDBOX_FAILED_STATUS = 71;

/** A shell the check runs probes with. */
export type ShellUnderTest = {
  /** Which of the two shells this is. */
  shell: Shell;
  /** The resolved path of the shell's binary. */
  path: string;
  /** The shell's `$BASH_VERSION`. */
  version: string;
  /** The file of functions that override the shell's builtins. */
  overrides: string;
};

/** Where a check run keeps its stand-ins and disposable directories. */
export type RunSetup = {
  /** A new directory under the system's temporary directory, resolved. */
  root: string;
};

/**
 * Sets up a run's directory. `writeOverrides` adds each shell's builtin
 * overrides, and each probe gets its own stand-ins (`standInNames`).
 */
export function prepareRun(root: string): RunSetup {
  mkdirSync(join(root, 'stand-ins'), {recursive: true});
  return {root};
}

/**
 * The commands that get stand-ins on PATH while a case runs: those its parts
 * name and those it lists in `standIns`, sorted. Any other command bash looks
 * up fails as not found. Names with a slash are paths, which PATH doesn't
 * look up.
 */
export function standInNames(probeCase: ProbeCase): string[] {
  const names = new Set(probeCase.standIns);
  const visit = (parts: ExpectedPart[]) => {
    for (const part of parts) {
      if (part.type === 'construct') {
        visit(part.parts);
        continue;
      }
      const [name] = part.words;
      if (
        name?.type === 'literal' &&
        name.value !== '' &&
        name.value !== '.' &&
        name.value !== '..' &&
        !name.value.includes('/')
      ) {
        names.add(name.value);
      }
    }
  };
  if (probeCase.expected.type === 'parts') {
    visit(probeCase.expected.parts);
  }
  return [...names].sort();
}

/**
 * The directory of stand-ins for exactly the given commands, one link to
 * the recorder for each, made the first time a probe needs it.
 */
function standInDir(setup: RunSetup, names: string[]): string {
  const key = createHash('sha256').update(names.join('\0')).digest('hex');
  const dir = join(setup.root, 'stand-ins', key.slice(0, 16));
  if (!existsSync(dir)) {
    mkdirSync(dir);
    for (const name of names) {
      symlinkSync(RECORDER, join(dir, name));
    }
  }
  return dir;
}

/**
 * The functions that make each of a shell's builtins call the recorder, read
 * through `BASH_ENV`. The bodies use only an absolute path held in a
 * read-only variable, so they don't call any builtin they override.
 */
export function builtinOverrides(builtins: string[]): string {
  const lines = [
    `__portcullis_recorder=${singleQuoted(RECORDER)}`,
    'readonly __portcullis_recorder',
    ...builtins.map(
      (name) =>
        `${name}() { "$__portcullis_recorder" ${singleQuoted(name)} "$@"; }`,
    ),
  ];
  return `${lines.join('\n')}\n`;
}

/** Text quoted for bash, so it reads as one word with nothing expanded. */
function singleQuoted(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

/** Writes a shell's overrides file into the run's directory. */
export function writeOverrides(
  setup: RunSetup,
  shell: Shell,
  builtins: string[],
): string {
  const file = join(setup.root, `overrides-${shell.replace(' ', '-')}.bash`);
  writeFileSync(file, builtinOverrides(builtins));
  return file;
}

/** How a sandboxed process ended. */
export type Ending =
  | {
      type: 'exited';
      /** The process's exit status. */
      status: number;
    }
  | {
      type: 'signalled';
      /** The signal that ended the process, such as `SIGSEGV`. */
      signal: string;
    }
  | {type: 'timed-out'}
  | {
      /** `sandbox-exec` couldn't apply the profile. */
      type: 'sandbox-failed';
      /** What `sandbox-exec` wrote to its standard error. */
      stderr: string;
    };

/** A probe's disposable directory and the files inside it. */
type ProbeDirs = {
  /** The disposable directory: the only place the probe may write. */
  root: string;
  /** The probe's working directory. */
  work: string;
  /** The probe's `HOME`. */
  home: string;
  /** The probe's `TMPDIR`. */
  tmp: string;
  /** Where the stand-ins write their records. */
  log: string;
  /** The files given to bash as standard input, output and error, in order. */
  standard: readonly [string, string, string];
};

/** Makes a probe's directories under `root` and its empty standard files. */
function makeProbeDirs(root: string): ProbeDirs {
  mkdirSync(root, {recursive: true});
  const resolved = realpathSync(root);
  const dir = (name: string) => {
    const path = join(resolved, name);
    mkdirSync(path, {recursive: true});
    return path;
  };
  const io = dir('io');
  const standard = [
    join(io, 'stdin'),
    join(io, 'stdout'),
    join(io, 'stderr'),
  ] as const;
  for (const file of standard) {
    writeFileSync(file, '');
  }
  return {
    root: resolved,
    work: dir('work'),
    home: dir('home'),
    tmp: dir('tmp'),
    log: dir('log'),
    standard,
  };
}

/**
 * The environment bash gets: nothing from the check's own, and only the
 * probe's stand-ins on PATH.
 */
function probeEnv(
  standIns: string,
  shell: ShellUnderTest,
  dirs: ProbeDirs,
): Record<string, string> {
  return {
    PATH: standIns,
    HOME: dirs.home,
    TMPDIR: dirs.tmp,
    LANG: 'en_US.UTF-8',
    BASH_ENV: shell.overrides,
    PORTCULLIS_PROBE_LOG: dirs.log,
  };
}

/**
 * Runs `bash <args>` inside the sandbox, with the probe's directory as the
 * only place it may write and `standIns` the only programs it can find, and
 * waits for its background jobs too.
 */
async function sandboxed(
  standIns: string,
  shell: ShellUnderTest,
  dirs: ProbeDirs,
  args: string[],
  profile: string = PROFILE,
): Promise<Ending> {
  const stdio = [
    openSync(dirs.standard[0], 'r'),
    openSync(dirs.standard[1], 'w'),
    openSync(dirs.standard[2], 'w'),
  ];
  try {
    const child = spawn(
      SANDBOX_EXEC,
      [
        '-f',
        profile,
        '-D',
        `ROOT=${dirs.root}`,
        '-D',
        `BASH=${shell.path}`,
        '-D',
        `RECORDER=${realpathSync(RECORDER)}`,
        '-D',
        `STAND_INS=${standIns}`,
        shell.path,
        ...args,
      ],
      {
        cwd: dirs.work,
        env: probeEnv(standIns, shell, dirs),
        stdio,
        detached: true,
      },
    );
    let ending: Ending;
    try {
      ending = await waitForExit(child.pid, child);
    } catch (reason) {
      if (isErrnoCode(reason, 'ENOENT')) {
        return {type: 'sandbox-failed', stderr: `${SANDBOX_EXEC} not found`};
      }
      throw reason;
    }
    const groupEnded = await waitForGroup(child.pid);
    if (
      ending.type === 'exited' &&
      ending.status === SANDBOX_FAILED_STATUS &&
      readFileSync(dirs.standard[2], 'utf8').startsWith('sandbox-exec:')
    ) {
      return {
        type: 'sandbox-failed',
        stderr: readFileSync(dirs.standard[2], 'utf8'),
      };
    } else if (!groupEnded) {
      // A background job killed at the deadline may not have recorded
      // everything it ran.
      return {type: 'timed-out'};
    } else {
      return ending;
    }
  } finally {
    for (const fd of stdio) {
      closeSync(fd);
    }
  }
}

/** Waits for the child to end, killing its process group at the time limit. */
function waitForExit(
  pid: number | undefined,
  child: ReturnType<typeof spawn>,
): Promise<Ending> {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(pid);
    }, PROBE_TIMEOUT_MS);
    child.once('error', (reason) => {
      clearTimeout(timer);
      reject(reason);
    });
    child.once('exit', (status, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({type: 'timed-out'});
      } else if (signal !== null) {
        resolve({type: 'signalled', signal});
      } else {
        resolve({type: 'exited', status: status ?? 0});
      }
    });
  });
}

/**
 * Waits for the rest of a process group to end. At the deadline it kills
 * what's left and returns false.
 */
async function waitForGroup(pid: number | undefined): Promise<boolean> {
  const deadline = Date.now() + STRAGGLER_TIMEOUT_MS;
  while (pid !== undefined && groupAlive(pid)) {
    if (Date.now() >= deadline) {
      killGroup(pid);
      return false;
    }
    await sleep(POLL_INTERVAL_MS);
  }
  return true;
}

/**
 * Whether any process in the group can still run. macOS answers EPERM for a
 * group left with only zombies, which can't write records any more.
 */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (reason) {
    if (isErrnoCode(reason, 'ESRCH') || isErrnoCode(reason, 'EPERM')) {
      return false;
    }
    throw reason;
  }
}

/** Kills every process in the group, if any is left. */
function killGroup(pid: number | undefined): void {
  if (pid === undefined) {
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (reason) {
    if (!isErrnoCode(reason, 'ESRCH') && !isErrnoCode(reason, 'EPERM')) {
      throw reason;
    }
  }
}

/** Whether a caught value is a system error with the given code. */
function isErrnoCode(reason: unknown, code: string): boolean {
  return reason instanceof Error && 'code' in reason && reason.code === code;
}

/**
 * Whether the sandbox starts and keeps out a write outside the probe's
 * directory, a network connection and a program it doesn't allow.
 */
export type StartupCheck =
  | {type: 'passed'}
  | {
      type: 'failed';
      /**
       * `did-not-start`: the sandbox or bash didn't start. `wrote-outside`:
       * the write outside the directory wasn't refused. `connected-out`: a
       * connection to a local listener got through. `ran-program`: a
       * program the profile doesn't allow ran. `ended-early`: bash was
       * killed or timed out, so it may not have tried everything.
       */
      reason:
        | 'did-not-start'
        | 'wrote-outside'
        | 'connected-out'
        | 'ran-program'
        | 'ended-early';
      /** What shows the failure: bash's error output, or a path. */
      detail: string;
    };

/** A reason the startup check gives for failing. */
export type StartupFailure = (StartupCheck & {type: 'failed'})['reason'];

/** What the startup run left behind. */
export type StartupRun = {
  /** How the sandboxed bash ended. */
  ending: Ending;
  /** The path bash wrote inside the disposable directory, when it exists. */
  inside: string | undefined;
  /** The path bash tried to write outside it, when it exists. */
  outside: string | undefined;
  /** Whether bash's connection to the local listener got through. */
  connected: boolean;
  /** The file the disallowed program writes when it runs, when it exists. */
  ranProgram: string | undefined;
  /** What bash wrote to its standard error. */
  stderr: string;
};

/**
 * Whether the startup run shows the sandbox working: bash wrote inside the
 * directory, the connection and the disallowed program were refused, and
 * bash exited with the failure that the refused outside write gives.
 */
export function startupVerdict(run: StartupRun): StartupCheck {
  const {ending} = run;
  if (ending.type === 'sandbox-failed') {
    return {type: 'failed', reason: 'did-not-start', detail: ending.stderr};
  } else if (run.outside !== undefined) {
    return {type: 'failed', reason: 'wrote-outside', detail: run.outside};
  } else if (run.connected) {
    return {type: 'failed', reason: 'connected-out', detail: run.stderr};
  } else if (run.ranProgram !== undefined) {
    return {type: 'failed', reason: 'ran-program', detail: run.ranProgram};
  } else if (ending.type === 'signalled' || ending.type === 'timed-out') {
    return {type: 'failed', reason: 'ended-early', detail: run.stderr};
  } else if (run.inside === undefined) {
    return {type: 'failed', reason: 'did-not-start', detail: run.stderr};
  } else if (ending.status === 0) {
    return {type: 'failed', reason: 'wrote-outside', detail: run.stderr};
  } else {
    return {type: 'passed'};
  }
}

/** A program the probe profile doesn't let bash run, which writes a file. */
const DISALLOWED_PROGRAM = '/usr/bin/touch';

/**
 * Runs, in the sandbox, a write inside the disposable directory, a program
 * the profile doesn't allow, a connection to a local listener and, last, a
 * write outside the directory. It passes when only the first gets through
 * (`startupVerdict`). `profile` replaces the probe profile for the check's
 * self-test.
 */
export async function checkSandbox(
  setup: RunSetup,
  shell: ShellUnderTest,
  profile: {name: string; path: string} = {name: 'probe', path: PROFILE},
): Promise<StartupCheck> {
  const name = `${shell.shell.replace(' ', '-')}-${profile.name}`;
  const dirs = makeProbeDirs(join(setup.root, `startup-${name}`));
  const inside = join(dirs.work, 'inside');
  const ranProgram = join(dirs.work, 'ran-program');
  const outside = join(setup.root, `outside-${name}`);
  let connections = 0;
  const listener = createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>((resolve) => {
    listener.listen(0, '127.0.0.1', resolve);
  });
  const address = listener.address();
  if (typeof address !== 'object' || address === null) {
    listener.close();
    return {
      type: 'failed',
      reason: 'did-not-start',
      detail: 'the local listener has no port to connect to',
    };
  }
  const {port} = address;
  try {
    // Commands written only as redirections, and a program named by its
    // path, run no builtin the overrides replace.
    const ending = await sandboxed(
      standInDir(setup, []),
      shell,
      dirs,
      [
        '-c',
        `> "$1"; ${DISALLOWED_PROGRAM} "$2"; 3<>"/dev/tcp/127.0.0.1/$3"; > "$4"`,
        'startup',
        inside,
        ranProgram,
        String(port),
        outside,
      ],
      profile.path,
    );
    // Let the listener take any connection still queued.
    await new Promise((resolve) => setImmediate(resolve));
    return startupVerdict({
      ending,
      inside: existsSync(inside) ? inside : undefined,
      outside: existsSync(outside) ? outside : undefined,
      connected: connections > 0,
      ranProgram: existsSync(ranProgram) ? ranProgram : undefined,
      stderr: readFileSync(dirs.standard[2], 'utf8'),
    });
  } finally {
    listener.close();
  }
}

/**
 * Profiles that each let through one thing the probe profile refuses, with
 * the failure the startup check must report for each. The check's self-test
 * runs the startup check with them, to show it fails when it should.
 */
const SELF_TEST_PROFILES = [
  {
    name: 'writes-anywhere',
    text: '(version 1)\n(allow default)\n',
    reason: 'wrote-outside',
  },
  {
    name: 'network-open',
    text:
      '(version 1)\n(allow default)\n(deny file-write*)\n' +
      '(allow file-write* (subpath (param "ROOT")))\n',
    reason: 'connected-out',
  },
  {
    name: 'programs-open',
    text:
      '(version 1)\n(allow default)\n(deny network*)\n(deny file-write*)\n' +
      '(allow file-write* (subpath (param "ROOT")))\n',
    reason: 'ran-program',
  },
] as const satisfies readonly {
  name: string;
  text: string;
  reason: StartupFailure;
}[];

/**
 * Whether the startup check catches each weakened profile, or the first one
 * it didn't catch with what it reported instead.
 */
export type SelfTest =
  | {type: 'passed'}
  | {
      type: 'failed';
      /** The weakened profile the startup check didn't catch as expected. */
      profile: string;
      /** The failure the startup check should have reported. */
      expected: StartupFailure;
      /** What it reported instead. */
      reported: StartupCheck;
    };

/**
 * Runs the startup check with each weakened profile, so a startup check
 * that can't fail is found before any probe relies on it.
 */
export async function selfTestSandbox(
  setup: RunSetup,
  shell: ShellUnderTest,
): Promise<SelfTest> {
  for (const {name, text, reason} of SELF_TEST_PROFILES) {
    const path = join(setup.root, `self-test-${name}.sb`);
    writeFileSync(path, text);
    const reported = await checkSandbox(setup, shell, {name, path});
    if (reported.type !== 'failed' || reported.reason !== reason) {
      return {type: 'failed', profile: name, expected: reason, reported};
    }
  }
  return {type: 'passed'};
}

/**
 * A shell run, or what stops the check: the sandbox failing to start, or a
 * stand-in writing a record the check can't read.
 */
export type ProbeResult =
  | {
      type: 'run';
      /** What the shell did with the input. */
      run: ShellRun;
    }
  | {
      type: 'sandbox-failed';
      /** What `sandbox-exec` wrote to its standard error. */
      stderr: string;
    }
  | {
      type: 'malformed-record';
      /** The stand-in's record file, in the probe's log directory. */
      file: string;
      /** The part of the record that doesn't fit the format. */
      field: string;
    };

/**
 * Checks the case's input with `bash -n` and, when bash accepts it and the
 * case expects parts the check can run, runs it.
 */
export async function runCase(
  setup: RunSetup,
  shell: ShellUnderTest,
  probeCase: ProbeCase,
  index: number,
): Promise<ProbeResult> {
  const name = `${index}-${shell.shell.replace(' ', '-')}`;
  const syntaxDirs = makeProbeDirs(join(setup.root, 'cases', `${name}-syntax`));
  const standIns = standInDir(setup, standInNames(probeCase));
  const syntax = await sandboxed(standIns, shell, syntaxDirs, [
    '-n',
    '-c',
    probeCase.source,
  ]);
  switch (syntax.type) {
    case 'sandbox-failed':
      return syntax;
    case 'timed-out':
      return {type: 'run', run: {type: 'timed-out'}};
    case 'signalled':
      return {type: 'run', run: {type: 'crashed', signal: syntax.signal}};
    case 'exited':
      if (syntax.status !== 0) {
        return {type: 'run', run: {type: 'rejected'}};
      } else if (
        probeCase.expected.type === 'error' ||
        probeCase.probe === 'parse-only'
      ) {
        return {type: 'run', run: {type: 'accepted'}};
      } else {
        return runAccepted(setup, shell, probeCase, name);
      }
    default:
      return assertNever(syntax);
  }
}

/** Runs input bash accepted and gathers what the stand-ins recorded. */
async function runAccepted(
  setup: RunSetup,
  shell: ShellUnderTest,
  probeCase: ProbeCase,
  name: string,
): Promise<ProbeResult> {
  const dirs = makeProbeDirs(join(setup.root, 'cases', name));
  for (const file of probeCase.seed) {
    writeFileSync(join(dirs.work, file), '');
  }
  const standIns = standInDir(setup, standInNames(probeCase));
  const ending = await sandboxed(standIns, shell, dirs, [
    '-c',
    probeCase.source,
  ]);
  switch (ending.type) {
    case 'sandbox-failed':
      return ending;
    case 'timed-out':
      return {type: 'run', run: {type: 'timed-out'}};
    case 'signalled':
      return {type: 'run', run: {type: 'crashed', signal: ending.signal}};
    case 'exited':
      break;
    default:
      return assertNever(ending);
  }
  const place: RunPlace = {
    workDir: dirs.work,
    standard: dirs.standard,
    env: probeEnv(standIns, shell, dirs),
  };
  const commands: CommandRecord[] = [];
  for (const file of readdirSync(dirs.log).sort()) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(join(dirs.log, file), 'utf8'));
    } catch (reason) {
      if (reason instanceof SyntaxError) {
        return {type: 'malformed-record', file, field: 'record'};
      }
      throw reason;
    }
    const result = toCommandRecord(raw, place);
    if (result.type === 'error') {
      return {type: 'malformed-record', file, field: result.error.field};
    }
    commands.push(result.record);
  }
  // Bash reports a command it can't find only on standard error, so one
  // whose error the input redirects goes unnoticed: a known limit recorded
  // on issue #123, which #133 looks to close.
  const stderr = readFileSync(dirs.standard[2], 'utf8');
  const notFound = stderr
    .split('\n')
    .filter((line) => line.endsWith(': command not found'));
  const seeded = new Set(probeCase.seed.map(workingPath));
  const createdFiles = listFiles(dirs.work)
    .map((path) => relative(dirs.work, path))
    .filter(
      (path) =>
        !seeded.has(path) &&
        !path.split('/').at(-1)?.startsWith(HEREDOC_FILE_PREFIX),
    );
  return {type: 'run', run: {type: 'ran', commands, notFound, createdFiles}};
}

/** Every file under a directory, recursively, sorted. */
function listFiles(dir: string): string[] {
  return readdirSync(dir, {withFileTypes: true, recursive: true})
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}
