// Reading a session's diagnostic log (`diagnostics.ts`) in tests: its
// entries as written, a stand-in for pi's event bus that keeps what it is
// given, and an entry's short label for checking an order.

import {readFileSync} from 'node:fs';
import path from 'node:path';
import type {Entry, EventSink} from '../diagnostics.ts';
import type {FakeDelta} from './helpers.ts';

/**
 * The event bus channel of the log's entries (S12.7). Written out here
 * rather than imported, so that the tests of a whole session can run, and
 * fail, against code that has no diagnostic log.
 */
export const CHANNEL = 'delta:diagnostics';

/** The log's file, and the part before it. */
export function logFiles(fake: FakeDelta, sessionId = 'session-1') {
  return {
    file: path.join(fake.stateDir, `${sessionId}.diagnostics.jsonl`),
    previous: path.join(fake.stateDir, `${sessionId}.diagnostics.1.jsonl`),
  };
}

/** The file's bytes, or '' when there is none. */
export function logText(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** Every entry written for the session, the part before first. */
export function entries(fake: FakeDelta, sessionId = 'session-1'): Entry[] {
  const {file, previous} = logFiles(fake, sessionId);
  return (logText(previous) + logText(file))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Entry);
}

/**
 * A stand-in for `pi.events`: `got` keeps what is given on the log's channel,
 * `everything` what is given on any channel.
 */
export function recordingBus(): EventSink & {
  got: Entry[];
  everything: {channel: string; data: unknown}[];
  all: number;
} {
  const bus = {
    got: [] as Entry[],
    everything: [] as {channel: string; data: unknown}[],
    get all() {
      return bus.everything.length;
    },
    emit(channel: string, data: unknown) {
      bus.everything.push({channel, data});
      if (channel === CHANNEL) bus.got.push(data as Entry);
    },
  };
  return bus;
}

/**
 * An entry in a few words: its type, then what it is about, such as
 * `command:thread create:ok`, `process:watch:exit` or `state:connected`.
 */
export function label(e: Entry): string {
  switch (e.type) {
    case 'state':
      return `state:${e.shown}`;
    case 'command':
      return `command:${e.command}:${e.ok ? 'ok' : e.code}`;
    case 'process':
      return `process:${e.process}:${e.event}`;
    case 'exit':
      return `exit:${e.step}`;
    case 'mode':
      return `mode:${e.mode}:${e.from}`;
    default:
      return String(e.type);
  }
}

/**
 * The first of `wanted` not found in `labels` in that order after the ones
 * before it, or undefined when all are.
 */
export function missingInOrder(
  labels: string[],
  wanted: string[],
): string | undefined {
  let at = 0;
  for (const w of wanted) {
    const found = labels.indexOf(w, at);
    if (found < 0) return w;
    at = found + 1;
  }
  return undefined;
}

/** What a failure shows: the labels, one per line. */
export const listing = (list: Entry[]) => list.map(label).join('\n');
