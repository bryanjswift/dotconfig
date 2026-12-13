// agento11y's settings, read the way @grafana/agento11y-pi reads them, and
// the places they say metrics go.
//
// A non-empty environment variable wins over
// ~/.config/agento11y/config.env (or $XDG_CONFIG_HOME's), and AGENTO11Y_*
// wins over the older SIGIL_*. Metrics are exported only when agento11y-pi
// would export them:
//
// - In local mode (AGENTO11Y_LOCAL), to the local receiver that
//   `agento11y local status --json` reports, at <receiver>/otlp.
// - Otherwise only when AGENTO11Y_ENDPOINT is set, to
//   AGENTO11Y_OTEL_EXPORTER_OTLP_ENDPOINT (or OTEL_EXPORTER_OTLP_ENDPOINT).
//
// The request headers are those OTEL_EXPORTER_OTLP_HEADERS lists, plus Basic
// auth from the tenant id and token when both are set and the list has no
// Authorization header of its own. Without both there is no Basic auth, and
// the export goes ahead without it. In local mode the tenant id and token
// default to `local`.
//
// These rules are copied from agento11y-pi 0.28.0 (and its SDK). An update
// can change them without breaking anything here; the pi-subagent-telemetry
// skill (.agents/skills/pi-subagent-telemetry) says how to match them again.

import {execFile} from 'node:child_process';
import {readFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';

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

export type Settings = {
  get(suffix: string): string | undefined;
  plain(key: string): string | undefined;
};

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

type Otlp = {metricsUrl: string; headers: Record<string, string>};

async function localReceiver(settings: Settings): Promise<string> {
  const bin = settings.get('BIN') ?? 'agento11y';
  const {stdout} = await promisify(execFile)(
    bin,
    ['local', 'status', '--json'],
    {timeout: 5_000},
  );
  const status = JSON.parse(stdout) as {running?: boolean; endpoint?: string};
  if (!status.running || typeof status.endpoint !== 'string') {
    throw new Error('no agento11y local receiver is running');
  }
  if (!isLoopbackHttp(status.endpoint)) {
    throw new Error(
      `refusing local receiver ${status.endpoint}: not an http loopback address`,
    );
  }
  return status.endpoint.replace(/\/+$/, '');
}

/** Where to send metrics, or undefined when agento11y-pi wouldn't send any. */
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
