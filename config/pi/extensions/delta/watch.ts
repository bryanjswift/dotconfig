// The long-lived `thread watch` child, parsed into typed callbacks. Started
// with `--source`/`--external-id`, it hides this producer's own records, so
// every item that arrives is someone else's. Unknown event types are skipped.

import type {CliResult, DeltaCli, DeltaError, ProducerInfo} from './cli.ts';
import {toDeltaError} from './delta-output.ts';
import type {ChildExit, LineChild} from './processes.ts';
import {stopChild} from './processes.ts';

export interface RemoteAuthor {
  user_id?: string | null;
  name?: string | null;
  actor_id?: string | null;
}

export interface RemoteItem {
  id: string;
  kind: string;
  author?: RemoteAuthor | null;
  open?: boolean;
  /** The item this one follows, or null for the first. */
  after_id?: string | null;
  turn_id?: string | null;
  content?: {text?: string; sender?: string} & Record<string, unknown>;
}

export type WatchEvent =
  | {type: 'ready'; producer: ProducerInfo | null}
  | {type: 'live'}
  | {type: 'item'; item: RemoteItem}
  | {type: 'item.append'; id: string; text: string}
  | {type: 'remove'; id: string}
  | {type: 'turn'; state: string}
  | {type: 'producer.turn'; sequence: number; status: string}
  | {type: 'error'; error: DeltaError};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One watch line to an event, or undefined for unknown or malformed ones. */
export function parseWatchEvent(value: unknown): WatchEvent | undefined {
  const error = toDeltaError(value);
  if (error) return {type: 'error', error};
  if (!isRecord(value) || typeof value.type !== 'string') return undefined;
  switch (value.type) {
    case 'ready': {
      const p = value.producer;
      let producer: ProducerInfo | null = null;
      if (isRecord(p)) {
        const turn = isRecord(p.turn)
          ? {
              sequence:
                typeof p.turn.sequence === 'number' ? p.turn.sequence : -1,
              status: typeof p.turn.status === 'string' ? p.turn.status : '',
            }
          : null;
        producer = {
          nextSequence:
            typeof p.next_sequence === 'number' ? p.next_sequence : undefined,
          turn,
        };
      }
      return {type: 'ready', producer};
    }
    case 'live':
      return {type: 'live'};
    case 'item': {
      const item = value.item;
      if (
        !isRecord(item) ||
        typeof item.id !== 'string' ||
        typeof item.kind !== 'string'
      ) {
        return undefined;
      }
      return {
        type: 'item',
        item: {
          id: item.id,
          kind: item.kind,
          author: isRecord(item.author) ? (item.author as RemoteAuthor) : null,
          open: item.open === true,
          after_id: typeof item.after_id === 'string' ? item.after_id : null,
          turn_id: typeof item.turn_id === 'string' ? item.turn_id : null,
          content: isRecord(item.content)
            ? (item.content as RemoteItem['content'])
            : {},
        },
      };
    }
    case 'item.append':
      return typeof value.id === 'string' && typeof value.text === 'string'
        ? {type: 'item.append', id: value.id, text: value.text}
        : undefined;
    case 'remove':
      return typeof value.id === 'string'
        ? {type: 'remove', id: value.id}
        : undefined;
    case 'turn':
      return typeof value.state === 'string'
        ? {type: 'turn', state: value.state}
        : undefined;
    case 'producer.turn':
      return typeof value.sequence === 'number' &&
        typeof value.status === 'string'
        ? {
            type: 'producer.turn',
            sequence: value.sequence,
            status: value.status,
          }
        : undefined;
    default:
      return undefined;
  }
}

export interface WatchHandlers {
  onEvent(event: WatchEvent): void;
  /** The child ended. `ready` says whether it had become ready. */
  onExit(info: {ready: boolean; error?: DeltaError; exit: ChildExit}): void;
  /** The child ended after `stop` was called, in place of `onExit`. */
  onStopped?(): void;
}

export class ThreadWatch {
  private child: LineChild | undefined;
  private ready = false;
  private lastError: DeltaError | undefined;
  private stopping = false;
  /** `stop`'s work, once begun. */
  private stopped: Promise<void> | undefined;
  private readonly handlers: WatchHandlers;
  private readyWaiter: ((r: CliResult<void>) => void) | undefined;
  private readonly cli: DeltaCli;
  /** The thread in the child's arguments. */
  readonly threadId: string;
  private readonly externalId: string;

  constructor(
    cli: DeltaCli,
    threadId: string,
    externalId: string,
    handlers: WatchHandlers,
  ) {
    this.cli = cli;
    this.threadId = threadId;
    this.externalId = externalId;
    this.handlers = handlers;
  }

  /** Until the child's output has closed: see `runningPid`. */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** The child's PID while it hasn't exited, for the state file. */
  get runningPid(): number | undefined {
    return this.child?.running() ? this.child.pid : undefined;
  }

  /** SIGTERM to the child and what it started, at once; for `process` exit. */
  killNow(): void {
    this.child?.killNow('SIGTERM');
  }

  get alive(): boolean {
    return this.child?.alive() ?? false;
  }

  /** Spawns the watch and resolves at `ready`, an error, exit or timeout. */
  start(timeoutMs: number): Promise<CliResult<void>> {
    return new Promise((resolve) => {
      let settled = false;
      const settle = (r: CliResult<void>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.readyWaiter = undefined;
        resolve(r);
      };
      this.readyWaiter = settle;
      // Cleared by `settle`, which the child's exit and `stop` reach.
      const timer = setTimeout(() => {
        settle({
          ok: false,
          error: {
            code: 'watch_timeout',
            message: 'delta thread watch did not become ready',
            retryable: true,
          },
        });
        void this.stop(1000);
      }, timeoutMs);
      this.child = this.cli.spawnWatch(this.threadId, this.externalId, {
        onJson: (value) => this.onJson(value),
        onExit: (exit) => {
          const error = exit.error ?? this.lastError;
          const wasReady = this.ready;
          this.child = undefined;
          settle({
            ok: false,
            error: error ?? {
              code: 'watch_exited',
              message: `delta thread watch exited (${exit.code ?? exit.signal})`,
              retryable: true,
            },
          });
          if (this.stopping) {
            this.handlers.onStopped?.();
          } else if (wasReady) {
            this.handlers.onExit({ready: wasReady, error, exit});
          }
        },
      });
    });
  }

  private onJson(value: unknown): void {
    const event = parseWatchEvent(value);
    if (!event) return;
    if (event.type === 'error') {
      this.lastError = event.error;
      return;
    }
    if (event.type === 'ready') {
      this.ready = true;
      this.handlers.onEvent(event);
      this.readyWaiter?.({ok: true, value: undefined});
      return;
    }
    this.handlers.onEvent(event);
  }

  /**
   * `stopChild`. Every call waits for the stop the first began. A `start`
   * still waiting for `ready` ends at once with a `stopped` error, its timer
   * cleared, also when the child's output stays open. The child stays
   * (`pid`, `killNow`) until it has exited, also when it outlives the stop.
   */
  stop(graceMs: number): Promise<void> {
    this.stopping = true;
    this.readyWaiter?.({
      ok: false,
      error: {
        code: 'stopped',
        message: 'stopped: the watch is stopping',
        retryable: false,
      },
    });
    this.stopped ??= stopChild(this.child, graceMs);
    return this.stopped;
  }
}
