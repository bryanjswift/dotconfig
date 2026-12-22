// The confirmation record (issue #123, "When the check runs"): hashes of
// every input to the check against bash and the shell's version, with no
// timestamps, so a rerun with the same inputs writes the same file.
// `check-bash.ts` writes it and `test/probes/confirmation.test.ts` reads it.

import {createHash} from 'node:crypto';
import {readdirSync, readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, isAbsolute, join, relative} from 'node:path';
import {isRecord} from '@dotconfig/shared/is-record';
import type {ProbeCase} from '../probe-case.ts';
import type {ShellLookup, ShellProblem} from './configured-shell.ts';

/** What a run of the check against bash confirmed. */
export type ConfirmationRecord = {
  /** The configured shell's `$BASH_VERSION` during the run. */
  bash: string;
  /** The hash of the check's own files: its code, stand-in and profile. */
  check: string;
  /** For each case bash confirmed, the hash of the case and its marks. */
  cases: Record<string, string>;
};

/** One of the check's own files and its content. */
export type CheckFile = {
  /** The file's name, without its directory. */
  name: string;
  /** The file's bytes. */
  content: Buffer;
};

/** The hash of a case, its expected result and its marks. */
export function caseHash(probeCase: ProbeCase): string {
  return sha256(canonicalJson(probeCase));
}

/**
 * JSON with each object's keys sorted, so equal values give equal text
 * whatever order their properties were written in.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    isRecord(item)
      ? Object.fromEntries(
          Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : item,
  );
}

/** The hash of the check's files, by name and content. */
export function checkHash(files: CheckFile[]): string {
  const lines = [...files]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((file) => `${file.name}\0${sha256(file.content)}\n`);
  return sha256(lines.join(''));
}

/** The directory holding the check's own files. */
export const CHECK_DIR = import.meta.dirname;

/**
 * The check's own files: everything in this directory but tests, which don't
 * change what the check does, and the shared modules outside `probes/` they
 * import at run time, such as `@dotconfig/shared/is-record`. Other files under
 * `probes/` build the cases, which `caseHash` covers. A shared module is
 * named by its path from this directory.
 */
export function readCheckFiles(dir: string = CHECK_DIR): CheckFile[] {
  const own = readdirSync(dir, {withFileTypes: true})
    .filter((entry) => entry.isFile() && !entry.name.endsWith('.test.ts'))
    .map((entry) => join(dir, entry.name));
  const probes = dirname(dir);
  const shared = new Set<string>();
  const visit = (file: string) => {
    if (!file.endsWith('.ts')) {
      return;
    }
    for (const specifier of runtimeImports(readFileSync(file, 'utf8'))) {
      const target = createRequire(file).resolve(specifier);
      const fromProbes = relative(probes, target);
      const outside = fromProbes.startsWith('..') || isAbsolute(fromProbes);
      if (outside && !shared.has(target)) {
        shared.add(target);
        visit(target);
      }
    }
  };
  for (const file of own) {
    visit(file);
  }
  return [...own, ...shared].map((path) => ({
    name: relative(dir, path),
    content: readFileSync(path),
  }));
}

/**
 * An `import` statement: its clause, when it has one, and the module it
 * names.
 */
const IMPORT_STATEMENT = /^import\s+(?:([\s\S]*?)\s+from\s+)?'([^']+)';/gm;

/**
 * The local modules a source file imports at run time. An `import type`
 * statement is left out, since it changes nothing the module does.
 */
export function runtimeImports(source: string): string[] {
  const specifiers: string[] = [];
  for (const [, clause, specifier] of source.matchAll(IMPORT_STATEMENT)) {
    if (
      (specifier?.startsWith('.') || specifier?.startsWith('@dotconfig/')) &&
      (clause === undefined || !clause.startsWith('type '))
    ) {
      specifiers.push(specifier);
    }
  }
  return specifiers;
}

/** The record committed next to the cases. */
export const RECORD_PATH = join(CHECK_DIR, '..', 'confirmation.json');

/** Why a record file can't be read. */
export type RecordProblem = {
  type: 'malformed';
  /** The part of the record that doesn't fit the format. */
  field: string;
};

/** A record from its file's text, or the field that doesn't fit. */
export function parseRecord(
  text: string,
):
  | {type: 'record'; record: ConfirmationRecord}
  | {type: 'error'; problem: RecordProblem} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (reason) {
    if (reason instanceof SyntaxError) {
      return {type: 'error', problem: {type: 'malformed', field: 'record'}};
    }
    throw reason;
  }
  if (!isRecord(parsed)) {
    return {type: 'error', problem: {type: 'malformed', field: 'record'}};
  }
  const {bash, check, cases} = parsed;
  if (typeof bash !== 'string') {
    return {type: 'error', problem: {type: 'malformed', field: 'bash'}};
  } else if (typeof check !== 'string') {
    return {type: 'error', problem: {type: 'malformed', field: 'check'}};
  } else if (!isRecord(cases)) {
    return {type: 'error', problem: {type: 'malformed', field: 'cases'}};
  }
  const hashes: Record<string, string> = {};
  for (const [id, hash] of Object.entries(cases)) {
    if (typeof hash !== 'string') {
      return {
        type: 'error',
        problem: {type: 'malformed', field: `cases.${id}`},
      };
    }
    hashes[id] = hash;
  }
  return {
    type: 'record',
    record: {bash, check, cases: hashes},
  };
}

/** A run of the check against bash that checked every case it was given. */
export type FinishedRun = {
  /** The configured shell's `$BASH_VERSION`. */
  bash: string;
  /** Whether the run was given every case, not only those named by `--case`. */
  full: boolean;
  /** The hash of the check's own files. */
  check: string;
  /** The hash of each case bash confirmed, by id. */
  confirmed: Record<string, string>;
  /** How many cases the run left unconfirmed. */
  unconfirmed: number;
};

/**
 * Whether a run writes the record: only a full run that confirms every case
 * does. Any other run keeps the committed record.
 */
export type RecordDecision =
  | {type: 'write'; record: ConfirmationRecord}
  | {type: 'keep'; reason: 'some-cases' | 'unconfirmed'};

/** What a finished run does with the record. */
export function decideRecord(run: FinishedRun): RecordDecision {
  if (!run.full) {
    return {type: 'keep', reason: 'some-cases'};
  } else if (run.unconfirmed > 0) {
    return {type: 'keep', reason: 'unconfirmed'};
  } else {
    return {
      type: 'write',
      record: {bash: run.bash, check: run.check, cases: run.confirmed},
    };
  }
}

/** What `node --test` has to judge the committed record by. */
export type RecordInputs = {
  /** The record file's text, or nothing when the file doesn't exist. */
  text: string | undefined;
  /** The hash of the check's files as they are now. */
  check: string;
  /**
   * The shell pi is configured with, or nothing off macOS, where the check
   * can't run and the record's version is trusted.
   */
  configured: ShellLookup | undefined;
};

/** Why the committed record confirms no case. */
export type RecordFailure =
  | {type: 'missing'}
  | {
      type: 'malformed';
      /** The part of the record that doesn't fit the format. */
      field: string;
    }
  | {type: 'check-changed'}
  | {
      /** The check couldn't run with the shell pi is configured with. */
      type: 'shell-unusable';
      /** What's wrong with the shell. */
      problem: ShellProblem;
    }
  | {
      type: 'shell-changed';
      /** The configured shell's version. */
      configured: string;
      /** The version the record holds. */
      recorded: string;
    };

/**
 * The committed record when it holds for the check and the configured
 * shell, or why it confirms no case. Each case it holds is confirmed when
 * its hash matches (`caseHash`).
 */
export function checkRecord(
  inputs: RecordInputs,
):
  | {type: 'record'; record: ConfirmationRecord}
  | {type: 'failure'; failure: RecordFailure} {
  if (inputs.text === undefined) {
    return {type: 'failure', failure: {type: 'missing'}};
  }
  const parsed = parseRecord(inputs.text);
  if (parsed.type === 'error') {
    return {
      type: 'failure',
      failure: {type: 'malformed', field: parsed.problem.field},
    };
  }
  const {record} = parsed;
  if (record.check !== inputs.check) {
    return {type: 'failure', failure: {type: 'check-changed'}};
  }
  const {configured} = inputs;
  if (configured === undefined) {
    return {type: 'record', record};
  } else if (configured.type === 'problem') {
    return {
      type: 'failure',
      failure: {type: 'shell-unusable', problem: configured.problem},
    };
  } else if (configured.shell.version !== record.bash) {
    return {
      type: 'failure',
      failure: {
        type: 'shell-changed',
        configured: configured.shell.version,
        recorded: record.bash,
      },
    };
  } else {
    return {type: 'record', record};
  }
}

/** A record's file text: canonical JSON, indented, ending in a newline. */
export function formatRecord(record: ConfirmationRecord): string {
  return `${JSON.stringify(JSON.parse(canonicalJson(record)), null, 2)}\n`;
}

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}
