// Turns other participants' items from the watch into context batches for
// the agent, and remembers what was delivered.
//
// Items are tracked by their opaque `id`: `item` replaces, `item.append`
// adds a suffix, `remove` deletes. Adjacent agent messages merge into one
// growing item, so "complete" is a judgement: pending items are flushed when
// the thread's turn goes idle, or when every message has been closed and
// unchanged for a quiet period (an open tool call never holds messages back).
// A reconnect replays a full snapshot, so what was delivered of each item
// (its length and a hash of that text) is persisted: text that extends what
// was delivered sends only the new part, and text that differs is sent whole,
// marked as an edit. Entries in a batch follow the thread's `after_id` order.
//
// A batch is only committed once it is known to be in pi's transcript: at
// once for an idle append, at the custom message's `message_end` for a
// steer. A steer that never arrived (the run was aborted) is dropped and the
// items are flushed again as an idle append.
//
// The delivered map loses an item when Delta removes it; otherwise it holds
// at most one entry per item in the thread.

import {createHash} from 'node:crypto';
import type {DeliveredMark} from './store.ts';
import type {RemoteItem} from './watch.ts';

/** What each kind of remote item does. Change the policy here. */
export type ItemPolicy = 'context' | 'count' | 'ignore';

export function itemPolicy(kind: string): ItemPolicy {
  switch (kind) {
    case 'user_message':
    case 'agent_message':
    case 'cross_agent_message':
      return 'context';
    case 'tool_call':
      return 'count';
    default:
      // agent_thought, comments, compaction, notices and unknown kinds
      return 'ignore';
  }
}

export const CONTEXT_MESSAGE_TYPE = 'delta-activity';

export interface BatchEntry {
  id: string;
  author: string;
  kind: string;
  text: string;
  /** Length of the item's whole text once this batch is delivered. */
  length: number;
  /** Hash of the item's whole text once this batch is delivered. */
  hash: string;
  /** This is the new part of an item delivered before. */
  continued: boolean;
  /** The item's text changed after it was delivered; this is all of it. */
  edited: boolean;
}

export interface ContextBatch {
  batchId: string;
  content: string;
  entries: BatchEntry[];
  /** Tool-call item IDs summarised by count. */
  counted: string[];
}

export type Delivery = 'append' | 'steer' | 'deferred';

export interface InboxOptions {
  /** Persisted: item ID -> what was delivered (a bare length in older files). */
  delivered: Record<string, DeliveredMark | number>;
  /** Hand a batch to pi; say how it went. */
  deliver(batch: ContextBatch): Delivery;
  /** The delivered map changed. */
  onChange(): void;
  quietMs: number;
  now?: () => number;
  newId?: () => string;
}

interface Tracked {
  item: RemoteItem;
  text: string;
  changedAt: number;
  /** Arrival order, to break ties. */
  arrival: number;
}

export const KIND_LABEL: Record<string, string> = {
  user_message: 'message',
  agent_message: 'agent reply',
  cross_agent_message: 'message from another agent',
};

function itemText(item: RemoteItem): string {
  return typeof item.content?.text === 'string' ? item.content.text : '';
}

function authorOf(item: RemoteItem): string {
  if (item.kind === 'cross_agent_message' && item.content?.sender) {
    return String(item.content.sender);
  }
  return item.author?.name || 'someone';
}

export function textHash(text: string): string {
  return createHash('sha256').update(text).digest('base64url').slice(0, 22);
}

export function formatBatch(entries: BatchEntry[], toolCalls: number): string {
  const extra =
    toolCalls > 0
      ? ` They also made ${toolCalls} tool call${toolCalls === 1 ? '' : 's'}, not shown.`
      : '';
  const lines = [
    `Activity from other participants in the shared Delta thread for this session. The local user has not asked you to act on it.${extra}`,
  ];
  for (const e of entries) {
    const label = KIND_LABEL[e.kind] ?? e.kind;
    const note = e.edited ? ', edited' : e.continued ? ', continued' : '';
    lines.push('', `${e.author} (${label}${note}):`, e.text);
  }
  return lines.join('\n');
}

let counter = 0;

/** What of an item is new: the text to send, and how it relates to before. */
interface Fresh {
  text: string;
  continued: boolean;
  edited: boolean;
}

export class Inbox {
  private readonly items = new Map<string, Tracked>();
  /** `after_id` of every item seen since the last snapshot, ignored kinds too. */
  private readonly afterOf = new Map<string, string | null>();
  private delivered: Record<string, DeliveredMark | number>;
  private inflight: ContextBatch | undefined;
  /** Unref'd (a late quiet check is harmless) and cleared by `close`. */
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly options: InboxOptions;
  private closed = false;
  private arrivals = 0;

  constructor(options: InboxOptions) {
    this.options = options;
    this.delivered = options.delivered;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** Replaces the delivered map (a new generation starts empty). */
  setDelivered(delivered: Record<string, DeliveredMark | number>): void {
    this.delivered = delivered;
    this.items.clear();
    this.afterOf.clear();
    this.inflight = undefined;
  }

  /** A watch (re)connected: a full snapshot follows. */
  reset(): void {
    this.items.clear();
    this.afterOf.clear();
  }

  item(item: RemoteItem): void {
    this.afterOf.set(item.id, item.after_id ?? null);
    if (itemPolicy(item.kind) === 'ignore') {
      this.items.delete(item.id);
      return;
    }
    this.items.set(item.id, {
      item,
      text: itemText(item),
      changedAt: this.now(),
      arrival: ++this.arrivals,
    });
    this.schedule();
  }

  append(id: string, text: string): void {
    const tracked = this.items.get(id);
    if (!tracked) return;
    tracked.text += text;
    tracked.changedAt = this.now();
    this.schedule();
  }

  remove(id: string): void {
    this.items.delete(id);
    this.afterOf.delete(id);
    if (this.delivered[id] !== undefined) {
      delete this.delivered[id];
      this.options.onChange();
    }
  }

  turn(state: string): void {
    if (state === 'idle') this.flush();
  }

  /** Items with something not yet delivered (or in flight). */
  pendingCount(): number {
    let n = 0;
    for (const [id] of this.items) if (this.undelivered(id)) n++;
    return n;
  }

  private mark(id: string): DeliveredMark | undefined {
    const inflight = this.inflight?.entries.find((e) => e.id === id);
    if (inflight) return {length: inflight.length, hash: inflight.hash};
    if (this.inflight?.counted.includes(id)) return {length: 0};
    const v = this.delivered[id];
    if (v === undefined) return undefined;
    return typeof v === 'number' ? {length: v} : v;
  }

  /** The part of a message item not yet delivered, if any. */
  private fresh(id: string): Fresh | undefined {
    const tracked = this.items.get(id);
    if (!tracked) return undefined;
    const text = tracked.text;
    const sent = this.mark(id);
    if (!sent) {
      return text === '' ? undefined : {text, continued: false, edited: false};
    }
    const extends_ =
      text.length >= sent.length &&
      (sent.hash === undefined ||
        textHash(text.slice(0, sent.length)) === sent.hash);
    if (extends_) {
      return text.length > sent.length
        ? {
            text: text.slice(sent.length),
            continued: sent.length > 0,
            edited: false,
          }
        : undefined;
    }
    return text === '' ? undefined : {text, continued: false, edited: true};
  }

  private undelivered(id: string): boolean {
    const tracked = this.items.get(id);
    if (!tracked) return false;
    if (itemPolicy(tracked.item.kind) === 'count') {
      return this.mark(id) === undefined;
    }
    return this.fresh(id) !== undefined;
  }

  private schedule(): void {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      try {
        this.quietCheck();
      } catch {
        // never escape a timer
      }
    }, this.options.quietMs);
    this.timer.unref?.();
  }

  private quietCheck(): void {
    const now = this.now();
    for (const [id, tracked] of this.items) {
      if (itemPolicy(tracked.item.kind) === 'count') continue;
      if (!this.undelivered(id)) continue;
      if (tracked.item.open || now - tracked.changedAt < this.options.quietMs) {
        this.schedule(); // look again while anything is pending
        return;
      }
    }
    this.flush();
  }

  /** Distance along the `after_id` chain from the first known item. */
  private depth(id: string, memo: Map<string, number>): number {
    const path: string[] = [];
    let at: string | null | undefined = id;
    let base = 0;
    while (at !== null && at !== undefined && this.afterOf.has(at)) {
      const known = memo.get(at);
      if (known !== undefined) {
        base = known + 1;
        break;
      }
      if (path.includes(at)) break; // a cycle: stop
      path.push(at);
      at = this.afterOf.get(at);
    }
    // path[0] is `id`; the last element has no known predecessor.
    for (let i = path.length - 1; i >= 0; i--) {
      memo.set(path[i] as string, base + (path.length - 1 - i));
    }
    return memo.get(id) ?? 0;
  }

  /** Builds and hands over a batch of everything undelivered. */
  flush(): void {
    if (this.closed || this.inflight) return;
    const entries: (BatchEntry & {arrival: number})[] = [];
    const counted: string[] = [];
    for (const [id, tracked] of this.items) {
      if (itemPolicy(tracked.item.kind) === 'count') {
        if (this.undelivered(id)) counted.push(id);
        continue;
      }
      const fresh = this.fresh(id);
      if (!fresh) continue;
      entries.push({
        id,
        author: authorOf(tracked.item),
        kind: tracked.item.kind,
        text: fresh.text,
        length: tracked.text.length,
        hash: textHash(tracked.text),
        continued: fresh.continued,
        edited: fresh.edited,
        arrival: tracked.arrival,
      });
    }
    if (entries.length === 0) {
      // Tool calls alone are not worth a message: mark them handled.
      if (counted.length > 0) {
        this.commit({batchId: '', content: '', entries: [], counted});
      }
      return;
    }
    const memo = new Map<string, number>();
    entries.sort(
      (a, b) =>
        this.depth(a.id, memo) - this.depth(b.id, memo) ||
        a.arrival - b.arrival,
    );
    const ordered: BatchEntry[] = entries.map(({arrival: _, ...e}) => e);
    const batch: ContextBatch = {
      batchId: this.options.newId?.() ?? `delta-${Date.now()}-${++counter}`,
      content: formatBatch(ordered, counted.length),
      entries: ordered,
      counted,
    };
    const result = this.options.deliver(batch);
    if (result === 'append') this.commit(batch);
    else if (result === 'steer') this.inflight = batch;
    else this.schedule();
  }

  private commit(batch: ContextBatch): void {
    for (const e of batch.entries) {
      this.delivered[e.id] = {length: e.length, hash: e.hash};
    }
    for (const id of batch.counted) {
      if (this.delivered[id] === undefined) this.delivered[id] = {length: 0};
    }
    this.options.onChange();
    if (this.pendingCount() > 0) this.schedule();
  }

  /** The custom message for `batchId` reached the transcript. */
  confirm(batchId: string): void {
    if (this.inflight?.batchId !== batchId) return;
    const batch = this.inflight;
    this.inflight = undefined;
    this.commit(batch);
  }

  /** The run settled. A steer that never arrived is sent again as an append. */
  runSettled(): void {
    this.inflight = undefined;
    this.flush();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
