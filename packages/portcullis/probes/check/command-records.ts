// Turns what `recorder.pl` writes into the records `observe.ts` judges:
// paths relative to the probe's working directory, the run's own streams
// named as such, and only the environment the command got beyond the run's.

import {constants} from 'node:fs';
import {posix} from 'node:path';
import {isRecord} from '@dotconfig/shared/is-record';
import type {CommandRecord, FdTarget, OpenFd, OpenMode} from './observe.ts';

/** Where a probe ran, for reading its stand-ins' records. */
export type RunPlace = {
  /** The working directory, resolved, as the stand-ins report paths. */
  workDir: string;
  /** The files given to bash as its standard input, output and error. */
  standard: readonly [string, string, string];
  /** The environment the check gave bash. */
  env: Readonly<Record<string, string>>;
};

/**
 * Variables bash sets or changes in every command's environment, so they
 * aren't evidence of an assignment.
 */
const SHELL_VARIABLES: ReadonlySet<string> = new Set([
  'SHLVL',
  'PWD',
  'OLDPWD',
  '_',
]);

/** The file type bits of a `st_mode`. */
const S_IFMT = 0o170000;
const S_IFIFO = 0o010000;
const S_IFSOCK = 0o140000;

/**
 * How the names of the temporary files bash 3.2 writes heredocs to begin.
 * `recorder.pl`'s `is_stream` matches the same prefix.
 */
export const HEREDOC_FILE_PREFIX = 'sh-thd';

/**
 * How the names of the temporary files bash collects the output of
 * `${ …; }` substitutions in begin.
 */
const SUBSTITUTION_FILE_PREFIX = 'sh-nfc';

/** The bits of a descriptor's status flags that give its access mode. */
const ACCESS_MODE_BITS =
  constants.O_RDONLY | constants.O_WRONLY | constants.O_RDWR;

/** Why a stand-in's file couldn't be read as a record. */
export type RecordError = {
  type: 'malformed';
  /** The part of the record that doesn't fit the format. */
  field: string;
};

/** A stand-in's JSON as a record, or which field doesn't fit the format. */
export function toCommandRecord(
  raw: unknown,
  place: RunPlace,
):
  | {type: 'record'; record: CommandRecord}
  | {type: 'error'; error: RecordError} {
  if (!isRecord(raw)) {
    return {type: 'error', error: {type: 'malformed', field: 'record'}};
  }
  const {argv, env, fds, wrote} = raw;
  if (!Array.isArray(argv) || !argv.every((arg) => typeof arg === 'string')) {
    return {type: 'error', error: {type: 'malformed', field: 'argv'}};
  } else if (!isRecord(env)) {
    return {type: 'error', error: {type: 'malformed', field: 'env'}};
  } else if (!Array.isArray(fds)) {
    return {type: 'error', error: {type: 'malformed', field: 'fds'}};
  } else if (wrote !== undefined && typeof wrote !== 'string') {
    return {type: 'error', error: {type: 'malformed', field: 'wrote'}};
  }
  const extraEnv: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== 'string') {
      return {type: 'error', error: {type: 'malformed', field: 'env'}};
    }
    const textName = bytesToText(name);
    const textValue = bytesToText(value);
    if (!SHELL_VARIABLES.has(textName) && place.env[textName] !== textValue) {
      extraEnv[textName] = textValue;
    }
  }
  const open: OpenFd[] = [];
  for (const entry of fds) {
    const fd = toOpenFd(entry, place);
    if (fd === undefined) {
      return {type: 'error', error: {type: 'malformed', field: 'fds'}};
    }
    open.push(fd);
  }
  return {
    type: 'record',
    record: {
      argv: argv.map(bytesToText),
      env: extraEnv,
      fds: open,
      ...(wrote === undefined ? {} : {wrote: bytesToText(wrote)}),
    },
  };
}

/**
 * One descriptor from a stand-in's record, or nothing when the entry doesn't
 * fit the format.
 */
function toOpenFd(entry: unknown, place: RunPlace): OpenFd | undefined {
  if (!isRecord(entry)) {
    return undefined;
  }
  const {fd, mode, path, flags, content} = entry;
  if (typeof fd !== 'number' || typeof mode !== 'number') {
    return undefined;
  } else if (typeof path === 'string' && typeof flags !== 'number') {
    // The stand-in reads a descriptor's path and flags together.
    return undefined;
  }
  const file =
    typeof path === 'string' && typeof flags === 'number'
      ? {path: bytesToText(path), mode: openMode(flags)}
      : undefined;
  const read = typeof content === 'string' ? bytesToText(content) : undefined;
  return {fd, points: fdTarget(mode, file, read, place)};
}

/** How a descriptor was opened, from its status flags (`F_GETFL`). */
function openMode(flags: number): OpenMode {
  const access = flags & ACCESS_MODE_BITS;
  if (access === constants.O_RDWR) {
    return 'read-write';
  } else if (access === constants.O_WRONLY) {
    return (flags & constants.O_APPEND) === 0 ? 'write' : 'append';
  } else {
    return 'read';
  }
}

/**
 * What a descriptor points at, from its `st_mode` and, when the stand-in
 * could read them, its path and open mode.
 */
function fdTarget(
  statMode: number,
  file: {path: string; mode: OpenMode} | undefined,
  content: string | undefined,
  place: RunPlace,
): FdTarget {
  const kind = statMode & S_IFMT;
  const standard = file === undefined ? -1 : place.standard.indexOf(file.path);
  if (kind === S_IFIFO || kind === S_IFSOCK) {
    return content === undefined ? {type: 'stream'} : {type: 'stream', content};
  } else if (file === undefined) {
    return {type: 'other'};
  } else if (posix.basename(file.path).startsWith(HEREDOC_FILE_PREFIX)) {
    // Bash 3.2 writes a heredoc to a temporary file; bash 5 uses a pipe.
    return content === undefined
      ? {type: 'heredoc'}
      : {type: 'heredoc', content};
  } else if (posix.basename(file.path).startsWith(SUBSTITUTION_FILE_PREFIX)) {
    return {type: 'substitution-output'};
  } else if (standard === 0 || standard === 1 || standard === 2) {
    return {type: 'standard', fd: standard};
  } else {
    return {
      type: 'file',
      path: placePath(file.path, place.workDir),
      mode: file.mode,
    };
  }
}

/** A path relative to the working directory when it's inside it. */
function placePath(path: string, workDir: string): string {
  const relative = posix.relative(workDir, path);
  return relative.startsWith('../') || relative === '..' || relative === ''
    ? path
    : relative;
}

/**
 * Text from a string whose characters are bytes, as `recorder.pl` writes
 * them, decoded as UTF-8.
 */
function bytesToText(bytes: string): string {
  return Buffer.from(bytes, 'latin1').toString('utf8');
}
