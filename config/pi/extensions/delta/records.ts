// Pure translation from pi's messages and tool events to the ACP v2 updates
// that `delta thread append` records. No sequence numbers are assigned here
// (except by `renumberRecords`, which works on records already built) and
// nothing does I/O.
//
// Not recorded in this version, by design:
// - user `!`/`!!` shell commands: pi emits no message event for their output
//   (it would need scanning session entries for `bashExecution`);
// - compaction and branch summaries;
// - other extensions' custom messages, and this extension's own context
//   messages;
// - tool calls while they stream: a call is announced when its message ends;
// - nested tool calls made by another tool (`parentToolCallId`), which never
//   appear in the transcript.

import {Buffer} from 'node:buffer';
import path from 'node:path';

// ---------------------------------------------------------------------------
// ACP update shapes (the subset Delta accepts)

export type ContentBlock =
  | {type: 'text'; text: string}
  | {type: 'image'; data: string; mimeType: string};

export type ToolKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'think'
  | 'fetch'
  | 'switch_mode'
  | 'other';

export type ToolStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface MessageUpdate {
  sessionUpdate: 'user_message' | 'agent_message' | 'agent_thought';
  /** Assigned once, when the record is created; see `withMessageId`. */
  messageId?: string;
  content: ContentBlock[];
  /**
   * `delta.sender.external_id` names the producer that sent a user message:
   * a subagent's prompts come from the session that started it.
   */
  _meta?: {delta: {sender: {external_id: string}}};
}

export interface ToolLocation {
  path: string;
  line?: number;
}

export interface ToolCallContent {
  type: 'content';
  content: ContentBlock;
}

export interface ToolCallUpdate {
  sessionUpdate: 'tool_call_update';
  toolCallId: string;
  name?: string;
  title?: string;
  kind?: ToolKind;
  status?: ToolStatus;
  rawInput?: unknown;
  content?: ToolCallContent[];
  locations?: ToolLocation[];
}

export interface StateUpdate {
  sessionUpdate: 'state_update';
  state: 'running' | 'idle';
  stopReason?: 'end_turn' | 'cancelled';
}

export interface SessionInfoUpdate {
  sessionUpdate: 'session_info_update';
  title?: string;
}

export type AcpUpdate =
  | MessageUpdate
  | ToolCallUpdate
  | StateUpdate
  | SessionInfoUpdate;

export interface DeltaRecord {
  schemaVersion: 1;
  sequence: number;
  turnSequence?: number;
  update: AcpUpdate;
  /**
   * Journalled while paused: kept on this computer until resume, which
   * removes the mark. Only ever in the journal; a held record is never sent.
   */
  held?: true;
  /**
   * Delta refused it as `fenced` (or certainly will), so nothing was written:
   * it is to be recorded again in a new turn. Only ever in the journal; the
   * line sent is the one without the mark.
   */
  fenced?: true;
  /**
   * A reply still streaming: a later record with the same `messageId`
   * supersedes it. Only ever in the journal; the line sent is the one
   * without the mark.
   */
  partial?: true;
}

// ---------------------------------------------------------------------------
// pi inputs, structurally (pi's own types are assignable to these)

export interface PiContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  redacted?: boolean;
  data?: string;
  mimeType?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
}

export interface PiMessage {
  role: string;
  content?: string | readonly PiContentBlock[];
  customType?: string;
  stopReason?: string;
  errorMessage?: string;
}

export interface PiToolResult {
  content?: readonly PiContentBlock[];
}

// ---------------------------------------------------------------------------
// Tools

interface ToolSpec {
  kind: ToolKind;
  title: (args: Record<string, unknown>) => string;
  locations?: (args: Record<string, unknown>, cwd: string) => ToolLocation[];
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function firstLine(text: string, max = 120): string {
  const line = text.split('\n', 1)[0]?.trim() ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function pathLocation(
  args: Record<string, unknown>,
  cwd: string,
): ToolLocation[] {
  const p = str(args.path);
  if (!p) return [];
  const location: ToolLocation = {path: path.resolve(cwd, p)};
  const offset = args.offset;
  if (typeof offset === 'number' && Number.isInteger(offset) && offset >= 1) {
    location.line = offset;
  }
  return [location];
}

/** How each of pi's built-in tools is shown. Anything else is `other`. */
export const TOOL_TABLE: Readonly<Record<string, ToolSpec>> = {
  bash: {
    kind: 'execute',
    title: (a) => firstLine(str(a.command) ?? '') || 'bash',
  },
  read: {
    kind: 'read',
    title: (a) => `Read ${str(a.path) ?? ''}`.trim(),
    locations: pathLocation,
  },
  edit: {
    kind: 'edit',
    title: (a) => `Edit ${str(a.path) ?? ''}`.trim(),
    locations: (a, cwd) => pathLocation({path: a.path}, cwd),
  },
  write: {
    kind: 'edit',
    title: (a) => `Write ${str(a.path) ?? ''}`.trim(),
    locations: (a, cwd) => pathLocation({path: a.path}, cwd),
  },
  grep: {
    kind: 'search',
    title: (a) =>
      `Search for ${firstLine(str(a.pattern) ?? '', 80)}${str(a.path) ? ` in ${a.path}` : ''}`,
  },
  find: {
    kind: 'search',
    title: (a) =>
      `Find ${firstLine(str(a.pattern) ?? '', 80)}${str(a.path) ? ` in ${a.path}` : ''}`,
  },
  ls: {kind: 'search', title: (a) => `List ${str(a.path) ?? '.'}`},
};

function asArgs(args: unknown): Record<string, unknown> {
  return typeof args === 'object' && args !== null && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : {};
}

/** The full announcement of a tool call. */
export function toolCallAnnouncement(
  toolCallId: string,
  toolName: string,
  args: unknown,
  cwd: string,
  status: ToolStatus,
): ToolCallUpdate {
  const a = asArgs(args);
  const spec = TOOL_TABLE[toolName];
  const update: ToolCallUpdate = {
    sessionUpdate: 'tool_call_update',
    toolCallId,
    name: toolName,
    title: spec ? spec.title(a) || toolName : toolName,
    kind: spec?.kind ?? 'other',
    status,
    rawInput: args ?? null,
  };
  const locations = spec?.locations?.(a, cwd);
  if (locations && locations.length > 0) update.locations = locations;
  return update;
}

/** `tool_execution_start`: a patch when already announced, else the full call. */
export function toolStartUpdate(
  toolCallId: string,
  toolName: string,
  args: unknown,
  announced: boolean,
  cwd: string,
): ToolCallUpdate {
  if (announced) {
    return {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: 'in_progress',
    };
  }
  return toolCallAnnouncement(toolCallId, toolName, args, cwd, 'in_progress');
}

/** Tool output as tool-call content, cut to `limit` bytes with a note. */
export function toolResultContent(
  blocks: readonly PiContentBlock[] | undefined,
  limit: number,
): ToolCallContent[] {
  const out: ToolCallContent[] = [];
  let used = 0;
  let total = 0;
  let truncated = false;
  for (const block of blocks ?? []) {
    if (block.type === 'text' && typeof block.text === 'string') {
      const bytes = Buffer.byteLength(block.text);
      total += bytes;
      if (used + bytes <= limit) {
        out.push({type: 'content', content: {type: 'text', text: block.text}});
        used += bytes;
      } else {
        const room = limit - used;
        if (room > 0) {
          const cut = Buffer.from(block.text)
            .subarray(0, room)
            .toString('utf8')
            .replace(/�$/, '');
          out.push({type: 'content', content: {type: 'text', text: cut}});
        }
        used = limit;
        truncated = true;
      }
    } else if (
      block.type === 'image' &&
      typeof block.data === 'string' &&
      typeof block.mimeType === 'string'
    ) {
      const bytes = block.data.length;
      total += bytes;
      if (used + bytes <= limit) {
        out.push({
          type: 'content',
          content: {type: 'image', data: block.data, mimeType: block.mimeType},
        });
        used += bytes;
      } else {
        truncated = true;
      }
    }
  }
  if (truncated) {
    out.push({
      type: 'content',
      content: {
        type: 'text',
        text: `\n[Output truncated by pi: ${limit} of ${total} bytes sent to Delta]`,
      },
    });
  }
  return out;
}

/** `tool_execution_end`. */
export function toolEndUpdate(
  toolCallId: string,
  result: PiToolResult | undefined,
  isError: boolean,
  limit: number,
): ToolCallUpdate {
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId,
    status: isError ? 'failed' : 'completed',
    content: toolResultContent(result?.content, limit),
  };
}

// ---------------------------------------------------------------------------
// Messages

function contentBlocks(
  content: string | readonly PiContentBlock[] | undefined,
): ContentBlock[] {
  if (typeof content === 'string') {
    return content === '' ? [] : [{type: 'text', text: content}];
  }
  const out: ContentBlock[] = [];
  for (const block of content ?? []) {
    if (block.type === 'text' && typeof block.text === 'string') {
      if (block.text !== '') out.push({type: 'text', text: block.text});
    } else if (
      block.type === 'image' &&
      typeof block.data === 'string' &&
      typeof block.mimeType === 'string'
    ) {
      out.push({type: 'image', data: block.data, mimeType: block.mimeType});
    }
  }
  return out;
}

/** A user message as the model saw it. `undefined` when it has no content. */
export function userMessageUpdate(
  message: PiMessage,
  sender?: string,
): MessageUpdate | undefined {
  const content = contentBlocks(message.content);
  if (content.length === 0) return undefined;
  return sender
    ? {
        sessionUpdate: 'user_message',
        content,
        _meta: {delta: {sender: {external_id: sender}}},
      }
    : {sessionUpdate: 'user_message', content};
}

/** The plain text of a user message, for deriving a title. */
export function messageText(message: PiMessage): string {
  if (typeof message.content === 'string') return message.content;
  return (message.content ?? [])
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

/** A thinking or text block as a message update, or undefined when it shows nothing. */
function textBlockUpdate(block: PiContentBlock): MessageUpdate | undefined {
  if (block.type === 'thinking') {
    if (block.redacted || !block.thinking || block.thinking.trim() === '') {
      return undefined;
    }
    return {
      sessionUpdate: 'agent_thought',
      content: [{type: 'text', text: block.thinking}],
    };
  }
  if (block.type === 'text') {
    if (!block.text || block.text.trim() === '') return undefined;
    return {
      sessionUpdate: 'agent_message',
      content: [{type: 'text', text: block.text}],
    };
  }
  return undefined;
}

/**
 * An assistant message's blocks, in order: thinking, text and tool calls,
 * each with the index of the content block it came from (none for a string
 * message or the error note). Empty and redacted thinking are skipped (the
 * `claude-sdk` provider keeps only a signature). The empty message pi adds
 * after an abort records nothing. A provider error records its message so
 * the failure is visible.
 */
export function assistantBlocks(
  message: PiMessage,
  cwd: string,
): {index: number | undefined; update: AcpUpdate}[] {
  const updates: {index: number | undefined; update: AcpUpdate}[] = [];
  const blocks = typeof message.content === 'string' ? [] : message.content;
  if (typeof message.content === 'string' && message.content !== '') {
    updates.push({
      index: undefined,
      update: {
        sessionUpdate: 'agent_message',
        content: [{type: 'text', text: message.content}],
      },
    });
  }
  (blocks ?? []).forEach((block, index) => {
    const text = textBlockUpdate(block);
    if (text) updates.push({index, update: text});
    else if (block.type === 'toolCall' && typeof block.id === 'string') {
      updates.push({
        index,
        update: toolCallAnnouncement(
          block.id,
          typeof block.name === 'string' ? block.name : 'tool',
          block.arguments,
          cwd,
          'pending',
        ),
      });
    }
  });
  if (message.stopReason === 'error') {
    updates.push({
      index: undefined,
      update: {
        sessionUpdate: 'agent_message',
        content: [
          {
            type: 'text',
            text: `Error: ${message.errorMessage?.trim() || 'the model request failed'}`,
          },
        ],
      },
    });
  }
  return updates;
}

/** `assistantBlocks` without the block indexes. */
export function assistantUpdates(message: PiMessage, cwd: string): AcpUpdate[] {
  return assistantBlocks(message, cwd).map((b) => b.update);
}

/**
 * The thinking and text of an assistant message still streaming, as
 * `assistantBlocks` would record them, with their block indexes and the
 * number of characters in all of them. Only blocks before the first tool
 * call: a tool call is announced when the message ends, and text after it
 * must not appear in the thread ahead of it.
 */
export function streamedBlocks(message: PiMessage): {
  blocks: {index: number; update: MessageUpdate; length: number}[];
  length: number;
} {
  const blocks: {index: number; update: MessageUpdate; length: number}[] = [];
  let length = 0;
  if (typeof message.content === 'string' || !message.content) {
    return {blocks, length};
  }
  for (const [index, block] of message.content.entries()) {
    if (block.type === 'toolCall') break;
    const update = textBlockUpdate(block);
    if (!update) continue;
    const size = (block.thinking ?? block.text ?? '').length;
    blocks.push({index, update, length: size});
    length += size;
  }
  return {blocks, length};
}

/**
 * A streaming reply is sent at most every `baseMs`, and less often as it
 * grows: every partial carries the whole reply so far, so the interval
 * widens by `baseMs` for each `STREAM_STEP_CHARS` characters, which keeps
 * what is sent per second roughly flat (about 8,000 characters per `baseMs`).
 */
export const STREAM_STEP_CHARS = 8192;
/** Above this many characters a reply is sent only when it ends. */
export const STREAM_MAX_CHARS = 65_536;

export function streamInterval(baseMs: number, length: number): number {
  return baseMs * Math.max(1, length / STREAM_STEP_CHARS);
}

// ---------------------------------------------------------------------------
// Turns, titles, IDs

export function runningUpdate(): StateUpdate {
  return {sessionUpdate: 'state_update', state: 'running'};
}

export function idleUpdate(aborted: boolean): StateUpdate {
  return {
    sessionUpdate: 'state_update',
    state: 'idle',
    stopReason: aborted ? 'cancelled' : 'end_turn',
  };
}

export function titleUpdate(title: string | undefined): SessionInfoUpdate {
  return title
    ? {sessionUpdate: 'session_info_update', title}
    : {sessionUpdate: 'session_info_update'};
}

/** A title from the first user message: its first non-empty line, about 80 characters. */
export function deriveTitle(text: string, max = 80): string | undefined {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l !== '');
  if (!line) return undefined;
  if (line.length <= max) return line;
  const cut = line.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export function isMessageUpdate(update: AcpUpdate): update is MessageUpdate {
  return (
    update.sessionUpdate === 'user_message' ||
    update.sessionUpdate === 'agent_message' ||
    update.sessionUpdate === 'agent_thought'
  );
}

/**
 * pi has no message IDs, so each recorded message gets `pi-m<n>` from a
 * counter kept in the session's state, never reset or reused, and never
 * changed by renumbering. (Records from before the counter used `pi-<n>`,
 * which this form can't collide with.)
 */
export function withMessageId(
  update: AcpUpdate,
  next: () => number,
): AcpUpdate {
  if (isMessageUpdate(update) && !update.messageId) {
    return {...update, messageId: `pi-m${next()}`};
  }
  return update;
}

/** The counter value in a message ID this extension assigned, if any. */
export function messageIdNumber(record: DeltaRecord): number | undefined {
  const id = isMessageUpdate(record.update)
    ? record.update.messageId
    : undefined;
  const n = id ? /^pi-m(\d+)$/.exec(id)?.[1] : undefined;
  return n === undefined ? undefined : Number(n);
}

export function isIdleRecord(record: DeltaRecord): boolean {
  return (
    record.update.sessionUpdate === 'state_update' &&
    record.update.state === 'idle'
  );
}

/**
 * Whether a record is the agent's output (a message, thinking, or an update
 * to a tool call): what Delta refuses in a turn it has ended.
 */
export function isAgentOutput(record: DeltaRecord): boolean {
  const u = record.update.sessionUpdate;
  return (
    u === 'agent_message' || u === 'agent_thought' || u === 'tool_call_update'
  );
}

export function isRunningRecord(record: DeltaRecord): boolean {
  return (
    record.update.sessionUpdate === 'state_update' &&
    record.update.state === 'running'
  );
}

/**
 * Renumbers records, from `start` (1 for a new generation, a new producer and
 * thread). A turn whose `running` record is not among `records` gets a new
 * `running` record before its first carried record, and, if it was already
 * closed and its `idle` is not carried, a new `idle` after its last one, so no
 * content is dropped; turns in `keepTurns` are left as they are instead. The
 * open turn is left open (started at the end if none of its records remain).
 * The title, when given, goes first. Message IDs and the `held` mark are
 * carried unchanged; a record added for a turn is held when the record it
 * stands next to is.
 */
export function renumberRecords(
  records: readonly DeltaRecord[],
  openTurn: number | undefined,
  title: string | undefined,
  options: {start?: number; keepTurns?: ReadonlySet<number>} = {},
): {
  records: DeltaRecord[];
  openTurn: number | undefined;
  /** Old turn sequence -> new, for turns with records carried over. */
  turns: Map<number, number>;
} {
  const start = options.start ?? 1;
  const keep = options.keepTurns ?? new Set<number>();
  const out: DeltaRecord[] = [];
  const turnMap = new Map<number, number>();
  let unclosed: number | undefined; // a re-started turn that still needs its idle
  const push = (
    update: AcpUpdate,
    turn: number | 'self' | undefined,
    held: boolean,
  ) => {
    const sequence = start + out.length;
    const record: DeltaRecord = {schemaVersion: 1, sequence, update};
    if (turn === 'self') record.turnSequence = sequence;
    else if (turn !== undefined) record.turnSequence = turn;
    if (held) record.held = true;
    out.push(record);
    return sequence;
  };
  const closeUnclosed = () => {
    if (unclosed !== undefined) {
      push(idleUpdate(false), unclosed, out.at(-1)?.held === true);
    }
    unclosed = undefined;
  };
  if (title) {
    // Held when the title was itself recorded while paused.
    const last = [...records]
      .reverse()
      .find(
        (r) =>
          r.update.sessionUpdate === 'session_info_update' &&
          r.update.title === title,
      );
    push(titleUpdate(title), undefined, last?.held === true);
  }
  for (const record of records) {
    const held = record.held === true;
    if (isRunningRecord(record)) {
      closeUnclosed();
      turnMap.set(record.sequence, push(record.update, 'self', held));
      continue;
    }
    if (record.turnSequence === undefined) {
      push(record.update, undefined, held);
      continue;
    }
    if (keep.has(record.turnSequence) && !turnMap.has(record.turnSequence)) {
      push(record.update, record.turnSequence, held);
      continue;
    }
    let turn = turnMap.get(record.turnSequence);
    if (turn === undefined) {
      closeUnclosed();
      turn = push(runningUpdate(), 'self', held);
      turnMap.set(record.turnSequence, turn);
      if (record.turnSequence !== openTurn) unclosed = turn;
    }
    push(record.update, turn, held);
    if (
      turn === unclosed &&
      record.update.sessionUpdate === 'state_update' &&
      record.update.state === 'idle'
    ) {
      unclosed = undefined;
    }
  }
  closeUnclosed();
  let newOpen: number | undefined;
  if (openTurn !== undefined) {
    newOpen = keep.has(openTurn)
      ? openTurn
      : (turnMap.get(openTurn) ??
        push(runningUpdate(), 'self', out.at(-1)?.held === true));
  }
  return {records: out, openTurn: newOpen, turns: turnMap};
}
