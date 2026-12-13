// A metrics pipeline that sends to the same place, under the same conditions
// and with the same resource, scope and tags as @grafana/agento11y-pi's own,
// which keeps its meter to itself. createPipeline says how to use one.
//
// One pipeline per extension, not one per process. pi loads each extension
// with its own module loader, so each extension that imports this file gets
// its own copy of it, and a reload makes new copies again (see
// lib/dispatch-context.ts, which shares what it has to through globalThis).
// Each extension's `createPipeline` call therefore has its own meter
// provider, exporter and export timer, and its own `service.instance.id`:
//
// - Two pipelines can't write the same series, because their instance IDs
//   differ, even when everything else about their resources is the same.
//   agento11y-pi already sends under an instance ID of its own for each
//   conversation.
// - Each starts, flushes and shuts down where its extension says, so one
//   going away at shutdown or on `/reload` while another keeps recording
//   never touches the other.
// - The costs are one more instance ID and one more export timer for each
//   extension, and metrics of two extensions that can't be joined on
//   `service.instance.id`.
//
// State belongs in the object `createPipeline` returns, not in this module:
// after `/new` or `/resume` pi runs an extension's cached factory again with
// the same copy of this module, so a module variable would still be set (a
// pipeline already shut down, say) for the new session.
//
// What would make one pipeline per process better: queries that join the
// metrics of two extensions on the instance ID, the number of instance IDs
// becoming a problem for the service, or so many extensions that their
// export timers matter. It would need a registry on globalThis whose shape
// every copy of this module, including one left from before a reload,
// agrees on; a count of users to decide who shuts it down; and settings and
// tags taken from whoever records first.
//
// The resource, scope and export interval are copied from agento11y-pi
// 0.28.0 (and its SDK). An update can change them without breaking anything
// here; the pi-subagent-telemetry skill (.agents/skills/pi-subagent-telemetry)
// says how to match them again.

import {randomUUID} from 'node:crypto';
import {VERSION} from '@earendil-works/pi-coding-agent';
import type {Attributes, Meter} from '@opentelemetry/api';
import {OTLPMetricExporter} from '@opentelemetry/exporter-metrics-otlp-http';
import {
  defaultResource,
  resourceFromAttributes,
} from '@opentelemetry/resources';
import {
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import {loadSettings, resolveOtlp} from './agento11y-settings.ts';
import {resolveTags} from './agento11y-tags.ts';

const SCOPE = 'sigil-pi';
const EXPORT_INTERVAL_MS = 15_000;

/** What `build` gets besides the meter. */
export interface PipelineAttributes {
  /**
   * `gen_ai.agent.name`, `gen_ai.agent.version` when there is one, and the
   * tags: the attributes agento11y-pi puts on the points it records.
   */
  readonly identity: Attributes;
  /** Only the `agento11y.tag.*` attributes. */
  readonly tags: Attributes;
}

/** The pipeline one extension records through; see createPipeline. */
export interface Pipeline<T> {
  /**
   * Works out the `agento11y.tag.*` attributes from the settings and `cwd`
   * (see resolveTags).
   * Call it at `session_start`, as agento11y-pi does, before the first
   * `instruments()`: tags set after the pipeline started aren't used.
   */
  captureTags(cwd: string): void;
  /**
   * What `build` returned, or undefined when metrics aren't to be sent,
   * couldn't start, or the pipeline was shut down. Starting can take a few
   * seconds in local mode, which asks agento11y where its receiver is.
   */
  instruments(): Promise<T | undefined>;
  /**
   * Exports what's recorded so far, if the pipeline has started. A failure is
   * swallowed.
   */
  flush(): Promise<void>;
  /** Exports what's left and stops; `instruments()` returns undefined after. */
  shutdown(): Promise<void>;
}

/** How one pipeline differs from agento11y-pi's; see createPipeline. */
export interface PipelineOptions {
  /**
   * How long one export request may take, in milliseconds, retries
   * included; see createPipeline.
   */
  readonly requestTimeoutMs?: number;
}

/**
 * A pipeline whose `build` makes the instruments the extension records into:
 *
 *     const pipeline = createPipeline((meter, {identity, tags}) => ({...}));
 *     pi.on('session_start', () => pipeline.captureTags(process.cwd()));
 *     const m = await pipeline.instruments(); // undefined: record nothing
 *     pi.on('session_shutdown', () => pipeline.shutdown());
 *
 * Nothing starts until the first `instruments()` call. Starting reads the
 * settings and, when resolveOtlp gives somewhere to send metrics, builds a
 * meter provider with agento11y-pi's resource (`service.name` `sigil-pi`
 * and a random `service.instance.id` of its own) and a reader that exports
 * every 15 seconds, then calls `build` once with a meter of agento11y-pi's
 * scope, `sigil-pi`. The resource and scope are agento11y-pi's, so queries
 * over pi's metrics include these. A pipeline that didn't start, because
 * there was nowhere to send or starting threw, doesn't try again.
 *
 * `options.requestTimeoutMs` becomes the exporter's `timeoutMillis`, in
 * place of its default and of the OTEL_EXPORTER_OTLP_TIMEOUT variables: a
 * request that gets nothing back for that long is dropped, and the
 * exporter tries a failed request again only while the next try can start
 * within that time of the first. Without it the exporter gets no
 * `timeoutMillis`, so its default or those variables apply.
 */
export function createPipeline<T>(
  build: (meter: Meter, attributes: PipelineAttributes) => T,
  options: PipelineOptions = {},
): Pipeline<T> {
  type Started = {provider: MeterProvider; instruments: T};
  let started: Promise<Started | undefined> | undefined;
  let closed = false;
  let tags: Attributes = {};

  async function start(): Promise<Started | undefined> {
    const settings = loadSettings();
    const otlp = await resolveOtlp(settings);
    if (!otlp || closed) return undefined;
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
            ...(options.requestTimeoutMs === undefined
              ? {}
              : {timeoutMillis: options.requestTimeoutMs}),
          }),
          exportIntervalMillis: EXPORT_INTERVAL_MS,
          exportTimeoutMillis: EXPORT_INTERVAL_MS,
        }),
      ],
    });
    const meter = provider.getMeter(SCOPE);
    const version = settings.get('AGENT_VERSION') ?? VERSION;
    const instruments = build(meter, {
      identity: {
        'gen_ai.agent.name': settings.get('AGENT_NAME') ?? 'pi',
        ...(version ? {'gen_ai.agent.version': version} : {}),
        ...tags,
      },
      tags,
    });
    return {provider, instruments};
  }

  return {
    captureTags(cwd) {
      tags = resolveTags(loadSettings(), cwd);
    },
    async instruments() {
      if (closed) return undefined;
      started ??= start().catch(() => undefined);
      return (await started)?.instruments;
    },
    async flush() {
      const s = await started;
      await s?.provider.forceFlush().catch(() => undefined);
    },
    async shutdown() {
      closed = true;
      const s = await started;
      await s?.provider.shutdown().catch(() => undefined);
    },
  };
}
