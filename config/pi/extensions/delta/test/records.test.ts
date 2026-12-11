import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {
  assistantUpdates,
  type DeltaRecord,
  deriveTitle,
  idleUpdate,
  renumberRecords,
  runningUpdate,
  STREAM_MAX_CHARS,
  streamedBlocks,
  streamInterval,
  toolCallAnnouncement,
  toolEndUpdate,
  toolResultContent,
  toolStartUpdate,
  userMessageUpdate,
  withMessageId,
} from '../records.ts';

describe('user messages', () => {
  it('records text and images, as the model saw them (S5.1)', () => {
    const u = userMessageUpdate({
      role: 'user',
      content: [
        {type: 'text', text: 'look at this'},
        {type: 'image', data: 'aGk=', mimeType: 'image/png'},
      ],
    });
    assert.deepEqual(u, {
      sessionUpdate: 'user_message',
      content: [
        {type: 'text', text: 'look at this'},
        {type: 'image', data: 'aGk=', mimeType: 'image/png'},
      ],
    });
  });

  it('accepts string content and skips empty messages (S5.1)', () => {
    assert.deepEqual(
      userMessageUpdate({role: 'user', content: 'hi'})?.content,
      [{type: 'text', text: 'hi'}],
    );
    assert.equal(userMessageUpdate({role: 'user', content: ''}), undefined);
    assert.equal(userMessageUpdate({role: 'user', content: []}), undefined);
  });
});

describe('assistant messages', () => {
  it('keeps block order: thought, text, tool call (S5.1)', () => {
    const updates = assistantUpdates(
      {
        role: 'assistant',
        stopReason: 'toolUse',
        content: [
          {type: 'thinking', thinking: 'let me look'},
          {type: 'text', text: 'Reading the file.'},
          {
            type: 'toolCall',
            id: 'toolu_1',
            name: 'read',
            arguments: {path: 'src/a.ts', offset: 10},
          },
        ],
      },
      '/repo',
    );
    assert.deepEqual(
      updates.map((u) => u.sessionUpdate),
      ['agent_thought', 'agent_message', 'tool_call_update'],
    );
    assert.deepEqual(updates[2], {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'toolu_1',
      name: 'read',
      title: 'Read src/a.ts',
      kind: 'read',
      status: 'pending',
      rawInput: {path: 'src/a.ts', offset: 10},
      locations: [{path: '/repo/src/a.ts', line: 10}],
    });
  });

  it('skips empty and redacted thinking, as from claude-sdk (S5.1)', () => {
    const updates = assistantUpdates(
      {
        role: 'assistant',
        stopReason: 'stop',
        content: [
          {type: 'thinking', thinking: ''},
          {type: 'thinking', thinking: 'secret', redacted: true},
          {type: 'text', text: 'Done.'},
        ],
      },
      '/repo',
    );
    assert.deepEqual(
      updates.map((u) => u.sessionUpdate),
      ['agent_message'],
    );
  });

  it('records nothing for the empty aborted message (S5.1)', () => {
    assert.deepEqual(
      assistantUpdates(
        {role: 'assistant', stopReason: 'aborted', content: []},
        '/repo',
      ),
      [],
    );
  });

  it('records a provider error as an agent message (S5.1)', () => {
    const updates = assistantUpdates(
      {
        role: 'assistant',
        stopReason: 'error',
        errorMessage: 'rate limited',
        content: [],
      },
      '/repo',
    );
    assert.deepEqual(updates, [
      {
        sessionUpdate: 'agent_message',
        content: [{type: 'text', text: 'Error: rate limited'}],
      },
    ]);
  });
});

describe('streaming', () => {
  it('streams thinking and text before the first tool call, as recorded at the end (S5.3, L15.6)', () => {
    const {blocks, length} = streamedBlocks({
      role: 'assistant',
      content: [
        {type: 'thinking', thinking: ''},
        {type: 'thinking', thinking: 'hmm'},
        {type: 'text', text: '  '},
        {type: 'text', text: 'Hi'},
        {type: 'toolCall', id: 't', name: 'read', arguments: {}},
        {type: 'text', text: 'after the call'},
      ],
    });
    assert.deepEqual(
      blocks.map((b) => [b.index, b.update.sessionUpdate, b.length]),
      [
        [1, 'agent_thought', 3],
        [3, 'agent_message', 2],
      ],
    );
    assert.equal(length, 5);
  });

  it('widens the interval by the base for every 8192 characters (S5.3)', () => {
    assert.equal(streamInterval(1000, 0), 1000);
    assert.equal(streamInterval(1000, 8192), 1000);
    assert.equal(streamInterval(1000, 16_384), 2000);
    assert.equal(streamInterval(1000, STREAM_MAX_CHARS), 8000);
    assert.equal(STREAM_MAX_CHARS, 65_536);
  });
});

describe('tools', () => {
  it('maps tools through the table', () => {
    const t = (name: string, args: unknown) =>
      toolCallAnnouncement('id', name, args, '/r', 'pending');
    assert.equal(t('bash', {command: 'ls -la\necho hi'}).title, 'ls -la');
    assert.equal(t('bash', {command: 'ls'}).kind, 'execute');
    assert.equal(t('edit', {path: 'a.ts'}).kind, 'edit');
    assert.deepEqual(t('write', {path: 'b.ts'}).locations, [{path: '/r/b.ts'}]);
    assert.equal(t('grep', {pattern: 'foo'}).kind, 'search');
    assert.equal(t('find', {pattern: '*.ts'}).kind, 'search');
    assert.equal(t('ls', {}).title, 'List .');
    const other = t('dispatch', {task: 'x'});
    assert.equal(other.kind, 'other');
    assert.equal(other.title, 'dispatch');
  });

  it('patches an announced call at start, else sends the full fields', () => {
    assert.deepEqual(
      toolStartUpdate('t1', 'bash', {command: 'ls'}, true, '/r'),
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 't1',
        status: 'in_progress',
      },
    );
    const full = toolStartUpdate('t2', 'bash', {command: 'ls'}, false, '/r');
    assert.equal(full.status, 'in_progress');
    assert.equal(full.title, 'ls');
    assert.equal(full.name, 'bash');
  });

  it('records results as completed or failed (S5.1)', () => {
    const ok = toolEndUpdate(
      't1',
      {content: [{type: 'text', text: 'README'}]},
      false,
      1000,
    );
    assert.deepEqual(ok, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      status: 'completed',
      content: [{type: 'content', content: {type: 'text', text: 'README'}}],
    });
    assert.equal(
      toolEndUpdate('t1', {content: []}, true, 1000).status,
      'failed',
    );
  });

  it('truncates output to the limit with a note (S5.2)', () => {
    const content = toolResultContent(
      [
        {type: 'text', text: 'a'.repeat(800)},
        {type: 'text', text: 'b'.repeat(800)},
        {type: 'image', data: 'x'.repeat(100), mimeType: 'image/png'},
      ],
      1000,
    );
    const texts = content.map((c) =>
      c.content.type === 'text' ? c.content.text : '[image]',
    );
    assert.equal(texts[0], 'a'.repeat(800));
    assert.equal(texts[1], 'b'.repeat(200));
    assert.match(texts[2] ?? '', /truncated.*1000 of 1700 bytes/);
    assert.equal(content.length, 3);
  });
});

describe('turns, titles and IDs', () => {
  it('builds state updates', () => {
    assert.deepEqual(runningUpdate(), {
      sessionUpdate: 'state_update',
      state: 'running',
    });
    assert.equal(idleUpdate(true).stopReason, 'cancelled');
    assert.equal(idleUpdate(false).stopReason, 'end_turn');
  });

  it('derives a title from the first line', () => {
    assert.equal(deriveTitle('\n  Fix the bug  \nmore'), 'Fix the bug');
    const long = deriveTitle(`${'word '.repeat(40)}`);
    assert.ok(long && long.length <= 81 && long.endsWith('…'));
    assert.equal(deriveTitle('   '), undefined);
  });

  it('names messages from the counter it is given', () => {
    let n = 7;
    const u = withMessageId(
      {sessionUpdate: 'agent_message', content: []},
      () => n++,
    );
    assert.equal('messageId' in u && u.messageId, 'pi-m7');
    const t = withMessageId({sessionUpdate: 'session_info_update'}, () => n++);
    assert.equal('messageId' in t, false);
    assert.equal(n, 8, 'only messages take a number');
  });
});

describe('renumberRecords', () => {
  const rec = (
    sequence: number,
    update: DeltaRecord['update'],
    turnSequence?: number,
  ): DeltaRecord => ({schemaVersion: 1, sequence, update, turnSequence});

  it('renumbers from 1, re-starting turns so nothing is dropped (S6.7)', () => {
    const records = [
      rec(
        10,
        {sessionUpdate: 'agent_message', messageId: 'pi-10', content: []},
        4,
      ),
      rec(11, {sessionUpdate: 'state_update', state: 'idle'}, 4),
      rec(12, {sessionUpdate: 'state_update', state: 'running'}, 12),
      rec(
        13,
        {sessionUpdate: 'user_message', messageId: 'pi-13', content: []},
        12,
      ),
      rec(
        14,
        {sessionUpdate: 'agent_message', messageId: 'pi-14', content: []},
        9,
      ),
    ];
    const out = renumberRecords(records, 9, 'Title');
    assert.deepEqual(
      out.records.map((r) => [
        r.sequence,
        r.update.sessionUpdate,
        r.turnSequence,
      ]),
      [
        [1, 'session_info_update', undefined],
        [2, 'state_update', 2],
        [3, 'agent_message', 2],
        [4, 'state_update', 2],
        [5, 'state_update', 5],
        [6, 'user_message', 5],
        [7, 'state_update', 7],
        [8, 'agent_message', 7],
      ],
    );
    assert.equal(out.openTurn, 7);
  });

  it('renumbers from `start`, keeping the turns it is told to (S6.5)', () => {
    const records = [
      rec(
        7,
        {sessionUpdate: 'user_message', messageId: 'pi-m4', content: []},
        3,
      ),
      rec(
        8,
        {sessionUpdate: 'agent_message', messageId: 'pi-m5', content: []},
        1,
      ),
      rec(9, {sessionUpdate: 'state_update', state: 'idle'}, 1),
    ];
    const out = renumberRecords(records, undefined, undefined, {
      start: 7,
      keepTurns: new Set([3]),
    });
    assert.deepEqual(
      out.records.map((r) => [
        r.sequence,
        r.update.sessionUpdate,
        r.turnSequence,
      ]),
      [
        [7, 'user_message', 3],
        [8, 'state_update', 8],
        [9, 'agent_message', 8],
        [10, 'state_update', 8],
      ],
    );
    assert.equal(
      (out.records[2]?.update as {messageId?: string} | undefined)?.messageId,
      'pi-m5',
      'message IDs are never changed (V4)',
    );
  });

  it('carries the held mark, and holds what it adds next to held records (S9.1)', () => {
    const held = (r: DeltaRecord): DeltaRecord => ({...r, held: true});
    const out = renumberRecords(
      [
        rec(5, {sessionUpdate: 'session_info_update', title: 'T'}),
        held(
          rec(
            6,
            {sessionUpdate: 'agent_message', messageId: 'pi-m1', content: []},
            2,
          ),
        ),
        held(rec(7, {sessionUpdate: 'session_info_update', title: 'Secret'})),
      ],
      undefined,
      'Secret',
    );
    assert.deepEqual(
      out.records.map((r) => [r.update.sessionUpdate, r.held === true]),
      [
        ['session_info_update', true], // the title, set while paused
        ['session_info_update', false],
        ['state_update', true], // re-start of turn 2
        ['agent_message', true],
        ['session_info_update', true],
        ['state_update', true], // its closing idle
      ],
    );
  });

  it('closes a re-started turn whose idle was already acknowledged (S6.7)', () => {
    const out = renumberRecords(
      [
        rec(
          5,
          {sessionUpdate: 'agent_message', messageId: 'pi-5', content: []},
          3,
        ),
      ],
      undefined,
      undefined,
    );
    assert.deepEqual(
      out.records.map((r) => [r.update.sessionUpdate, r.turnSequence]),
      [
        ['state_update', 1],
        ['agent_message', 1],
        ['state_update', 1],
      ],
    );
    assert.equal(out.openTurn, undefined);
  });
});
