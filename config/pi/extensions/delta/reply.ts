// Recording the model's reply (SPEC S5.3): its thinking and text while it is
// written, then the finished message.
//
// A reply streams as partials: each thinking or text block is journalled
// and sent again whole, under the message ID its final record keeps, at most
// every `streamIntervalMs` (wider as it grows). A partial is made only when
// it can go out at once, and is never queued, never waited for at exit and
// never recorded again: its message's final record carries what it did.
// A block that streamed and that the finished message drops, leaves empty
// or turns into the other kind is removed then, by a record with its ID and
// no content; so is a message that streamed and never ended.

import type {DeltaConfig} from './config.ts';
import {
  type AcpUpdate,
  assistantBlocks,
  isMessageUpdate,
  type PiMessage,
  STREAM_MAX_CHARS,
  streamedBlocks,
  streamInterval,
} from './records.ts';

/** What a streamed block is shown as. */
type StreamKind = 'agent_message' | 'agent_thought';

/** What recording a reply needs from the session's controller. */
export interface ReplyHost {
  config: Pick<DeltaConfig, 'streamIntervalMs'>;
  /** Where tool calls' paths are relative to. */
  cwd: string;
  now(): number;
  /** Runs `fn`, reporting anything it throws instead of throwing it. */
  guard(fn: () => void): void;
  /** Whether a partial can go out now, rather than wait. */
  partialsAllowed(): boolean;
  /** This process's open turn, unless someone took it over. */
  currentTurn(): number | undefined;
  takeMessageId(): number;
  /** Numbers, journals and (if connected) sends a record. */
  journal(update: AcpUpdate, turn: number, options?: {partial?: boolean}): void;
  /** A tool call the finished message recorded. */
  announce(toolCallId: string): void;
}

export class ReplyStream {
  /**
   * The assistant message streaming now: the message ID given to each of its
   * blocks by a partial (its final record keeps it when it is of the same
   * kind), the kind and text last sent per block, when partials were last
   * considered and last sent, and whether it grew too long to stream.
   */
  private stream:
    | {
        ids: Map<number, string>;
        kinds: Map<number, StreamKind>;
        retired: Map<string, StreamKind>;
        sent: Map<number, string>;
        checkedAt: number;
        sentAt: number;
        off: boolean;
      }
    | undefined;

  private readonly host: ReplyHost;

  constructor(host: ReplyHost) {
    this.host = host;
  }

  /**
   * An assistant message starts streaming. One that streamed and never
   * ended (pi replaces a run that failed with a message of its own) is
   * cleared from the thread: the pi session doesn't keep it.
   */
  start(message: PiMessage): void {
    this.host.guard(() => {
      if (message.role !== 'assistant') return;
      this.clearStreamed(new Set());
      const now = this.host.now();
      this.stream = {
        ids: new Map(),
        kinds: new Map(),
        retired: new Map(),
        sent: new Map(),
        checkedAt: now,
        sentAt: now,
        off: false,
      };
    });
  }

  /**
   * The streaming message so far. Fires for every token, so it returns at
   * once unless `streamIntervalMs` has passed since it last looked. Then,
   * if a partial can go out right now (`partialsAllowed`), each thinking or
   * text block that changed is journalled and sent again whole, under the
   * message ID it keeps to the end; otherwise nothing is queued. The
   * interval widens as the reply grows (`streamInterval`), and a reply
   * longer than `STREAM_MAX_CHARS` is sent only when it ends.
   */
  update(message: PiMessage): void {
    const stream = this.stream;
    const base = this.host.config.streamIntervalMs;
    if (!stream || stream.off || base <= 0) return;
    const now = this.host.now();
    if (now - stream.checkedAt < base) return;
    stream.checkedAt = now;
    this.host.guard(() => {
      if (message.role !== 'assistant' || !this.host.partialsAllowed()) return;
      const {blocks, length} = streamedBlocks(message);
      if (length > STREAM_MAX_CHARS) {
        stream.off = true;
        return;
      }
      if (now - stream.sentAt < streamInterval(base, length)) return;
      const turn = this.host.currentTurn();
      if (turn === undefined) return;
      for (const block of blocks) {
        const text =
          block.update.content[0]?.type === 'text'
            ? block.update.content[0].text
            : '';
        if (stream.sent.get(block.index) === text) continue;
        let id = stream.ids.get(block.index);
        // Thinking or text: `streamedBlocks` makes nothing else.
        const kind = block.update.sessionUpdate as StreamKind;
        const was = stream.kinds.get(block.index);
        if (id && was && was !== kind) {
          // No longer what it streamed as: cleared when the message ends.
          stream.retired.set(id, was);
          id = undefined;
        }
        if (!id) {
          id = `pi-m${this.host.takeMessageId()}`;
          stream.ids.set(block.index, id);
          stream.kinds.set(block.index, kind);
        }
        this.host.journal({...block.update, messageId: id}, turn, {
          partial: true,
        });
        stream.sent.set(block.index, text);
        stream.sentAt = now;
      }
    });
  }

  /** The finished assistant message. */
  end(message: PiMessage): void {
    // Agent output is only accepted inside the current turn; after a
    // takeover it would be fenced, so it is not journalled. A block
    // that streamed keeps the message ID its partials had, if it is
    // still of the same kind; what streamed and is now gone or empty
    // is cleared after the finished blocks.
    const stream = this.stream;
    const turn = this.host.currentTurn();
    if (turn === undefined) {
      this.stream = undefined;
      return;
    }
    const used = new Set<number>();
    for (const {index, update: block} of assistantBlocks(
      message,
      this.host.cwd,
    )) {
      const id = index === undefined ? undefined : stream?.ids.get(index);
      const reuse =
        id !== undefined &&
        index !== undefined &&
        isMessageUpdate(block) &&
        stream?.kinds.get(index) === block.sessionUpdate;
      if (reuse) used.add(index);
      const update = reuse ? {...block, messageId: id} : block;
      this.host.journal(update, turn);
      if (update.sessionUpdate === 'tool_call_update') {
        this.host.announce(update.toolCallId);
      }
    }
    this.clearStreamed(used);
  }

  /** Forgets the streaming message, clearing nothing: its run has settled. */
  drop(): void {
    this.stream = undefined;
  }

  /**
   * Ends the streaming message: each block that streamed, other than those
   * in `kept`, is removed from the thread (Delta removes an item whose
   * content is empty). Journalled as a final record, so it is sent and
   * recorded again like the rest of the reply.
   */
  private clearStreamed(kept: Set<number>): void {
    const stream = this.stream;
    this.stream = undefined;
    if (!stream) return;
    const turn = this.host.currentTurn();
    if (turn === undefined) return;
    const gone = new Map(stream.retired);
    for (const [index, id] of stream.ids) {
      if (!kept.has(index))
        gone.set(id, stream.kinds.get(index) ?? 'agent_message');
    }
    for (const [id, kind] of gone) {
      this.host.journal(
        {sessionUpdate: kind, messageId: id, content: []},
        turn,
      );
    }
  }
}
