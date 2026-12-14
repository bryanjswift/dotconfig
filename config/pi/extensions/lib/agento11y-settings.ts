// agento11y's settings, read the way @grafana/agento11y-pi reads them
// (loadSettings), and whether and where they say metrics go (resolveOtlp).
//
// These rules are copied from agento11y-pi 0.28.0 (and its SDK). An update
// can change them without breaking anything here; the pi-subagent-telemetry
// skill (.agents/skills/pi-subagent-telemetry) says how to match them again.

import {execFile} from 'node:child_process';
import {readFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {isRecord} from './is-record.ts';

function configRoot(): string {
  const xdg = (process.env.XDG_CONFIG_HOME ?? '').trim();
  return xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), '.config');
}

function unquote(value: string): string {
  const v = value.trim();
  if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.endsWith(v[0]))
    return v.slice(1, -1);
  return v;
}

/** config.env, or the older sigil one when only that exists. */
function readConfigEnv(): Record<string, string> {
  for (const app of ['agento11y', 'sigil']) {
    let text: string;
    try {
      text = readFileSync(path.join(configRoot(), app, 'config.env'), 'utf8');
    } catch {
      continue;
    }
    const env: Record<string, string> = {};
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim().replace(/^export\s+/, '');
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      env[line.slice(0, eq).trim()] = unquote(line.slice(eq + 1));
    }
    return env;
  }
  return {};
}

/**
 * agento11y's settings. A non-empty environment variable wins over
 * config.env, and an empty value counts as unset.
 */
export type Settings = {
  /** `AGENTO11Y_<suffix>`, or the older `SIGIL_<suffix>` when that's unset. */
  get(suffix: string): string | undefined;
  /** The setting named exactly `key`, such as `OTEL_EXPORTER_OTLP_HEADERS`. */
  plain(key: string): string | undefined;
};

/**
 * Reads `agento11y/config.env` in `$XDG_CONFIG_HOME` (when it's an absolute
 * path) or `~/.config`, or `sigil/config.env` there when only that exists.
 * The file is read now; the environment is read at each lookup.
 */
export function loadSettings(): Settings {
  const file = readConfigEnv();
  const lookup = (key: string) => {
    const shell = process.env[key]?.trim();
    if (shell) return shell;
    const saved = file[key]?.trim();
    return saved || undefined;
  };
  return {
    get: (suffix) => lookup(`AGENTO11Y_${suffix}`) ?? lookup(`SIGIL_${suffix}`),
    plain: lookup,
  };
}

/** Whether a setting is on: `1`, `true`, `yes` or `on`, in any case. */
export function isTrue(value: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (value ?? '').trim().toLowerCase(),
  );
}

function parseHeaders(raw: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const pair of (raw ?? '').split(',')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const key = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (key && value) headers[key] = value;
  }
  return headers;
}

function otlpHeaders(
  settings: Settings,
  tenant: string,
  token: string,
): Record<string, string> {
  const headers = parseHeaders(settings.plain('OTEL_EXPORTER_OTLP_HEADERS'));
  const hasAuth = Object.keys(headers).some(
    (key) => key.toLowerCase() === 'authorization',
  );
  if (tenant && token && !hasAuth) {
    headers.Authorization = `Basic ${Buffer.from(`${tenant}:${token}`).toString('base64')}`;
  }
  return headers;
}

function isLoopbackHttp(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    return (
      url.protocol === 'http:' &&
      (host === 'localhost' || host === '::1' || host.startsWith('127.'))
    );
  } catch {
    return false;
  }
}

/** The URL of the OTLP metrics endpoint, and the headers to send it. */
type Otlp = {metricsUrl: string; headers: Record<string, string>};

async function localReceiver(settings: Settings): Promise<string> {
  const bin = settings.get('BIN') ?? 'agento11y';
  const {stdout} = await promisify(execFile)(
    bin,
    ['local', 'status', '--json'],
    {timeout: 5_000},
  );
  const status: unknown = JSON.parse(stdout);
  if (
    !isRecord(status) ||
    !status.running ||
    typeof status.endpoint !== 'string'
  ) {
    throw new Error('no agento11y local receiver is running');
  }
  if (!isLoopbackHttp(status.endpoint)) {
    throw new Error(
      `refusing local receiver ${status.endpoint}: not an http loopback address`,
    );
  }
  return status.endpoint.replace(/\/+$/, '');
}

/**
 * Where to send metrics, or undefined when agento11y-pi wouldn't send any.
 * Settings are named here by their `AGENTO11Y_*` names; the `SIGIL_*` ones
 * also work (see Settings.get).
 *
 * - In local mode (AGENTO11Y_LOCAL on, see isTrue), to the receiver that
 *   `agento11y local status --json` reports (AGENTO11Y_BIN names another
 *   binary), at `<receiver>/otlp/v1/metrics`. It throws when the command
 *   fails, takes over 5 s or doesn't print JSON, when no receiver is
 *   running, or when the receiver isn't an `http:` loopback address.
 * - Otherwise only when AGENTO11Y_ENDPOINT is set, to
 *   AGENTO11Y_OTEL_EXPORTER_OTLP_ENDPOINT, or else the plain
 *   OTEL_EXPORTER_OTLP_ENDPOINT, followed by `/v1/metrics`. With neither,
 *   it returns undefined.
 *
 * The headers are those OTEL_EXPORTER_OTLP_HEADERS lists, plus Basic auth
 * from AGENTO11Y_AUTH_TENANT_ID and AGENTO11Y_OTEL_AUTH_TOKEN (or else
 * AGENTO11Y_AUTH_TOKEN) when both are set and the list has no Authorization
 * header of its own. Without both, metrics are sent without Basic auth. In
 * local mode the tenant id and token default to `local`.
 */
export async function resolveOtlp(
  settings: Settings,
): Promise<Otlp | undefined> {
  if (isTrue(settings.get('LOCAL'))) {
    const receiver = await localReceiver(settings);
    const tenant = settings.get('AUTH_TENANT_ID') ?? 'local';
    const token =
      settings.get('OTEL_AUTH_TOKEN') ?? settings.get('AUTH_TOKEN') ?? 'local';
    return {
      metricsUrl: `${receiver}/otlp/v1/metrics`,
      headers: otlpHeaders(settings, tenant, token),
    };
  }
  if (!settings.get('ENDPOINT')) return undefined;
  const endpoint =
    settings.get('OTEL_EXPORTER_OTLP_ENDPOINT') ??
    settings.plain('OTEL_EXPORTER_OTLP_ENDPOINT');
  if (!endpoint) return undefined;
  const tenant = settings.get('AUTH_TENANT_ID') ?? '';
  const token =
    settings.get('OTEL_AUTH_TOKEN') ?? settings.get('AUTH_TOKEN') ?? '';
  return {
    metricsUrl: `${endpoint.replace(/\/+$/, '')}/v1/metrics`,
    headers: otlpHeaders(settings, tenant, token),
  };
}
