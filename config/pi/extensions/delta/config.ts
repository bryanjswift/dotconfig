// Configuration for the Delta extension: the defaults, the optional user
// file `<agentDir>/delta.json`, the PI_DELTA switch, the repository's
// `.delta/settings.json`, and how they combine into a session's mode.
//
// Nothing here throws on bad input. A malformed file is reported through the
// returned warnings and the defaults (or, for `.delta/settings.json`, manual
// mode) are used instead.

import {readFileSync} from 'node:fs';
import path from 'node:path';

/** How a session syncs. `organization` only ever comes from `.delta/settings.json`. */
export type Mode = 'manual' | 'private' | 'organization';

export interface DeltaConfig {
  /** On unless the file or PI_DELTA turns it off. */
  enabled: boolean;
  /**
   * The mode for a Git checkout with a remote whose `.delta/settings.json`
   * is absent or names no mode. `manual`, so that a repository syncs only
   * once its settings file opts in.
   */
  defaultMode: 'manual' | 'private';
  /** The `delta` executable. */
  deltaBinary: string;
  /** `--source` for every producer command. `thread capture` accepts only `pi`. */
  source: string;
  /** Whether the footer shows the state as one symbol or in words, after `Δ`. */
  footer: 'symbol' | 'words';
  /** `--participate` name shown to collaborators while the watch runs. */
  participateName: string;
  /** `--acknowledge` for `thread append`. */
  acknowledge: 'server' | 'local';
  /** What happens to activity while paused. Only `queue` exists: it is journalled and sent on resume. */
  pausePolicy: 'queue';
  /** Whether other participants' activity is added to the agent's context. */
  remoteActivity: 'context' | 'off';
  /** Bytes of tool output per call sent to Delta. */
  toolOutputLimit: number;
  /**
   * Whether `delta blame` can name the tool call that changed a line. When on,
   * pi waits for one `delta thread capture start` before each tool call that
   * can write files (see `capture.ts`).
   */
  attributeEdits: boolean;
  /**
   * How often a reply is sent while it streams, at most, in milliseconds; 0
   * sends it only when it ends. Longer replies go less often (see
   * `streamInterval` in records.ts).
   */
  streamIntervalMs: number;
  /** Per-session state, journals and locks. */
  stateDir: string;
  /**
   * How long closing pi waits for unsent records to reach Delta. Only a slow
   * or new thread takes long; a session that can't send gives up at once.
   */
  shutdownFlushMs: number;
  /** Days before the files of a session that never got a thread are deleted. */
  journalRetentionDays: number;
  /**
   * Whether the conversations of `@nicknisi/pi-subagents` subagents started
   * while the session syncs are recorded as child threads of its thread
   * (see `subagents.ts`).
   */
  recordSubagents: boolean;
  /**
   * Whether the extension keeps a diagnostic log of what it did, with
   * nothing said in the session, in the state directory, and gives each
   * entry to pi's event bus (see `diagnostics.ts`).
   */
  diagnosticLog: boolean;
}

/**
 * The tool of `@nicknisi/pi-subagents` that runs subagents. While
 * `recordSubagents` is on, the session doesn't capture this call's edits:
 * overlapping captures are all credited, so each subagent edit, captured
 * against the subagent's own thread, would be credited to it too.
 */
export const SUBAGENT_TOOL = 'dispatch';

/**
 * Where `@nicknisi/pi-subagents` keeps its subagents' session files: under
 * `PI_SUBAGENTS_DIR`, when the environment sets it (`extensions/subagents.ts`
 * does, before any session starts). Undefined otherwise: they are then
 * among pi's own sessions, and only a subagent's saved state tells it apart.
 */
export function subagentSessionsDir(
  env: Record<string, string | undefined>,
): string | undefined {
  const root = env.PI_SUBAGENTS_DIR;
  return root ? path.resolve(root, 'sessions') : undefined;
}

/** The Delta recording contract this extension was written against. */
export const CONTRACT_VERSION = 8;

export function defaultConfig(agentDir: string): DeltaConfig {
  return {
    enabled: true,
    defaultMode: 'manual',
    deltaBinary: 'delta',
    source: 'pi',
    footer: 'symbol',
    participateName: 'pi',
    acknowledge: 'server',
    pausePolicy: 'queue',
    remoteActivity: 'context',
    toolOutputLimit: 100_000,
    attributeEdits: true,
    streamIntervalMs: 1000,
    stateDir: path.join(agentDir, 'delta'),
    shutdownFlushMs: 15_000,
    journalRetentionDays: 30,
    recordSubagents: true,
    diagnosticLog: true,
  };
}

export interface LoadConfigOptions {
  agentDir: string;
  env?: Record<string, string | undefined>;
  /** Defaults to `<agentDir>/delta.json`. */
  file?: string;
}

export interface LoadedConfig {
  config: DeltaConfig;
  warnings: string[];
}

/** Parses an on/off value. `undefined` when it is neither. */
export function parseSwitch(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const v = value.trim().toLowerCase();
  if (v === '1' || v === 'on' || v === 'true') return true;
  if (v === '0' || v === 'off' || v === 'false') return false;
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function loadConfig(options: LoadConfigOptions): LoadedConfig {
  const config = defaultConfig(options.agentDir);
  const warnings: string[] = [];
  const file = options.file ?? path.join(options.agentDir, 'delta.json');

  let raw: string | undefined;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      warnings.push(`Could not read ${file}: ${(err as Error).message}`);
    }
  }
  if (raw !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      warnings.push(
        `${file} is not valid JSON (${(err as Error).message}); using defaults`,
      );
    }
    if (parsed !== undefined && !isRecord(parsed)) {
      warnings.push(`${file} must hold a JSON object; using defaults`);
    } else if (isRecord(parsed)) {
      applyFile(config, parsed, file, options.agentDir, warnings);
    }
  }

  const env = options.env ?? {};
  const envSwitch = parseSwitch(env.PI_DELTA);
  if (envSwitch !== undefined) config.enabled = envSwitch;
  else if (env.PI_DELTA !== undefined && env.PI_DELTA !== '') {
    warnings.push(
      `PI_DELTA=${env.PI_DELTA} is not one of 1, on, true, 0, off, false; ignored`,
    );
  }
  return {config, warnings};
}

function applyFile(
  config: DeltaConfig,
  data: Record<string, unknown>,
  file: string,
  agentDir: string,
  warnings: string[],
): void {
  const bad = (key: string, expected: string) =>
    warnings.push(`${file}: "${key}" must be ${expected}; using the default`);
  const str = (key: string): string | undefined => {
    const v = data[key];
    if (v === undefined) return undefined;
    if (typeof v === 'string' && v.trim() !== '') return v;
    bad(key, 'a non-empty string');
    return undefined;
  };
  const oneOf = <T extends string>(
    key: string,
    values: readonly T[],
  ): T | undefined => {
    const v = data[key];
    if (v === undefined) return undefined;
    if (typeof v === 'string' && (values as readonly string[]).includes(v)) {
      return v as T;
    }
    bad(key, `one of ${values.join(', ')}`);
    return undefined;
  };

  if (data.enabled !== undefined) {
    if (typeof data.enabled === 'boolean') config.enabled = data.enabled;
    else bad('enabled', 'true or false');
  }
  config.defaultMode =
    oneOf('defaultMode', ['manual', 'private'] as const) ?? config.defaultMode;
  config.deltaBinary = str('deltaBinary') ?? config.deltaBinary;
  config.source = str('source') ?? config.source;
  config.participateName = str('participateName') ?? config.participateName;
  config.acknowledge =
    oneOf('acknowledge', ['server', 'local'] as const) ?? config.acknowledge;
  config.footer =
    oneOf('footer', ['symbol', 'words'] as const) ?? config.footer;
  config.pausePolicy =
    oneOf('pausePolicy', ['queue'] as const) ?? config.pausePolicy;
  config.remoteActivity =
    oneOf('remoteActivity', ['context', 'off'] as const) ??
    config.remoteActivity;
  if (data.attributeEdits !== undefined) {
    if (typeof data.attributeEdits === 'boolean') {
      config.attributeEdits = data.attributeEdits;
    } else bad('attributeEdits', 'true or false');
  }
  if (data.recordSubagents !== undefined) {
    if (typeof data.recordSubagents === 'boolean') {
      config.recordSubagents = data.recordSubagents;
    } else bad('recordSubagents', 'true or false');
  }
  if (data.diagnosticLog !== undefined) {
    if (typeof data.diagnosticLog === 'boolean') {
      config.diagnosticLog = data.diagnosticLog;
    } else bad('diagnosticLog', 'true or false');
  }
  if (data.toolOutputLimit !== undefined) {
    const v = data.toolOutputLimit;
    if (typeof v === 'number' && Number.isInteger(v) && v >= 1000) {
      config.toolOutputLimit = v;
    } else bad('toolOutputLimit', 'an integer of at least 1000');
  }
  if (data.streamIntervalMs !== undefined) {
    const v = data.streamIntervalMs;
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 60_000) {
      config.streamIntervalMs = v;
    } else bad('streamIntervalMs', 'an integer from 0 to 60000');
  }
  if (data.shutdownFlushMs !== undefined) {
    const v = data.shutdownFlushMs;
    if (
      typeof v === 'number' &&
      Number.isInteger(v) &&
      v >= 0 &&
      v <= 300_000
    ) {
      config.shutdownFlushMs = v;
    } else bad('shutdownFlushMs', 'an integer from 0 to 300000');
  }
  if (data.journalRetentionDays !== undefined) {
    const v = data.journalRetentionDays;
    if (typeof v === 'number' && Number.isInteger(v) && v >= 1) {
      config.journalRetentionDays = v;
    } else bad('journalRetentionDays', 'an integer of at least 1');
  }
  const stateDir = str('stateDir');
  if (stateDir) config.stateDir = path.resolve(agentDir, stateDir);
}

/**
 * The producer's external ID. Generation 0 is the bare session ID; a later
 * generation (after lost state or a `sequence_gap`) is a new producer and
 * therefore a new thread.
 */
export function externalIdFor(sessionId: string, generation: number): string {
  return generation === 0 ? sessionId : `${sessionId}.g${generation}`;
}

// ---------------------------------------------------------------------------
// .delta/settings.json

export type RepoSettings =
  | {kind: 'absent'}
  | {kind: 'valid'; mode?: Mode; organization?: string}
  | {kind: 'invalid'; reason: string};

/** Reads `<root>/.delta/settings.json`. Never writes it. */
export function readRepoSettings(root: string): RepoSettings {
  const file = path.join(root, '.delta', 'settings.json');
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return {kind: 'absent'};
    }
    return {kind: 'invalid', reason: `cannot read ${file}: ${String(err)}`};
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    return {
      kind: 'invalid',
      reason: `${file} is not valid JSON: ${(err as Error).message}`,
    };
  }
  if (!isRecord(data)) {
    return {kind: 'invalid', reason: `${file} must hold a JSON object`};
  }
  const threads = data.threads;
  if (threads === undefined) return {kind: 'valid'};
  if (!isRecord(threads)) {
    return {kind: 'invalid', reason: `${file}: "threads" must be an object`};
  }
  const result: {kind: 'valid'; mode?: Mode; organization?: string} = {
    kind: 'valid',
  };
  if (threads.mode !== undefined) {
    if (
      threads.mode !== 'manual' &&
      threads.mode !== 'private' &&
      threads.mode !== 'organization'
    ) {
      return {
        kind: 'invalid',
        reason: `${file}: "threads.mode" must be manual, private or organization`,
      };
    }
    result.mode = threads.mode;
  }
  if (threads.organization !== undefined) {
    if (
      typeof threads.organization !== 'string' ||
      threads.organization.trim() === ''
    ) {
      return {
        kind: 'invalid',
        reason: `${file}: "threads.organization" must be a non-empty string`,
      };
    }
    result.organization = threads.organization;
  }
  return result;
}

export interface ModeResolution {
  mode: Mode;
  /** From `.delta/settings.json`, when it names one. */
  organization?: string;
  /** Why this mode, for status. */
  reason: string;
}

/**
 * The session's mode. `hasRemote` is whether the working directory is inside
 * a Git checkout that has a remote.
 */
export function resolveMode(
  config: DeltaConfig,
  hasRemote: boolean,
  settings: RepoSettings,
): ModeResolution {
  if (!hasRemote) {
    return {mode: 'manual', reason: 'not in a Git checkout with a remote'};
  }
  if (settings.kind === 'invalid') {
    return {mode: 'manual', reason: settings.reason};
  }
  if (settings.kind === 'valid') {
    return {
      mode: settings.mode ?? config.defaultMode,
      organization: settings.organization,
      reason: settings.mode
        ? '.delta/settings.json'
        : 'default (.delta/settings.json sets no mode)',
    };
  }
  return {mode: config.defaultMode, reason: 'default'};
}
