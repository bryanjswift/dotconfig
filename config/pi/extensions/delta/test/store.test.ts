import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, describe, it} from 'node:test';
import type {DeltaRecord} from '../records.ts';
import {SessionStore} from '../store.ts';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'pi-delta-store-'));
after(() => rmSync(tmp, {recursive: true, force: true}));

const message = (sequence: number, text: string): DeltaRecord => ({
  schemaVersion: 1,
  sequence,
  update: {
    sessionUpdate: 'agent_message',
    messageId: `pi-${sequence}`,
    content: [{type: 'text', text}],
  },
});

const state = (
  sequence: number,
  value: 'running' | 'idle',
  turn: number,
): DeltaRecord => ({
  schemaVersion: 1,
  sequence,
  turnSequence: turn,
  update: {sessionUpdate: 'state_update', state: value},
});

describe('SessionStore', () => {
  it('keeps a fenced record, sent unchanged, until it is recorded again (S6.5)', () => {
    const dir = path.join(tmp, 'fenced');
    const a = new SessionStore(dir, 's1');
    a.load();
    for (const r of [
      message(1, 'one'),
      message(2, 'two'),
      message(3, 'three'),
    ]) {
      a.takeSequence();
      a.append(r);
    }
    const sent = a.get(2);
    a.markFenced(2);
    assert.equal(
      a.get(2),
      sent,
      'what is sent stays the line without the mark',
    );
    a.ack(2);
    a.compact();
    assert.equal(a.queued, 2, 'the fenced record still counts as not sent');

    // A crash here: the mark survives compaction and reload.
    const b = new SessionStore(dir, 's1');
    b.load();
    assert.deepEqual(
      b.fencedRecords().map((r) => r.sequence),
      [2],
    );
    assert.equal(b.get(3), JSON.stringify(message(3, 'three')));
    assert.equal(b.peekSequence(), 4);

    // Recorded again under a new number: the mark goes in the same rewrite.
    b.rewriteTail(4, [{...message(4, 'two'), sequence: 4}], [2]);
    assert.deepEqual(b.fencedRecords(), []);
    const c = new SessionStore(dir, 's1');
    c.load();
    assert.deepEqual(c.fencedRecords(), []);
    assert.equal(c.queued, 2);
  });

  it('never reassigns a sequence number across a crash (S6.3)', () => {
    const dir = path.join(tmp, 'crash');
    const a = new SessionStore(dir, 's1');
    a.load();
    for (const text of ['one', 'two', 'three']) {
      a.append(message(a.takeSequence(), text));
    }
    a.ack(1);
    // Crash: no saveState after the ack or the appends.
    const b = new SessionStore(dir, 's1');
    b.load();
    assert.equal(b.peekSequence(), 4);
    assert.deepEqual(
      b.unacked().map((r) => r.sequence),
      [1, 2, 3],
    );
    // A torn last line is dropped, and its number was never sent.
    appendFileSync(b.journalFile, '{"schemaVersion":1,"seq');
    const c = new SessionStore(dir, 's1');
    assert.equal(c.load().lost, false);
    assert.equal(c.peekSequence(), 4);
    assert.ok(readFileSync(c.journalFile, 'utf8').endsWith('\n'));
  });

  it('keeps numbering after compaction and tombstones by replacement (S6.3)', () => {
    const dir = path.join(tmp, 'compact');
    const s = new SessionStore(dir, 's1');
    s.load();
    for (let i = 0; i < 5; i++) s.append(message(s.takeSequence(), `m${i}`));
    s.ack(3);
    s.compact();
    s.replace({
      schemaVersion: 1,
      sequence: 4,
      update: {sessionUpdate: 'session_info_update'},
    });
    const t = new SessionStore(dir, 's1');
    t.load();
    assert.equal(t.peekSequence(), 6);
    assert.deepEqual(
      t.unacked().map((r) => [r.sequence, r.update.sessionUpdate]),
      [
        [4, 'session_info_update'],
        [5, 'agent_message'],
      ],
    );
    assert.equal(statSync(t.stateFile).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
  });

  it('starts a record on its own line after a torn write, and loses nothing silently (S6.9)', () => {
    const dir = path.join(tmp, 'torn');
    const s = new SessionStore(dir, 's1');
    s.load();
    s.append(message(s.takeSequence(), 'one'));
    // An append of record 2 that failed halfway.
    s.takeSequence();
    appendFileSync(s.journalFile, '{"schemaVersion":1,"sequence":2,"upd');
    s.append(message(s.takeSequence(), 'three'));
    const lines = readFileSync(s.journalFile, 'utf8').split('\n');
    assert.equal(lines.length, 4); // one, torn, three, ''
    assert.equal(JSON.parse(lines[2] as string).sequence, 3);
    s.saveState();
    // The damaged line is not the last one: record 2 is lost, which leaves a
    // hole before 3.
    const t = new SessionStore(dir, 's1');
    const loaded = t.load();
    assert.equal(loaded.lost, true);
    assert.match(loaded.problems.join('\n'), /damaged line/);
    assert.deepEqual(
      t.unacked().map((r) => r.sequence),
      [1, 3],
    );
  });

  it('detects a hole between the acknowledged mark and the newest record (S6.7)', () => {
    const dir = path.join(tmp, 'hole');
    const s = new SessionStore(dir, 's1');
    s.load();
    for (let i = 1; i <= 3; i++) s.append(message(s.takeSequence(), `m${i}`));
    s.saveState();
    const kept = readFileSync(s.journalFile, 'utf8')
      .split('\n')
      .filter((l) => l !== '' && JSON.parse(l).sequence !== 2);
    writeFileSync(s.journalFile, `${kept.join('\n')}\n`);
    const t = new SessionStore(dir, 's1');
    assert.equal(t.load().lost, true);
    // A missing newest number counts too: it was handed out.
    const u = new SessionStore(path.join(tmp, 'hole-tail'), 's1');
    u.load();
    u.append(message(u.takeSequence(), 'a'));
    u.takeSequence(); // its append failed
    u.saveState();
    assert.equal(new SessionStore(u.dir, 's1').load().lost, true);
    // Nothing missing: no hole.
    const v = new SessionStore(path.join(tmp, 'no-hole'), 's1');
    v.load();
    v.append(message(v.takeSequence(), 'a'));
    v.ack(1);
    v.append(message(v.takeSequence(), 'b'));
    v.saveState();
    assert.equal(new SessionStore(v.dir, 's1').load().lost, false);
  });

  it('derives the open turn from the journal when the state file disagrees (S6.3)', () => {
    // Crash after journalling `running`, before saving openTurn.
    const dir = path.join(tmp, 'turn-open');
    const s = new SessionStore(dir, 's1');
    s.load();
    s.append(state(s.takeSequence(), 'running', 1));
    s.append(message(s.takeSequence(), 'x'));
    s.saveState(); // openTurn never saved
    const t = new SessionStore(dir, 's1');
    t.load();
    assert.deepEqual(t.state.openTurn, {sequence: 1, superseded: false});

    // Crash after journalling `idle`, before clearing openTurn.
    const dir2 = path.join(tmp, 'turn-closed');
    const u = new SessionStore(dir2, 's1');
    u.load();
    u.append(state(u.takeSequence(), 'running', 1));
    u.state.openTurn = {sequence: 1, superseded: false};
    u.append(state(u.takeSequence(), 'idle', 1));
    u.saveState();
    const v = new SessionStore(dir2, 's1');
    v.load();
    assert.equal(v.state.openTurn, undefined);

    // An acknowledged `running` leaves the saved value alone.
    const dir3 = path.join(tmp, 'turn-acked');
    const w = new SessionStore(dir3, 's1');
    w.load();
    w.append(state(w.takeSequence(), 'running', 1));
    w.ack(1);
    w.state.openTurn = {sequence: 1, superseded: true};
    w.append(message(w.takeSequence(), 'x'));
    w.saveState();
    const x = new SessionStore(dir3, 's1');
    x.load();
    assert.deepEqual(x.state.openTurn, {sequence: 1, superseded: true});
  });

  it('keeps each generation in its own journal and survives an interrupted switch (S6.7)', () => {
    const dir = path.join(tmp, 'generations');
    const s = new SessionStore(dir, 's1');
    s.load();
    for (let i = 1; i <= 3; i++) s.append(message(s.takeSequence(), `m${i}`));
    s.ack(1);
    s.saveState();
    const g0 = s.journalFile;

    // Crash after writing the new generation's journal, before the state.
    const g1 = s.journalFileFor(1);
    writeFileSync(g1, `${JSON.stringify(message(1, 'renumbered'))}\n`);
    const a = new SessionStore(dir, 's1');
    a.load();
    assert.equal(a.state.generation, 0);
    assert.deepEqual(
      a.unacked().map((r) => r.sequence),
      [2, 3],
    );
    assert.equal(existsSync(g1), false, 'the unfinished journal is removed');

    // A completed switch: the state names generation 1, its journal holds
    // only the new records, and the old journal is gone.
    a.startGeneration(1, [message(1, 'two'), message(2, 'three')], undefined);
    assert.equal(a.journalFile, g1);
    assert.equal(existsSync(g0), false);
    // Crash before the old journal was deleted: it is ignored.
    writeFileSync(g0, `${JSON.stringify(message(9, 'old'))}\n`);
    const b = new SessionStore(dir, 's1');
    assert.equal(b.load().lost, false);
    assert.equal(b.state.generation, 1);
    assert.deepEqual(
      b
        .unacked()
        .map((r) => [
          r.sequence,
          (r.update as {content: {text: string}[]}).content[0]?.text,
        ]),
      [
        [1, 'two'],
        [2, 'three'],
      ],
    );
    assert.equal(existsSync(g0), false);
  });

  it('keeps the held mark across a reload, and releases it in one rewrite (S9.2)', () => {
    const dir = mkdtempSync(path.join(tmp, 'held-'));
    const a = new SessionStore(dir, 's');
    a.load();
    a.append(message(a.takeSequence(), 'before'));
    a.append({...message(a.takeSequence(), 'after'), held: true});
    a.saveState();
    const b = new SessionStore(dir, 's');
    b.load();
    assert.equal(b.isHeld(1), false);
    assert.equal(b.isHeld(2), true);
    assert.equal(b.sendable, 1);
    b.releaseHeld();
    assert.equal(b.sendable, 2);
    assert.ok(!readFileSync(b.journalFile, 'utf8').includes('held'));
    assert.equal(b.get(2), JSON.stringify(message(2, 'after')));
  });

  it('rewrites the tail atomically and numbers on from it (S6.5)', () => {
    const dir = mkdtempSync(path.join(tmp, 'tail-'));
    const a = new SessionStore(dir, 's');
    a.load();
    for (const t of ['one', 'two', 'three']) {
      a.append(message(a.takeSequence(), t));
    }
    a.rewriteTail(2, [
      message(2, 'two'),
      message(3, 'inserted'),
      message(4, 'three'),
    ]);
    assert.equal(a.peekSequence(), 5);
    const b = new SessionStore(dir, 's');
    b.load();
    assert.deepEqual(
      b.unacked().map((r) => r.sequence),
      [1, 2, 3, 4],
    );
    assert.match(b.get(3) ?? '', /inserted/);
  });

  it('never hands out a message ID number a journalled record has (S6.3)', () => {
    const dir = mkdtempSync(path.join(tmp, 'ids-'));
    const a = new SessionStore(dir, 's');
    a.load();
    a.append({
      ...message(a.takeSequence(), 'carried'),
      update: {
        sessionUpdate: 'agent_message',
        messageId: 'pi-m41',
        content: [],
      },
    });
    // The state file is lost; the counter must not start again at 1.
    rmSync(a.stateFile);
    const b = new SessionStore(dir, 's');
    b.load();
    assert.equal(b.takeMessageId(), 42);
  });

  it('writes nothing once frozen', () => {
    const dir = path.join(tmp, 'frozen');
    const s = new SessionStore(dir, 's1');
    s.load();
    s.state.paused = false;
    s.saveState();
    const before = readFileSync(s.stateFile, 'utf8');
    s.freeze();
    s.state.paused = true;
    s.saveState();
    s.compact();
    s.append(message(s.takeSequence(), 'late'));
    assert.equal(readFileSync(s.stateFile, 'utf8'), before);
    assert.equal(existsSync(s.journalFile), false);
  });
});
