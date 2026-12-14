// Sends OpenTelemetry metrics about what the Delta extension did, from the
// entries of its diagnostic log.
//
// The Delta extension keeps its diagnostic log on this machine. It gives
// each entry of the log, an object of IDs, counts, times, durations, flags
// and fixed words, to the event bus pi shares among a session's extensions
// (`pi.events`), on CHANNEL. This extension listens there and turns the
// entries it reads into the `pi.delta.*` metrics in METRICS. It imports
// nothing of the Delta extension: the entries' types and fields are read as
// the Delta extension documents them (its README's "Diagnostic log" and its
// SPEC.md, S12.5 to S12.8).
//
// Left out: `mode` entries (configuration, not behaviour; pi.delta.entries
// counts them), which entry types a `log` rotation is, the append process's
// receipts by disposition (only noted when it exits; `refused` entries give
// the fenced ones as they happen), a retry's failure count (`attempt`), the
// file-sync state (`files`; mount retries give its failures), the records a
// pause left (`left`), the connection the footer shows (`shown`), how many
// records a re-recording marked (`marked`), a caught error's file, line and
// name, and every ID, sequence number, time and turn.
//
// Every point gets pi.delta.role: `subagent` for the entries of a recorded
// subagent, `session` otherwise, because a subagent's controller connects,
// runs commands and exits on its own. Every other pi.delta.* attribute is a
// boolean or one of a fixed set of words written in this file, so its
// values are bounded: a word from an entry that isn't in the list for its
// attribute shows as `other` (an entry type as `unknown`), and the
// diagnostic log on the machine has it as Delta wrote it. Every point also
// carries the agent name, its version when there is one, and agento11y-pi's
// agento11y.tag.* attributes, which the shared pipeline adds from the user's agento11y
// settings (see lib/agento11y-pipeline.ts); this extension doesn't bound
// their values.
//
// It sends through a pipeline of its own from lib/agento11y-pipeline.ts, so
// its metrics go to the same destination as agento11y-pi's, under the same
// rules for whether metrics are sent at all, with a request time of its own
// (below). It makes no pipeline until entries have arrived: in a pi where
// nothing arrives on the channel it reads no settings and starts nothing.
// Tags are worked out when the pipeline is made, so a tag read from the
// checkout shows the checkout as it was then.
//
// The listener trusts an entry to be a plain object, and defends only
// against fields of the wrong shape and errors thrown while reading it: it
// catches everything, since S12.7 has the Delta extension stop giving
// entries to the bus once giving one throws. It only converts and queues;
// starting the pipeline, which can run `git` for the tags and `agento11y`
// in local mode, happens after it has returned. Exporting failures stay
// silent.
//
// State lives in the factory's closure, not in this module, because pi runs
// the same factory again after `/new` and `/resume` (see the pipeline's
// header).
//
// Shutdown: pi awaits each extension's `session_shutdown` handler in turn,
// so the handler waits at most SHUTDOWN_LIMIT_MS for its work. The limit is
// a timer, so recording what is queued, which is synchronous, can hold the
// handler past it. The handler never starts the pipeline, because working
// out the tags runs `git` synchronously and no timer can interrupt that.
// The Delta extension notes pi's exit in its own `session_shutdown`
// handler. When that runs after this one, this extension sends what it has,
// keeps listening to that session alone until its log ends, a new
// controller of the session starts or END_WAIT_MS pass, and then shuts the
// pipeline down. Nothing here sets the order of the exports or promises
// that any is delivered, and what isn't sent when the process exits, as on
// pi's quit, is lost.
//
// The exporter gives a request up after REQUEST_TIMEOUT_MS without a reply,
// and starts no retry past that time (see createPipeline), because an
// export left running at shutdown otherwise keeps pi's process alive for as
// long as the exporter's default takes; that happens offline, when there is
// most likely something to send. That bounds each export, not the total. A
// request given up this way may still have reached the receiver. The
// pipeline sets no temporality, so the exporter's applies: cumulative
// unless OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE says otherwise.
// With cumulative values a later export that gets through, if there is one,
// carries the totals, and what may be lost is the dropped export's reading
// at its own time; with delta values the dropped export's points may be
// lost.

import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import type {Attributes, Counter, Histogram} from '@opentelemetry/api';
import {createPipeline, type Pipeline} from './lib/agento11y-pipeline.ts';
import {assertNever} from './lib/assert-never.ts';
import {isRecord} from './lib/is-record.ts';

const CHANNEL = 'delta:diagnostics';

/**
 * Controllers whose last connection state and error are remembered. Past
 * this, the one remembered longest is forgotten, and its next `state` entry
 * counts as a change from `none`.
 */
const MAX_CONTROLLERS = 256;
/** Measurements waiting for the pipeline to start; later ones are dropped. */
const MAX_PENDING = 10_000;
/** How long to wait for the Delta log's end after `session_shutdown`. */
const END_WAIT_MS = 30_000;
/** The longest the `session_shutdown` handler takes. */
const SHUTDOWN_LIMIT_MS = 2_000;
/** How long the exporter waits for a reply, and for retries to start. */
const REQUEST_TIMEOUT_MS = 3_000;
/** The longest a session or subagent ID that's read. */
const MAX_ID_LENGTH = 128;

const SECONDS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120,
];
const WAITS = [0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600, 1800, 3600];
const LIFETIMES = [
  0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10, 30, 60, 300, 600, 1800, 3600, 7200,
  14400, 28800, 86400,
];
const RECORDS = [0, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000];

// ── Metrics ─────────────────────────────────────────────────────────────────

type MetricDef = {
  name: string;
  kind: 'counter' | 'histogram';
  unit: string;
  description: string;
  buckets?: number[];
};

const METRICS = {
  entries: {
    name: 'pi.delta.entries',
    kind: 'counter',
    unit: '{entry}',
    description: 'Entries of the Delta diagnostic log, by type.',
  },
  // `from` is `none` for the first state seen of a controller, so a change
  // from `none` isn't a reconnection, and a change away from `connected`
  // includes an ordinary shutdown.
  connection: {
    name: 'pi.delta.connection.changes',
    kind: 'counter',
    unit: '{change}',
    description: "Changes of a Delta controller's own connection state.",
  },
  // The wait the log noted, which S12.8 says can be longer than the session
  // waited.
  retry: {
    name: 'pi.delta.retry.wait',
    kind: 'histogram',
    unit: 's',
    description: 'Waits before Delta tries something again.',
    buckets: WAITS,
  },
  // A new message with the same code isn't a change.
  stateErrors: {
    name: 'pi.delta.state.errors',
    kind: 'counter',
    unit: '{error}',
    description: 'Errors the Delta footer begins to show.',
  },
  command: {
    name: 'pi.delta.command.duration',
    kind: 'histogram',
    unit: 's',
    description: 'Duration of one-shot delta commands.',
    buckets: SECONDS,
  },
  // A histogram of the counts the entries carried, not a gauge: the log
  // notes the count only with an entry written for another reason (S12.5),
  // so the last count seen need not be the current one.
  queued: {
    name: 'pi.delta.records.queued',
    kind: 'histogram',
    unit: '{record}',
    description:
      'Records not yet in the thread, as the Delta log entries that carry the count noted it.',
    buckets: RECORDS,
  },
  exitStep: {
    name: 'pi.delta.exit.step.duration',
    kind: 'histogram',
    unit: 's',
    description:
      "Duration of each step of the Delta extension's part of pi's exit.",
    buckets: SECONDS,
  },
  exit: {
    name: 'pi.delta.exit.duration',
    kind: 'histogram',
    unit: 's',
    description: "Duration of the Delta extension's part of pi's exit.",
    buckets: SECONDS,
  },
  exitLeft: {
    name: 'pi.delta.exit.records_left',
    kind: 'histogram',
    unit: '{record}',
    description: "Records left once pi's exit stopped waiting for Delta.",
    buckets: RECORDS,
  },
  // pi.delta.process.asked is false for a process that exited without being
  // asked to stop.
  process: {
    name: 'pi.delta.process.duration',
    kind: 'histogram',
    unit: 's',
    description: 'How long each long-lived delta process ran before it exited.',
    buckets: LIFETIMES,
  },
  processErrors: {
    name: 'pi.delta.process.errors',
    kind: 'counter',
    unit: '{error}',
    description: 'Errors long-lived delta processes printed.',
  },
  refused: {
    name: 'pi.delta.records.refused',
    kind: 'counter',
    unit: '{record}',
    description: 'Records Delta refused because somebody else took the turn.',
  },
  caught: {
    name: 'pi.delta.errors.caught',
    kind: 'counter',
    unit: '{error}',
    description: 'Errors the Delta extension caught.',
  },
  // pi.delta.start.recovered: a turn a crashed process left open was found.
  starts: {
    name: 'pi.delta.starts',
    kind: 'counter',
    unit: '{start}',
    description: 'Delta diagnostic logs begun, for sessions and subagents.',
  },
  takeovers: {
    name: 'pi.delta.takeovers',
    kind: 'counter',
    unit: '{takeover}',
    description: 'Turns taken over.',
  },
  rerecord: {
    name: 'pi.delta.rerecord.records',
    kind: 'histogram',
    unit: '{record}',
    description: 'Records recorded again in a new turn, per re-recording.',
    buckets: RECORDS,
  },
  moves: {
    name: 'pi.delta.thread.moves',
    kind: 'counter',
    unit: '{move}',
    description: 'Moves of a session to a new Delta thread.',
  },
  // One wait can give several `set` entries.
  turnWaits: {
    name: 'pi.delta.turn_waits',
    kind: 'counter',
    unit: '{event}',
    description:
      "Records starting or stopping to wait for somebody else's turn.",
  },
  // One pause can give several entries.
  pauses: {
    name: 'pi.delta.pauses',
    kind: 'counter',
    unit: '{event}',
    description:
      'Delta pauses asked for, taking effect, stopping sending and resumed.',
  },
  orphansFound: {
    name: 'pi.delta.orphans.found',
    kind: 'counter',
    unit: '{process}',
    description: 'Processes a pi that ended left running.',
  },
  orphans: {
    name: 'pi.delta.orphans',
    kind: 'counter',
    unit: '{process}',
    description:
      'Processes a pi that ended left running, by what became of them.',
  },
  logDropped: {
    name: 'pi.delta.log.dropped',
    kind: 'counter',
    unit: '{entry}',
    description: 'Entries the Delta diagnostic log left out.',
  },
} as const satisfies Record<string, MetricDef>;

type MetricKey = keyof typeof METRICS;
const isMetricKey = (name: string): name is MetricKey =>
  Object.hasOwn(METRICS, name);

/** One value for one instrument, waiting to be recorded. */
type Measurement = readonly [MetricKey, number, Attributes];

/** A metric's instrument, tagged with its kind, which says how to record. */
type Instrument =
  | {kind: 'counter'; counter: Counter}
  | {kind: 'histogram'; histogram: Histogram};

interface Instruments {
  identity: Attributes;
  /** Has an instrument for every metric in METRICS. */
  instruments: ReadonlyMap<MetricKey, Instrument>;
}

const deltaPipeline = (): Pipeline<Instruments> =>
  createPipeline<Instruments>(
    (meter, {identity}) => {
      const instruments = new Map<MetricKey, Instrument>();
      for (const key of Object.keys(METRICS).filter(isMetricKey)) {
        const def = METRICS[key];
        const options = {
          description: def.description,
          unit: def.unit,
          ...('buckets' in def
            ? {advice: {explicitBucketBoundaries: [...def.buckets]}}
            : {}),
        };
        instruments.set(
          key,
          def.kind === 'counter'
            ? {kind: 'counter', counter: meter.createCounter(def.name, options)}
            : {
                kind: 'histogram',
                histogram: meter.createHistogram(def.name, options),
              },
        );
      }
      return {identity, instruments};
    },
    {requestTimeoutMs: REQUEST_TIMEOUT_MS},
  );

function record(m: Instruments, [key, value, attributes]: Measurement): void {
  const instrument = m.instruments.get(key);
  // The pipeline makes an instrument for every metric, so nothing is dropped
  // here in practice.
  if (instrument === undefined) return;
  const all = {...m.identity, ...attributes};
  switch (instrument.kind) {
    case 'counter':
      instrument.counter.add(value, all);
      return;
    case 'histogram':
      instrument.histogram.record(value, all);
      return;
    default:
      assertNever(instrument);
  }
}

// ── Reading entries ─────────────────────────────────────────────────────────

const allowedValues = (...list: string[]): ReadonlySet<string> => new Set(list);

const TYPES = allowedValues(
  'start',
  'mode',
  'state',
  'command',
  'process',
  'refused',
  'caught',
  'exit',
  'retry',
  'turn_wait',
  'takeover',
  'rerecord',
  'generation',
  'pause',
  'orphans',
  'log',
);
const CONNECTION_STATES = allowedValues(
  'starting',
  'manual',
  'idle',
  'connecting',
  'connected',
  'offline',
  'paused',
  'signed_out',
  'incompatible',
  'error',
  'not_installed',
  'inactive',
  'stopped',
);
const COMMANDS = allowedValues(
  'thread contract',
  'auth status',
  'org current',
  'thread create',
  'thread status',
  'thread share',
  'thread unshare',
  'thread invite',
  'worktree list',
  'worktree create',
  'worktree attach',
  'worktree detach',
  'thread capture start',
  'thread capture stop',
);
const PROCESSES = allowedValues('append', 'watch', 'mount');
const EXIT_STEPS = allowedValues(
  'captures',
  'flush',
  'commands',
  'teardown',
  'stopping',
  'reads',
  'end',
);
const RETRIES = allowedValues(
  'connect',
  'watch',
  'send',
  'mount',
  'mount_restart',
);
const TURN_WAIT_EVENTS = allowedValues('set', 'end');
const TURN_WAIT_REASONS = allowedValues('idle', 'own_run', 'new_thread');
const TAKEOVER_BY = allowedValues('self', 'other');
const MOVE_REASONS = allowedValues(
  'journal_lost',
  'state_lost',
  'sequence_gap',
);
const PAUSE_EVENTS = allowedValues(
  'asked',
  'takes_effect',
  'sending_stopped',
  'resumed',
);
const ORPHANS_OF = allowedValues('own', 'others');
const ORPHAN_OUTCOMES: ReadonlyArray<readonly [string, string]> = [
  ['exited', 'exited'],
  ['notDelta', 'not_delta'],
  ['unknown', 'unknown'],
  ['stopped', 'stopped'],
  ['killed', 'killed'],
  ['running', 'running'],
];

/**
 * The error codes pi.delta.error.code keeps; any other is `other`. Codes the
 * Delta extension makes itself; codes of Delta that its code, tests and
 * stand-in of `delta` name; codes seen from Delta in use; and Node's codes
 * for file and process errors. The list grows as codes are seen from Delta
 * in use.
 */
const CODES = allowedValues(
  // Made by the Delta extension.
  'append_exited',
  'append_start_failed',
  'auth_unknown',
  'cwd_missing',
  'failed',
  'mount_timeout',
  'no_producer_state',
  'not_installed',
  'spawn_failed',
  'stopped',
  'timeout',
  'unexpected_output',
  'unknown',
  'unparsable',
  'watch_exited',
  'watch_timeout',
  // Delta's, named by the Delta extension's code.
  'invalid_reference',
  'not_shared',
  'not_visible',
  'reload_required',
  'sequence_gap',
  'unknown_command',
  // Delta's, named by the Delta extension's tests and stand-in.
  'checkout_inactive',
  'disconnected',
  'identity_mismatch',
  'internal',
  'invalid_record',
  'invalid_request',
  'not_permitted',
  'worktree_conflict',
  // Seen from Delta in use, in the diagnostic logs of sessions run with it.
  'app_unavailable',
  'cloud_request_failed',
  // Node's, for file and process errors.
  'EACCES',
  'EAGAIN',
  'EBUSY',
  'ECONNRESET',
  'EDQUOT',
  'EEXIST',
  'EIO',
  'EISDIR',
  'EMFILE',
  'ENAMETOOLONG',
  'ENFILE',
  'ENOENT',
  'ENOSPC',
  'ENOTDIR',
  'EPERM',
  'EPIPE',
  'EROFS',
  'ETIMEDOUT',
);

/**
 * The places pi.delta.caught.where keeps, as the Delta extension writes
 * them (the words its code passes when it notes a caught error, in lower
 * case with hyphens); any other is `other`.
 */
const PLACES = allowedValues(
  'delta-cleanup-failed',
  'delta-connect-failed',
  'delta-could-not-start-a-new-thread',
  'delta-extension-error',
  'delta-journal-compaction-failed',
  'delta-journal-write-failed',
  'delta-mount-failed',
  'delta-pause-failed',
  'delta-reconnect-failed',
  'delta-setup-failed',
  'delta-state-write-failed',
  'delta-teardown-failed',
  'delta-thread-creation-failed',
  'delta-watch-failed',
  'delta-worktree-attach-failed',
  'fence-mark',
  'journal-write',
);

/** `value` when it's one of `known`, `fallback` otherwise. */
const memberOr = (
  value: unknown,
  known: ReadonlySet<string>,
  fallback = 'other',
): string => (typeof value === 'string' && known.has(value) ? value : fallback);

/** A count or a duration: a finite, non-negative number. */
const toAmount = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;

const toSeconds = (ms: unknown): number | undefined => {
  const value = toAmount(ms);
  return value === undefined ? undefined : value / 1000;
};

/** An error code as pi.delta.error.code has it: `none` when there's none. */
const toErrorCode = (value: unknown): string =>
  value === undefined ? 'none' : memberOr(value, CODES);

/**
 * A session or subagent ID, when it's a string of at most `MAX_ID_LENGTH`
 * characters.
 */
const toSessionId = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length <= MAX_ID_LENGTH
    ? value
    : undefined;

/** What reading entries remembers between them, for one session. */
interface Reader {
  /** By controller (session and subagent IDs): last connection and error. */
  controllers: Map<string, {conn?: string; error?: string}>;
}

const newReader = (): Reader => ({controllers: new Map()});

/**
 * A controller's session and subagent IDs, as a key that is never an
 * attribute; undefined when either isn't an ID.
 */
function controllerKey(e: Record<string, unknown>): string | undefined {
  const session = toSessionId(e.session);
  const subagent = e.subagent === undefined ? '' : toSessionId(e.subagent);
  if (session === undefined || subagent === undefined) return undefined;
  return `${session}\u0000${subagent}`;
}

/** What is remembered of a controller, or undefined without its IDs. */
function controller(
  reader: Reader,
  e: Record<string, unknown>,
): {conn?: string; error?: string} | undefined {
  const key = controllerKey(e);
  if (key === undefined) return undefined;
  let found = reader.controllers.get(key);
  if (!found) {
    if (reader.controllers.size >= MAX_CONTROLLERS) {
      const oldest = reader.controllers.keys().next().value;
      if (oldest !== undefined) reader.controllers.delete(oldest);
    }
    found = {};
    reader.controllers.set(key, found);
  }
  return found;
}

/**
 * The measurements one entry gives. A field of the wrong type gives none of
 * the measurements it's needed for, and a word that isn't known is `other`.
 */
function measure(reader: Reader, entry: unknown): Measurement[] {
  if (!isRecord(entry)) {
    return [['entries', 1, {'pi.delta.role': 'session', ...unknownType}]];
  }
  const role = {
    'pi.delta.role':
      typeof entry.subagent === 'string' ? 'subagent' : 'session',
  };
  const type = entry.type;
  if (entry.v !== 1 || typeof type !== 'string' || !TYPES.has(type))
    return [['entries', 1, {...role, ...unknownType}]];
  const e = entry;
  const out: Measurement[] = [
    ['entries', 1, {...role, 'pi.delta.entry.type': type}],
  ];
  const add = (key: MetricKey, value: number | undefined, attrs = {}) => {
    if (value !== undefined) out.push([key, value, {...role, ...attrs}]);
  };
  const queued = (at: string) =>
    add('queued', toAmount(e.queued), {'pi.delta.records.noted_at': at});

  switch (e.type) {
    case 'start': {
      const key = controllerKey(e);
      if (key !== undefined) reader.controllers.delete(key);
      add('starts', 1, {'pi.delta.start.recovered': e.recovered === true});
      queued('start');
      break;
    }
    case 'state': {
      const last = controller(reader, e);
      if (last && typeof e.conn === 'string') {
        const to = memberOr(e.conn, CONNECTION_STATES);
        const from = last.conn ?? 'none';
        if (to !== from) {
          add('connection', 1, {
            'pi.delta.connection.from': from,
            'pi.delta.connection.to': to,
          });
        }
        last.conn = to;
      }
      if (last && e.error === true) {
        const shown = toErrorCode(e.errorCode);
        if (shown !== last.error) {
          add('stateErrors', 1, {'pi.delta.error.code': shown});
        }
        last.error = shown;
      } else if (last && e.error === false) {
        last.error = undefined;
      }
      queued('state');
      break;
    }
    case 'command': {
      if (typeof e.ok !== 'boolean') break;
      add('command', toSeconds(e.ms), {
        'pi.delta.command': memberOr(e.command, COMMANDS),
        'pi.delta.command.ok': e.ok,
        ...(e.ok
          ? {}
          : {
              'pi.delta.error.code': toErrorCode(e.code),
              ...(typeof e.retryable === 'boolean'
                ? {'pi.delta.error.retryable': e.retryable}
                : {}),
            }),
      });
      break;
    }
    case 'process': {
      const kind = memberOr(e.process, PROCESSES);
      if (e.event === 'exit' && typeof e.asked === 'boolean') {
        const status =
          typeof e.signal === 'string'
            ? 'signal'
            : e.exitCode === 0
              ? 'exit_zero'
              : typeof e.exitCode === 'number'
                ? 'exit_nonzero'
                : 'none';
        add('process', toSeconds(e.ms), {
          'pi.delta.process': kind,
          'pi.delta.process.asked': e.asked,
          'pi.delta.process.status': status,
          'pi.delta.error.code': toErrorCode(e.code),
        });
      } else if (e.event === 'error') {
        add('processErrors', 1, {
          'pi.delta.process': kind,
          'pi.delta.error.code': toErrorCode(e.code),
          ...(typeof e.retryable === 'boolean'
            ? {'pi.delta.error.retryable': e.retryable}
            : {}),
        });
      }
      break;
    }
    case 'refused':
      add('refused', 1);
      break;
    case 'caught':
      add('caught', 1, {
        'pi.delta.caught.where': memberOr(e.where, PLACES),
        'pi.delta.error.code': toErrorCode(e.code),
      });
      break;
    case 'exit': {
      if (e.step === 'begin') {
        queued('exit_begin');
        break;
      }
      add('exitStep', toSeconds(e.ms), {
        'pi.delta.exit.step': memberOr(e.step, EXIT_STEPS),
      });
      if (e.step === 'flush' && typeof e.owed === 'boolean') {
        add('exitLeft', toAmount(e.left), {'pi.delta.exit.owed': e.owed});
      }
      if (e.step === 'end') {
        add('exit', toSeconds(e.totalMs));
        queued('exit_end');
      }
      break;
    }
    case 'retry':
      add('retry', toSeconds(e.ms), {
        'pi.delta.retry.what': memberOr(e.what, RETRIES),
      });
      break;
    case 'turn_wait':
      add('turnWaits', 1, {
        'pi.delta.turn_wait.event': memberOr(e.event, TURN_WAIT_EVENTS),
        'pi.delta.turn_wait.reason':
          e.reason === undefined
            ? 'none'
            : memberOr(e.reason, TURN_WAIT_REASONS),
      });
      break;
    case 'takeover':
      add('takeovers', 1, {
        'pi.delta.takeover.by': memberOr(e.by, TAKEOVER_BY),
      });
      break;
    case 'rerecord':
      add('rerecord', toAmount(e.records));
      break;
    case 'generation':
      add('moves', 1, {
        'pi.delta.thread.move.reason': memberOr(e.reason, MOVE_REASONS),
      });
      break;
    case 'pause':
      add('pauses', 1, {
        'pi.delta.pause.event': memberOr(e.event, PAUSE_EVENTS),
      });
      break;
    case 'orphans': {
      const of = memberOr(e.of, ORPHANS_OF);
      const found = toAmount(e.found);
      if (found) add('orphansFound', found, {'pi.delta.orphans.of': of});
      for (const [field, outcome] of ORPHAN_OUTCOMES) {
        const n = toAmount(e[field]);
        if (n) {
          add('orphans', n, {
            'pi.delta.orphans.of': of,
            'pi.delta.orphans.outcome': outcome,
          });
        }
      }
      break;
    }
    case 'log': {
      const n = toAmount(e.dropped);
      if (n) add('logDropped', n);
      break;
    }
  }
  return out;
}

const unknownType = {'pi.delta.entry.type': 'unknown'};

// ── The extension ───────────────────────────────────────────────────────────

/**
 * Waits for `work`, or for `ms`, whichever ends first; never rejects. When
 * `ms` runs out first, the work goes on.
 */
function waitAtMost(ms: number, work: Promise<unknown>): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    work.then(done, done);
  });
}

export default function (pi: ExtensionAPI) {
  let pipeline: Pipeline<Instruments> | undefined;
  /** What the pipeline gave once it started; undefined until then. */
  let ready: Instruments | undefined;
  const reader = newReader();
  const pending: Measurement[] = [];
  let cwd: string | undefined;
  /** Nothing more is recorded: shut down, or metrics aren't to be sent. */
  let closed = false;
  let drainScheduled = false;
  let work: Promise<void> = Promise.resolve();
  let finishing: Promise<void> | undefined;
  /** The session whose Delta log has begun and not yet ended. */
  let openLog: string | undefined;
  /** After `session_shutdown`: the only session still listened to. */
  let endingLog: string | undefined;
  let endTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;

  /** Records nothing more and stops listening. */
  const stopListening = (): void => {
    closed = true;
    if (endTimer) clearTimeout(endTimer);
    try {
      unsubscribe?.();
    } catch {
      // Already gone with its session.
    }
  };

  /** Records what's queued, starting the pipeline the first time. */
  const drain = async (): Promise<void> => {
    try {
      if (pending.length === 0) return;
      if (!pipeline) {
        // Stopped before the pipeline was made: it never will be.
        if (closed) {
          pending.length = 0;
          return;
        }
        pipeline = deltaPipeline();
        pipeline.captureTags(cwd ?? process.cwd());
      }
      const m = await pipeline.instruments();
      const batch = pending.splice(0);
      if (!m) {
        // Not to be sent, or couldn't start: it won't try again, so there's
        // nothing to listen for.
        stopListening();
        return;
      }
      ready = m;
      for (const measurement of batch) record(m, measurement);
    } catch {
      // Telemetry never reaches the session.
    }
  };
  /** Drains after any drain already running; never rejects. */
  const drainNow = (): Promise<void> => {
    work = work.then(drain, drain);
    return work;
  };

  /** Stops listening, records what's queued and shuts the pipeline down. */
  const finish = (): Promise<void> => {
    finishing ??= (async () => {
      stopListening();
      await drainNow();
      try {
        await pipeline?.shutdown();
      } catch {
        // Telemetry never reaches the session.
      }
    })().catch(() => undefined);
    return finishing;
  };

  const listener = (data: unknown): void => {
    try {
      if (closed) return;
      const e = isRecord(data) ? data : undefined;
      const session = toSessionId(e?.session);
      const own = e !== undefined && e.v === 1 && e.subagent === undefined;
      if (endingLog !== undefined) {
        if (session !== endingLog) return;
        // A new controller of the session has begun its log: the entries
        // from here are the next listener's.
        if (own && e.type === 'start') {
          void finish();
          return;
        }
      }
      if (own && e.type === 'start') openLog = session;
      const ended =
        own &&
        e.type === 'exit' &&
        e.step === 'end' &&
        session !== undefined &&
        session === openLog;
      if (ended) openLog = undefined;
      for (const measurement of measure(reader, data)) {
        if (pending.length < MAX_PENDING) pending.push(measurement);
      }
      if (ended && endingLog !== undefined) {
        void finish();
      } else if (!drainScheduled) {
        drainScheduled = true;
        setImmediate(() => {
          drainScheduled = false;
          void drainNow();
        });
      }
    } catch {
      // S12.7: an entry that throws here would stop the Delta extension
      // giving any more.
    }
  };

  try {
    unsubscribe = pi.events.on(CHANNEL, listener);
  } catch {
    closed = true;
  }

  /**
   * At shutdown before the pipeline has started: stops listening, drops what
   * is queued, and neither makes nor starts a pipeline. One whose start is
   * under way is shut down.
   */
  const abandon = (): Promise<void> => {
    finishing ??= (async () => {
      stopListening();
      pending.length = 0;
      await pipeline?.shutdown();
    })().catch(() => undefined);
    return finishing;
  };

  pi.on('session_start', () => {
    cwd = process.cwd();
  });

  pi.on('session_shutdown', async () => {
    if (ready === undefined) {
      // Nothing has been recorded yet: starting the pipeline now could run
      // `git` for the tags inside this wait, so it isn't started.
      await waitAtMost(SHUTDOWN_LIMIT_MS, abandon());
      return;
    }
    if (openLog === undefined || closed) {
      await waitAtMost(SHUTDOWN_LIMIT_MS, finish());
      return;
    }
    // The Delta extension's own handler, which notes pi's exit and ends the
    // log, runs after this one: send what's here now, and shut down when
    // the log ends, a new one begins, or END_WAIT_MS have passed.
    endingLog = openLog;
    endTimer = setTimeout(() => void finish(), END_WAIT_MS);
    endTimer.unref?.();
    const flushed = (async () => {
      await drainNow();
      if (!closed) await pipeline?.flush();
    })().catch(() => undefined);
    await waitAtMost(SHUTDOWN_LIMIT_MS, flushed);
  });
}
