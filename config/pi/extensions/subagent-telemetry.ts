// Sends OpenTelemetry metrics for subagents, which @grafana/agento11y-pi
// doesn't see.
//
// agento11y-pi records pi's metrics from the events of the session it's
// loaded into. @nicknisi/pi-subagents runs each child as its own session in
// this process, loading only the extensions subagents.ts lists, so nothing
// records the children's model calls or tool calls. agento11y-pi keeps its
// meter to itself (it never registers a global one), so this extension builds
// its own metrics pipeline instead.
//
// The child side is an extension factory registered in pi-shared's
// childExtensions(), which every child loads. It records the four histograms
// agento11y-pi records, with the same names, units, buckets and attributes,
// so subagent usage adds up with the rest of pi's:
//
// - gen_ai.client.operation.duration, per model call (`streamText`) and per
//   tool call (`execute_tool`, with gen_ai.tool.name)
// - gen_ai.client.token.usage, per model call and token type
// - gen_ai.client.time_to_first_token, per model call
// - gen_ai.client.tool_calls_per_operation, per model call
//
// It also records pi.subagent.run.duration, one point per child run, with
// pi.subagent.run.outcome (completed, error or aborted).
//
// Every point gets pi.subagent.origin: `dispatch` when the child matched a
// task of the `dispatch` call that started it (see lib/dispatch-context.ts),
// `other` for children started any other way (inline `&` tasks, `/again`,
// runs resumed after a restart). A matched child also gets
// pi.subagent.profile, when its task named one, and pi.subagent.background.
// pi.subagent.worktree comes from the child's working directory instead of
// the task, because a profile can turn worktrees on without the task saying
// so. Free-text or per-call values, such as the task's label or the tool
// call's id, stay off the metrics: each distinct value is a new series.
//
// Every point also gets agento11y-pi's agento11y.tag.* attributes: the tags
// AGENTO11Y_TAGS sets, and the user, repo and git.branch tags that
// AGENTO11Y_AUTO_CODING_AGENT_TAGS (narrowed by its _NAMES setting) adds for
// any key AGENTO11Y_TAGS doesn't set. Like agento11y-pi, this works them out
// once, at the parent's `session_start`, from the process's working
// directory, so a child in a worktree still reports the parent's repo and
// branch.
//
// The copied semantics come from agento11y-pi 0.28.0 (and its SDK). An update
// can change them without breaking anything here; the pi-subagent-telemetry
// skill (.agents/skills/pi-subagent-telemetry) says how to match them again.
//
// The exporter follows agento11y-pi's settings, read the way it reads them:
// a non-empty environment variable wins over ~/.config/agento11y/config.env,
// and AGENTO11Y_* wins over the older SIGIL_*. It exports only when
// agento11y-pi would:
//
// - In local mode (AGENTO11Y_LOCAL), to the local receiver that
//   `agento11y local status --json` reports, at <receiver>/otlp.
// - Otherwise only when AGENTO11Y_ENDPOINT is set, to
//   AGENTO11Y_OTEL_EXPORTER_OTLP_ENDPOINT (or OTEL_EXPORTER_OTLP_ENDPOINT),
//   with Basic auth from the tenant id and token.
//
// The resource and scope are agento11y-pi's (`sigil-pi`), with a
// service.instance.id of its own, so queries over pi's metrics include these.
// The pipeline starts with the first child that records something, is shared
// by every child, and shuts down with the parent session. Children are
// disposed without `session_shutdown`, so each child run ends with a flush.

import {execFile, execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readFileSync, realpathSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import type {AssistantMessage} from '@earendil-works/pi-ai';
import {
  type ExtensionAPI,
  type ExtensionFactory,
  getAgentDir,
  VERSION,
} from '@earendil-works/pi-coding-agent';
import {childExtensions} from '@nicknisi/pi-shared';
import type {Attributes, Histogram} from '@opentelemetry/api';
import {OTLPMetricExporter} from '@opentelemetry/exporter-metrics-otlp-http';
import {
  defaultResource,
  resourceFromAttributes,
} from '@opentelemetry/resources';
import {
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import {
  claimDispatchTask,
  currentDispatch,
  type DispatchTask,
} from './lib/dispatch-context.ts';

const CHILD_EXTENSION = 'dotconfig-subagent-telemetry';
const SCOPE = 'sigil-pi';
const EXPORT_INTERVAL_MS = 15_000;

// From agento11y-pi's SDK.
const DURATION_BUCKETS = [
  0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48,
  40.96, 81.92,
];
const TOKEN_BUCKETS = [
  1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304,
  16777216, 67108864,
];
// Subagent runs take minutes, past the end of DURATION_BUCKETS.
const RUN_BUCKETS = [
  1, 2, 5, 10, 20, 30, 60, 120, 180, 300, 600, 900, 1200, 1800, 3600,
];

// ── agento11y settings ──────────────────────────────────────────────────────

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

type Settings = {
  get(suffix: string): string | undefined;
  plain(key: string): string | undefined;
};

function loadSettings(): Settings {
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

function isTrue(value: string | undefined): boolean {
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
async function resolveOtlp(settings: Settings): Promise<Otlp | undefined> {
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

// ── Tags, as agento11y-pi resolves them ─────────────────────────────────────

const AUTO_TAGS = {user: 'user', repo: 'repo', branch: 'git.branch'} as const;
type AutoTag = keyof typeof AUTO_TAGS;
const MAX_AUTO_TAG_LENGTH = 128;

function runGit(args: string[], cwd: string): string | undefined {
  try {
    const out = execFileSync('git', args, {
      cwd,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
      timeout: 1_000,
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

function gitBranch(cwd: string): string | undefined {
  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
  if (branch !== 'HEAD') return branch;
  return runGit(['rev-parse', '--short=12', 'HEAD'], cwd);
}

const trimRepoName = (name: string) => name.replace(/\.git$/, '');
const stripTrailingSlashes = (s: string) => s.replace(/\/+$/, '');

function repoFromRemoteUrl(raw: string | undefined): string | undefined {
  const url = (raw ?? '').trim();
  if (!url) return undefined;
  if (url.startsWith('file://')) {
    return trimRepoName(
      path.basename(stripTrailingSlashes(url.slice('file://'.length))),
    );
  }
  let repoPath: string;
  const scheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.exec(url);
  const colon = url.indexOf(':');
  const slash = url.indexOf('/');
  if (scheme) {
    const rest = url.slice(scheme[0].length);
    const pathStart = rest.indexOf('/');
    if (pathStart === -1) return undefined;
    repoPath = rest.slice(pathStart + 1);
  } else if (colon > 0 && (slash === -1 || colon < slash)) {
    // scp-like: git@host:owner/repo.git
    repoPath = url.slice(colon + 1);
  } else {
    return trimRepoName(path.basename(stripTrailingSlashes(url)));
  }
  repoPath = stripTrailingSlashes(repoPath).replace(/^\/+/, '');
  return repoPath ? trimRepoName(repoPath) : undefined;
}

function repoFromGitDir(cwd: string): string | undefined {
  const raw = runGit(['rev-parse', '--git-common-dir'], cwd);
  if (!raw) return undefined;
  const gitDir = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
  let base = path.basename(gitDir);
  if (base === '.git') base = path.basename(path.dirname(gitDir));
  base = trimRepoName(base);
  return base && base !== '.' && base !== '/' ? base : undefined;
}

function gitRepo(cwd: string): string | undefined {
  return (
    repoFromRemoteUrl(runGit(['config', '--get', 'remote.origin.url'], cwd)) ??
    repoFromGitDir(cwd)
  );
}

function autoTagValue(
  tag: AutoTag,
  settings: Settings,
  cwd: string,
): string | undefined {
  switch (tag) {
    case 'user':
      if (settings.get('USER_ID')) return settings.get('USER_ID');
      try {
        return os.userInfo().username;
      } catch {
        return undefined;
      }
    case 'repo':
      return gitRepo(cwd);
    case 'branch':
      return gitBranch(cwd);
  }
}

/** The automatic tags AGENTO11Y_AUTO_CODING_AGENT_TAGS and its _NAMES turn on. */
function enabledAutoTags(settings: Settings): AutoTag[] {
  if (!isTrue(settings.get('AUTO_CODING_AGENT_TAGS'))) return [];
  const all = Object.keys(AUTO_TAGS) as AutoTag[];
  const names = settings.get('AUTO_CODING_AGENT_TAGS_NAMES');
  if (names === undefined) return all;
  const chosen = new Set(
    names.split(',').map((name) => name.trim().toLowerCase()),
  );
  return chosen.has('all') ? all : all.filter((tag) => chosen.has(tag));
}

/** AGENTO11Y_TAGS plus the automatic tags, as agento11y.tag.* attributes. */
function resolveTags(settings: Settings, cwd: string): Attributes {
  const tags: Record<string, string> = {};
  // Explicit tags: the SDK keeps a pair with an empty value; the automatic
  // tags skip only keys with a value.
  const explicitKeys = new Set<string>();
  for (const part of (settings.get('TAGS') ?? '').split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!key) continue;
    tags[key] = value;
    if (value) explicitKeys.add(key);
  }
  for (const tag of enabledAutoTags(settings)) {
    const key = AUTO_TAGS[tag];
    if (explicitKeys.has(key)) continue;
    const value = Array.from((autoTagValue(tag, settings, cwd) ?? '').trim())
      .slice(0, MAX_AUTO_TAG_LENGTH)
      .join('');
    if (value) tags[key] = value;
  }
  return Object.fromEntries(
    Object.entries(tags)
      .map(([key, value]) => [key.trim(), value.trim()] as const)
      .filter(([key]) => key)
      .map(([key, value]) => [`agento11y.tag.${key}`, value]),
  );
}

// ── Pipeline ────────────────────────────────────────────────────────────────

interface Instruments {
  identity: Attributes;
  duration: Histogram;
  tokens: Histogram;
  ttft: Histogram;
  toolCalls: Histogram;
  run: Histogram;
}

class Telemetry {
  private started:
    | Promise<{provider: MeterProvider; instruments: Instruments} | undefined>
    | undefined;
  private closed = false;
  private tags: Attributes = {};

  /** Sets the tags; call it before the first child records anything. */
  setTags(tags: Attributes): void {
    this.tags = tags;
  }

  /** The instruments, or undefined when metrics are off or couldn't start. */
  async instruments(): Promise<Instruments | undefined> {
    if (this.closed) return undefined;
    this.started ??= this.start().catch(() => undefined);
    return (await this.started)?.instruments;
  }

  private async start() {
    const settings = loadSettings();
    const otlp = await resolveOtlp(settings);
    if (!otlp || this.closed) return undefined;
    const provider = new MeterProvider({
      resource: defaultResource().merge(
        resourceFromAttributes({
          'service.name': SCOPE,
          'service.instance.id': randomUUID(),
        }),
      ),
      readers: [
        new PeriodicExportingMetricReader({
          exporter: new OTLPMetricExporter({
            url: otlp.metricsUrl,
            headers: otlp.headers,
          }),
          exportIntervalMillis: EXPORT_INTERVAL_MS,
          exportTimeoutMillis: EXPORT_INTERVAL_MS,
        }),
      ],
    });
    const meter = provider.getMeter(SCOPE);
    const version = settings.get('AGENT_VERSION') ?? VERSION;
    const instruments: Instruments = {
      identity: {
        'gen_ai.agent.name': settings.get('AGENT_NAME') ?? 'pi',
        ...(version ? {'gen_ai.agent.version': version} : {}),
        ...this.tags,
      },
      duration: meter.createHistogram('gen_ai.client.operation.duration', {
        description: 'GenAI operation duration.',
        unit: 's',
        advice: {explicitBucketBoundaries: DURATION_BUCKETS},
      }),
      tokens: meter.createHistogram('gen_ai.client.token.usage', {
        description: 'Number of input and output tokens used.',
        unit: '{token}',
        advice: {explicitBucketBoundaries: TOKEN_BUCKETS},
      }),
      ttft: meter.createHistogram('gen_ai.client.time_to_first_token', {
        unit: 's',
        advice: {explicitBucketBoundaries: DURATION_BUCKETS},
      }),
      toolCalls: meter.createHistogram(
        'gen_ai.client.tool_calls_per_operation',
        {unit: 'count'},
      ),
      run: meter.createHistogram('pi.subagent.run.duration', {
        description:
          'Duration of one subagent run, from its start to when it settles.',
        unit: 's',
        advice: {explicitBucketBoundaries: RUN_BUCKETS},
      }),
    };
    return {provider, instruments};
  }

  async flush(): Promise<void> {
    const started = await this.started;
    await started?.provider.forceFlush().catch(() => undefined);
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    const started = await this.started;
    await started?.provider.shutdown().catch(() => undefined);
  }
}

// ── Error categories, as agento11y-pi's SDK assigns them ────────────────────

function statusCode(message: string): number | undefined {
  for (const match of message.match(/\b([1-5]\d\d)\b/g) ?? []) {
    const code = Number.parseInt(match, 10);
    if (code >= 100 && code <= 599) return code;
  }
  return undefined;
}

function errorCategory(message: string): string {
  const lower = message.toLowerCase();
  if (lower.includes('timeout') || lower.includes('deadline exceeded'))
    return 'timeout';
  const code = statusCode(message);
  if (code === 429) return 'rate_limit';
  if (code === 401 || code === 403) return 'auth_error';
  if (code === 408) return 'timeout';
  if (code !== undefined && code >= 500) return 'server_error';
  if (code !== undefined && code >= 400) return 'client_error';
  return 'sdk_error';
}

// ── Child side ──────────────────────────────────────────────────────────────

function worktreeRoot(): string {
  const dir = process.env.PI_SUBAGENTS_DIR;
  return dir
    ? path.join(dir, 'worktrees')
    : path.join(getAgentDir(), 'subagent-worktrees');
}

function realpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function inWorktree(cwd: string): boolean {
  const relative = path.relative(realpath(worktreeRoot()), realpath(cwd));
  return (
    relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
  );
}

function subagentAttributes(
  task: DispatchTask | undefined,
  cwd: string,
): Attributes {
  return {
    'pi.subagent.origin': task ? 'dispatch' : 'other',
    ...(task?.profile ? {'pi.subagent.profile': task.profile} : {}),
    ...(task ? {'pi.subagent.background': task.background === true} : {}),
    'pi.subagent.worktree': inWorktree(cwd),
  };
}

function isAssistant(message: unknown): message is AssistantMessage {
  return (message as {role?: unknown} | undefined)?.role === 'assistant';
}

function modelAttributes(message: AssistantMessage | undefined): Attributes {
  return {
    'gen_ai.provider.name': (message?.provider ?? '').trim(),
    'gen_ai.request.model': (message?.model ?? '').trim(),
  };
}

function recordGeneration(
  m: Instruments,
  subagent: Attributes,
  message: AssistantMessage,
  startedAt: number,
  completedAt: number,
  firstTokenAt: number,
): void {
  const identity = {...modelAttributes(message), ...m.identity, ...subagent};
  const failed =
    message.errorMessage !== undefined && message.errorMessage !== '';
  m.duration.record(Math.max(0, (completedAt - startedAt) / 1000), {
    'gen_ai.operation.name': 'streamText',
    ...identity,
    'error.type': failed ? 'provider_call_error' : '',
    'error.category': failed ? errorCategory(message.errorMessage!) : '',
  });
  const usage = message.usage;
  const tokenTypes: Array<[string, number | undefined]> = [
    ['input', usage?.input],
    ['output', usage?.output],
    ['cache_read', usage?.cacheRead],
    ['cache_write', usage?.cacheWrite],
    ['reasoning', usage?.reasoning],
  ];
  for (const [type, value] of tokenTypes) {
    if (!value) continue;
    m.tokens.record(value, {
      'gen_ai.operation.name': 'streamText',
      ...identity,
      'gen_ai.token.type': type,
    });
  }
  const toolCalls = message.content.filter(
    (block) => block.type === 'toolCall',
  ).length;
  m.toolCalls.record(toolCalls, identity);
  if (firstTokenAt > 0 && firstTokenAt >= startedAt) {
    m.ttft.record((firstTokenAt - startedAt) / 1000, identity);
  }
}

/** The factory every child loads. */
function childTelemetry(telemetry: Telemetry): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    // pi-shared loads this inside the `dispatch` call that started the child.
    const dispatch = currentDispatch();
    let subagent: Attributes | undefined;
    let runStartedAt = 0;
    let turnStartedAt = 0;
    let firstTokenAt = 0;
    let assistantEndedAt = 0;
    let lastAssistant: AssistantMessage | undefined;
    const toolStarts = new Map<string, number>();

    const attributes = (cwd: string) =>
      (subagent ??= subagentAttributes(undefined, cwd));

    pi.on('input', (event, ctx) => {
      // The first input is the task; later ones are pi-shared's follow-ups.
      subagent ??= subagentAttributes(
        claimDispatchTask(dispatch, event.text),
        ctx.cwd,
      );
      return {action: 'continue'};
    });

    pi.on('agent_start', () => {
      runStartedAt = Date.now();
    });

    pi.on('turn_start', () => {
      turnStartedAt = Date.now();
      firstTokenAt = 0;
      assistantEndedAt = 0;
    });

    pi.on('message_update', (event) => {
      if (firstTokenAt === 0 && isAssistant(event.message))
        firstTokenAt = Date.now();
    });

    pi.on('message_end', (event) => {
      if (!isAssistant(event.message)) return;
      if (assistantEndedAt === 0) assistantEndedAt = Date.now();
      lastAssistant = event.message;
    });

    pi.on('turn_end', async (event, ctx) => {
      if (!isAssistant(event.message)) return;
      const m = await telemetry.instruments();
      if (!m) return;
      const completedAt =
        assistantEndedAt > 0 ? assistantEndedAt : event.message.timestamp;
      const startedAt = Math.min(turnStartedAt || completedAt, completedAt);
      recordGeneration(
        m,
        attributes(ctx.cwd),
        event.message,
        startedAt,
        completedAt,
        firstTokenAt,
      );
    });

    pi.on('tool_execution_start', (event) => {
      toolStarts.set(event.toolCallId, Date.now());
    });

    pi.on('tool_execution_end', async (event, ctx) => {
      const startedAt = toolStarts.get(event.toolCallId);
      toolStarts.delete(event.toolCallId);
      if (startedAt === undefined) return;
      const completedAt = Date.now();
      const m = await telemetry.instruments();
      if (!m) return;
      m.duration.record(Math.max(0, (completedAt - startedAt) / 1000), {
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': event.toolName.trim(),
        ...modelAttributes(lastAssistant),
        ...m.identity,
        ...attributes(ctx.cwd),
        'error.type': event.isError ? 'tool_execution_error' : '',
        'error.category': event.isError ? 'sdk_error' : '',
      });
    });

    pi.on('agent_settled', async (event, ctx) => {
      if (runStartedAt === 0) return;
      const startedAt = runStartedAt;
      runStartedAt = 0;
      const m = await telemetry.instruments();
      if (!m) return;
      const outcome = event.aborted
        ? 'aborted'
        : lastAssistant?.stopReason === 'error'
          ? 'error'
          : 'completed';
      m.run.record((Date.now() - startedAt) / 1000, {
        ...modelAttributes(lastAssistant),
        ...m.identity,
        ...attributes(ctx.cwd),
        'pi.subagent.run.outcome': outcome,
      });
      await telemetry.flush();
    });
  };
}

// ── Parent side ─────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  const telemetry = new Telemetry();
  const factory = childTelemetry(telemetry);
  childExtensions().set(CHILD_EXTENSION, factory);

  pi.on('session_start', () => {
    telemetry.setTags(resolveTags(loadSettings(), process.cwd()));
  });

  pi.on('session_shutdown', async () => {
    // A reloaded copy of this extension may have registered its own already.
    if (childExtensions().get(CHILD_EXTENSION) === factory)
      childExtensions().delete(CHILD_EXTENSION);
    await telemetry.shutdown();
  });
}
