import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {
  type ContextBatch,
  type Delivery,
  Inbox,
  itemPolicy,
  textHash,
} from '../inbox.ts';
import type {DeliveredMark} from '../store.ts';
import type {RemoteItem} from '../watch.ts';
import {sleep} from './helpers.ts';

function setup(
  mode: () => Delivery = () => 'append',
  delivered: Record<string, DeliveredMark | number> = {},
) {
  const batches: ContextBatch[] = [];
  let n = 0;
  const inbox = new Inbox({
    delivered,
    deliver: (batch) => {
      batches.push(batch);
      return mode();
    },
    onChange: () => {},
    quietMs: 40,
    newId: () => `b${++n}`,
  });
  return {inbox, delivered, batches};
}

const msg = (
  id: string,
  text: string,
  kind = 'user_message',
  open = false,
  after_id: string | null = null,
): RemoteItem => ({
  id,
  kind,
  author: {name: 'alice', user_id: 'u2'},
  open,
  after_id,
  content: {text},
});

/** Delivered lengths only, for short assertions. */
const lengths = (delivered: Record<string, DeliveredMark | number>) =>
  Object.fromEntries(
    Object.entries(delivered).map(([id, v]) => [
      id,
      typeof v === 'number' ? v : v.length,
    ]),
  );

describe('itemPolicy', () => {
  it('sends messages, counts tool calls, ignores the rest (S7.1)', () => {
    assert.equal(itemPolicy('user_message'), 'context');
    assert.equal(itemPolicy('agent_message'), 'context');
    assert.equal(itemPolicy('cross_agent_message'), 'context');
    assert.equal(itemPolicy('tool_call'), 'count');
    assert.equal(itemPolicy('agent_thought'), 'ignore');
    assert.equal(itemPolicy('something_new'), 'ignore');
  });
});

describe('Inbox', () => {
  it('batches items and flushes when the turn goes idle (S7.1)', () => {
    const {inbox, batches, delivered} = setup();
    inbox.item(msg('i1', 'hello'));
    inbox.item({...msg('i2', 'thinking...', 'agent_thought')});
    inbox.item({
      id: 'i3',
      kind: 'tool_call',
      author: {name: 'Claude'},
      content: {},
    });
    inbox.item({
      ...msg('i4', 'I changed it', 'agent_message', true),
      author: {name: 'Claude Code'},
    });
    assert.equal(batches.length, 0);
    inbox.turn('idle');
    assert.equal(batches.length, 1);
    const content = batches[0]?.content ?? '';
    assert.match(
      content,
      /^Activity from other participants.*not asked you to act on it\. They also made 1 tool call/,
    );
    assert.match(content, /alice \(message\):\nhello/);
    assert.match(content, /Claude Code \(agent reply\):\nI changed it/);
    assert.doesNotMatch(content, /thinking/);
    assert.deepEqual(lengths(delivered), {i1: 5, i3: 0, i4: 12});
  });

  it('flushes after a quiet period once items are closed (S7.1)', async () => {
    const {inbox, batches} = setup();
    inbox.item(msg('i1', 'partial', 'agent_message', true));
    await sleep(80);
    assert.equal(batches.length, 0, 'open items wait');
    inbox.item(msg('i1', 'partial and done', 'agent_message', false));
    await sleep(120);
    assert.equal(batches.length, 1);
  });

  it('delivers once across a reconnect, and only the new part of a grown item (S7.5)', () => {
    const {inbox, batches} = setup();
    inbox.item(msg('i1', 'first'));
    inbox.turn('idle');
    inbox.reset(); // watch reconnect: a full snapshot follows
    inbox.item(msg('i1', 'first'));
    inbox.turn('idle');
    assert.equal(batches.length, 1);
    inbox.append('i1', ' and more');
    inbox.turn('idle');
    assert.equal(batches.length, 2);
    assert.equal(batches[1]?.entries[0]?.text, ' and more');
    assert.equal(batches[1]?.entries[0]?.continued, true);
    assert.match(
      batches[1]?.content ?? '',
      /alice \(message, continued\):\n and more/,
    );
  });

  it('keeps a steer pending until confirmed, and resends after a run without it (S7.5)', () => {
    let mode: Delivery = 'steer';
    const {inbox, batches, delivered} = setup(() => mode);
    inbox.item(msg('i1', 'stop that'));
    inbox.turn('idle');
    assert.equal(batches.length, 1);
    assert.deepEqual(delivered, {});
    inbox.turn('idle'); // in flight: nothing new
    assert.equal(batches.length, 1);
    mode = 'append';
    inbox.runSettled(); // never reached the transcript
    assert.equal(batches.length, 2);
    assert.deepEqual(lengths(delivered), {i1: 9});

    mode = 'steer';
    inbox.item(msg('i2', 'again'));
    inbox.turn('idle');
    const id = batches[2]?.batchId ?? '';
    inbox.confirm(id);
    assert.deepEqual(lengths(delivered), {i1: 9, i2: 5});
    inbox.runSettled();
    assert.equal(batches.length, 3);
  });

  it('orders a batch by after_id, whatever order the items arrived in (S7.1)', () => {
    const {inbox, batches} = setup();
    inbox.item(msg('c', 'third', 'user_message', false, 'b'));
    inbox.item(msg('b', 'second', 'agent_message', false, 't'));
    inbox.item(msg('t', 'hidden thought', 'agent_thought', false, 'a'));
    inbox.item(msg('a', 'first', 'user_message', false, null));
    inbox.turn('idle');
    assert.deepEqual(
      batches[0]?.entries.map((e) => e.text),
      ['first', 'second', 'third'],
    );
  });

  it('sends an edited item whole, marked as an edit (S7.1)', () => {
    const {inbox, batches} = setup();
    inbox.item(msg('i1', 'hello'));
    inbox.turn('idle');
    // Same length, different text: nothing used to be sent.
    inbox.item(msg('i1', 'world'));
    inbox.turn('idle');
    assert.equal(batches.length, 2);
    assert.deepEqual(
      [batches[1]?.entries[0]?.text, batches[1]?.entries[0]?.edited],
      ['world', true],
    );
    assert.match(
      batches[1]?.content ?? '',
      /alice \(message, edited\):\nworld/,
    );
    // Longer and different: the whole text, not the characters past 5.
    inbox.item(msg('i1', 'goodbye all'));
    inbox.turn('idle');
    assert.deepEqual(
      [batches[2]?.entries[0]?.text, batches[2]?.entries[0]?.edited],
      ['goodbye all', true],
    );
    // An extension still sends only the new part.
    inbox.append('i1', '!');
    inbox.turn('idle');
    assert.deepEqual(
      [batches[3]?.entries[0]?.text, batches[3]?.entries[0]?.continued],
      ['!', true],
    );
  });

  it('treats a length saved by an older version as delivered text (S7.5)', () => {
    const {inbox, batches} = setup(() => 'append', {i1: 5});
    inbox.item(msg('i1', 'hello there'));
    inbox.turn('idle');
    assert.equal(batches[0]?.entries[0]?.text, ' there');
  });

  it('does not let an open tool call hold back a closed message (S7.1)', async () => {
    const {inbox, batches} = setup();
    inbox.item({
      id: 't1',
      kind: 'tool_call',
      author: {name: 'Claude'},
      open: true,
      content: {},
    });
    inbox.item(msg('i1', 'done'));
    await sleep(150);
    assert.equal(batches.length, 1);
    assert.equal(batches[0]?.entries[0]?.text, 'done');
  });

  it('keeps checking while an open message is pending (S7.1)', async () => {
    const {inbox, batches} = setup();
    inbox.item(msg('i1', 'partial', 'agent_message', true));
    await sleep(100);
    assert.equal(batches.length, 0);
    // Closed without a new event for this item: only a re-armed timer
    // notices.
    const held = (
      inbox as unknown as {items: Map<string, {item: RemoteItem}>}
    ).items.get('i1');
    assert.ok(held);
    held.item.open = false;
    await sleep(150);
    assert.equal(batches.length, 1);
  });

  it('commits tool calls alone without sending a message (S7.1)', () => {
    const {inbox, batches, delivered} = setup();
    inbox.item({id: 't1', kind: 'tool_call', author: {name: 'C'}, content: {}});
    inbox.turn('idle');
    assert.equal(batches.length, 0);
    assert.deepEqual(lengths(delivered), {t1: 0});
    assert.equal(inbox.pendingCount(), 0);
  });

  it('forgets a removed item', () => {
    const {inbox, delivered} = setup();
    inbox.item(msg('i1', 'hello'));
    inbox.turn('idle');
    assert.deepEqual(delivered.i1, {length: 5, hash: textHash('hello')});
    inbox.remove('i1');
    assert.equal(delivered.i1, undefined);
  });
});
