// Reading what `delta` prints: its JSON, the shapes in it, and its errors.
//
// Every command gets `--json`, which is what makes failures print
// `{"error":{code,message,retryable,...}}`. One-shot commands may print one
// line or a pretty-printed object; long-lived ones print JSON Lines, except
// that `worktree mount` prints a multi-line error object, so line output is
// fed through an accumulator that joins lines until they parse.

import type {
  DeltaError,
  ProducerInfo,
  ThreadStatus,
  WorktreeEntry,
} from './cli.ts';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** The `error` member of a JSON error object, normalised. */
export function toDeltaError(value: unknown): DeltaError | undefined {
  if (!isRecord(value) || !isRecord(value.error)) return undefined;
  const e = value.error;
  return {
    code: str(e.code) ?? 'unknown',
    message: str(e.message) ?? str(e.code) ?? 'unknown error',
    retryable: e.retryable === true,
    retryAfterMs: num(e.retry_after_ms) ?? num(value.retry_after_ms),
    reason: str(e.reason),
  };
}

/**
 * A mount refused because the checkout is bound to a different worktree:
 * "checkout belongs to another worktree timeline" while that one is mounted,
 * "checkout <dir> is already bound to another worktree" after. Delta asks
 * plugins not to decide on `reason`, and the code (`worktree_conflict`) also
 * covers other conflicts, so the message decides.
 */
export function isBoundElsewhere(error: DeltaError): boolean {
  return /belongs to another worktree timeline|already bound to another worktree/i.test(
    error.message,
  );
}

/**
 * The worktree a thread already has from this repository, from an attach
 * refused with "the thread already has worktree <ref> from this repository".
 */
export function attachConflictReference(error: DeltaError): string | undefined {
  return /already has worktree (\S+?)[,;]? from this repository/i.exec(
    error.message,
  )?.[1];
}

/** Parses one-shot stdout: the whole of it, else the first line that parses. */
export function parseJsonOutput(stdout: string): unknown {
  const text = stdout.trim();
  if (text === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    // fall through to lines
  }
  for (const line of text.split('\n')) {
    try {
      return JSON.parse(line);
    } catch {
      // next
    }
  }
  return undefined;
}

/** Joins lines until they parse, for children that pretty-print errors. */
export class JsonLineAccumulator {
  private buffer: string[] = [];

  push(line: string): unknown | undefined {
    if (this.buffer.length === 0) {
      const trimmed = line.trim();
      if (trimmed === '') return undefined;
      try {
        return JSON.parse(trimmed);
      } catch {
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          this.buffer.push(line);
        }
        return undefined;
      }
    }
    this.buffer.push(line);
    try {
      const value = JSON.parse(this.buffer.join('\n'));
      this.buffer = [];
      return value;
    } catch {
      if (this.buffer.length > 500) this.buffer = [];
      return undefined;
    }
  }
}

function parseProducer(value: unknown): ProducerInfo | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const turn = isRecord(value.turn)
    ? {
        sequence: num(value.turn.sequence) ?? -1,
        status: str(value.turn.status) ?? 'unknown',
      }
    : value.turn === null
      ? null
      : undefined;
  return {nextSequence: num(value.next_sequence), turn};
}

export function parseThreadStatus(
  value: Record<string, unknown>,
): ThreadStatus {
  return {
    threadId: str(value.thread_id),
    title: str(value.title) ?? null,
    url: str(value.url) ?? null,
    visibility: str(value.visibility) ?? null,
    upload: isRecord(value.upload)
      ? {state: str(value.upload.state), error: value.upload.error}
      : null,
    access: isRecord(value.access) ? {state: str(value.access.state)} : null,
    producer: parseProducer(value.producer),
  };
}

export function parseWorktreeList(
  value: Record<string, unknown>,
): WorktreeEntry[] {
  const out: WorktreeEntry[] = [];
  const list = Array.isArray(value.worktrees) ? value.worktrees : [];
  for (const w of list) {
    if (!isRecord(w) || typeof w.reference !== 'string') continue;
    const dirs = Array.isArray(w.directories) ? w.directories : [];
    out.push({
      reference: w.reference,
      directories: dirs
        .map((d) => (isRecord(d) ? str(d.directory) : undefined))
        .filter((d): d is string => d !== undefined),
    });
  }
  return out;
}

export function lastLine(text: string): string {
  const lines = text.trim().split('\n');
  return (lines[lines.length - 1] ?? '').replace(/^delta:\s*/, '');
}
