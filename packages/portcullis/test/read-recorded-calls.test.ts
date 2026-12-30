import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {afterEach, beforeEach, test} from 'node:test';
import {readRecordedCalls} from '../src/read-recorded-calls.ts';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'recorded-calls-'));
});
afterEach(() => {
  rmSync(home, {recursive: true, force: true});
});

/** Writes made-up records, leaving raw lines intact for damaged sessions. */
function session(path: string, ...records: unknown[]): string {
  const file = join(home, path);
  mkdirSync(dirname(file), {recursive: true});
  const lines = records.map((record) =>
    typeof record === 'string' ? record : JSON.stringify(record),
  );
  writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

test('a missing file gets a diagnostic unless it is a decision log', () => {
  const file = join(home, 'missing.jsonl');
  assert.deepEqual(
    [
      readRecordedCalls(file, 'pi', home),
      readRecordedCalls(join(home, 'missing-pi-automode.jsonl'), 'pi', home),
    ],
    [
      {calls: [], gaps: [{file, reason: 'cannot-read', cause: 'ENOENT'}]},
      {calls: [], gaps: []},
    ],
  );
});

const HEADER = {type: 'session', version: 3, id: 'original', cwd: '/work'};
const REQUEST = {
  type: 'toolCall',
  id: 'r1',
  name: 'read',
  arguments: {path: 'private.txt'},
};
const ASSISTANT = {
  type: 'message',
  id: 'a',
  parentId: null,
  message: {role: 'assistant', content: [REQUEST]},
};

test('a request without a result has a report-safe reference and evaluator input', () => {
  const file = session('.pi/agent/sessions/p/one.jsonl', HEADER, ASSISTANT);

  assert.deepEqual(readRecordedCalls(file, 'pi', home), {
    gaps: [],
    calls: [
      {
        reference: {
          file,
          line: 2,
          index: 0,
          toolCallId: 'r1',
          sessionType: 'pi',
          source: 'storage',
        },
        evaluation: {name: 'read', input: {path: 'private.txt'}, cwd: '/work'},
      },
    ],
  });
});

test('a supplied symlink cannot disguise a decision log as a session', () => {
  const log = session('run-pi-automode.jsonl', HEADER, ASSISTANT);
  const alias = join(home, 'session.jsonl');
  symlinkSync(log, alias);
  assert.deepEqual(
    readRecordedCalls(alias, 'pi'),
    readRecordedCalls(log, 'pi'),
  );
});

test('a directory counts copied history in forks, not neighboring decision logs', () => {
  const original = session('.pi/agent/sessions/p/a.jsonl', HEADER, ASSISTANT);
  const fork = session(
    '.pi/agent/sessions/p/b.jsonl',
    {...HEADER, id: 'fork', parentSession: original},
    ASSISTANT,
  );
  session('.pi/agent/sessions/p/a-pi-automode.jsonl', HEADER, ASSISTANT, '{');
  session('.pi/agent/sessions/p/note.txt', HEADER, ASSISTANT);

  const {calls, gaps} = readRecordedCalls(
    join(home, '.pi/agent/sessions'),
    'pi',
    home,
  );
  assert.deepEqual(gaps, []);
  assert.deepEqual(
    calls.map(({reference: r}) => [r.file, r.sessionType, r.source]),
    [
      [original, 'pi', 'storage'],
      [fork, 'pi', 'assumed'],
    ],
  );
});

test('historical children share pi storage with forks', () => {
  const parent = session('.pi/agent/sessions/p/a.jsonl', HEADER, ASSISTANT);
  const child = session(
    '.pi/agent/sessions/p/b.jsonl',
    {...HEADER, id: 'child', parentSession: parent},
    ASSISTANT,
  );
  const damaged = session('.pi/agent/sessions/p/c.jsonl', '{', ASSISTANT);

  const {calls} = readRecordedCalls(home, 'subagent', home);
  assert.deepEqual(
    calls.map(({reference: r}) => [r.file, r.sessionType, r.source]),
    [
      [parent, 'pi', 'storage'],
      [child, 'subagent', 'assumed'],
      [damaged, 'subagent', 'assumed'],
    ],
  );
});

test('only storage evidence overrides the expected session type', () => {
  const header = {...HEADER, parentSession: '/other/session.jsonl'};
  const child = session(
    '.local/state/pi-subagents/sessions/c.jsonl',
    header,
    ASSISTANT,
  );
  const copy = session('.pi/agent/sessions-copy/c.jsonl', header, ASSISTANT);

  const {calls} = readRecordedCalls(home, 'pi', home);
  assert.deepEqual(
    calls.map(({reference: r}) => [r.file, r.sessionType, r.source]),
    [
      [child, 'subagent', 'storage'],
      [copy, 'pi', 'assumed'],
    ],
  );
});

test('a session outside known storage can be assumed to be a subagent', () => {
  const file = session('copy.jsonl', HEADER, ASSISTANT);
  const {calls} = readRecordedCalls(file, 'subagent', home);
  assert.deepEqual(
    calls.map(({reference}) => [reference.sessionType, reference.source]),
    [['subagent', 'assumed']],
  );
});

test('damaged lines leave safe gaps without hiding repeated requests', () => {
  const file = session(
    'broken.jsonl',
    HEADER,
    '{"arguments":"private input" BAD}',
    null,
    {type: 'message', message: {role: 'assistant', content: 'private input'}},
    {
      ...ASSISTANT,
      message: {
        role: 'assistant',
        content: [REQUEST, {type: 'text', text: 'private input'}, REQUEST],
      },
    },
  );

  const {calls, gaps} = readRecordedCalls(file, 'subagent', home);
  assert.deepEqual(gaps, [
    {file, line: 2, reason: 'invalid-json'},
    {file, line: 3, reason: 'invalid-entry'},
    {file, line: 4, reason: 'invalid-entry'},
  ]);
  assert.deepEqual(
    calls.map(({reference: r}) => [r.line, r.index, r.toolCallId]),
    [
      [5, 0, 'r1'],
      [5, 2, 'r1'],
    ],
  );
});

test('an incomplete request still counts with the context that survived', () => {
  const file = session(
    'partial.jsonl',
    {type: 'session', id: 'partial'},
    {
      ...ASSISTANT,
      message: {
        role: 'assistant',
        content: [
          null,
          {type: 'toolCall', name: 'bash'},
          {type: 'toolCall', id: 'r2', arguments: {path: 'note.txt'}},
        ],
      },
    },
  );
  const {calls, gaps} = readRecordedCalls(file, 'pi', home);
  assert.deepEqual(
    {calls: calls.map((call) => call.evaluation), gaps},
    {
      calls: [{name: 'bash'}, {input: {path: 'note.txt'}}],
      gaps: [
        {file, line: 2, index: 0, reason: 'invalid-entry'},
        {file, line: 2, index: 1, reason: 'missing-tool-call-id'},
        {file, line: 2, index: 1, reason: 'missing-input'},
        {file, line: 2, index: 1, reason: 'missing-cwd'},
        {file, line: 2, index: 2, reason: 'missing-name'},
        {file, line: 2, index: 2, reason: 'missing-cwd'},
      ],
    },
  );
});
