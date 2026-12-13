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
// Every point also gets agento11y-pi's agento11y.tag.* attributes (see
// lib/agento11y-tags.ts), worked out once, at the parent's `session_start`,
// from the process's working directory, so a child in a worktree still
// reports the parent's repo and branch.
//
// The copied semantics come from agento11y-pi 0.28.0 (and its SDK). An update
// can change them without breaking anything here; the pi-subagent-telemetry
// skill (.agents/skills/pi-subagent-telemetry) says how to match them again.
//
// The exporter follows agento11y-pi's settings and exports only when
// agento11y-pi would; lib/agento11y-settings.ts says how the settings are
// read and where metrics go.
//
// The resource and scope are agento11y-pi's (`sigil-pi`), with a
// service.instance.id of its own, so queries over pi's metrics include these.
// The pipeline starts with the first child that records something, is shared
// by every child, and shuts down with the parent session. Children are
// disposed without `session_shutdown`, so each child run ends with a flush.

import {randomUUID} from 'node:crypto';
import {realpathSync} from 'node:fs';
import path from 'node:path';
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
import {loadSettings, resolveOtlp} from './lib/agento11y-settings.ts';
import {resolveTags} from './lib/agento11y-tags.ts';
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
  const errorMessage = message.errorMessage ?? '';
  const failed = errorMessage !== '';
  m.duration.record(Math.max(0, (completedAt - startedAt) / 1000), {
    'gen_ai.operation.name': 'streamText',
    ...identity,
    'error.type': failed ? 'provider_call_error' : '',
    'error.category': failed ? errorCategory(errorMessage) : '',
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
