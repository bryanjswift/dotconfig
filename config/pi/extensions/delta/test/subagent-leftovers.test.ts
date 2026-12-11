// What a subagent left unsent when pi exited or was killed, sent when its
// parent session is opened again (SPEC.md section 11.8), against the fake
// `delta`, with the fake subagent of `subagent-harness.ts`.

import assert from 'node:assert/strict';
import {existsSync, utimesSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import {removeStaleJournals} from '../housekeeping.ts';
import {contiguous, sleep, waitFor, withFake} from './helpers.ts';
import {
  childDone,
  childRecords,
  childThreads,
  crash,
  entryOf,
  livePids,
  parentReady,
  recordedTexts,
  Subagent,
  shutdown,
  startParent,
  stateFiles,
} from './subagent-harness.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

const kindOf = (r: {update: unknown}) =>
  (r.update as {sessionUpdate: string}).sessionUpdate;

describe('after a crash or an exit', () => {
  it('continues a subagent run that crashed with pi, in the same thread, without loss or duplicates (S6.3, S11.5)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({receiptDelayMs: 150});
      const a = startParent(fake, sessions, {pid: 3_999_960});
      await parentReady(a);
      const child = new Subagent('child-1', a.root).load(a.registry);
      child.start('Before the crash');
      child.answer('Part of it reached Delta');
      await waitFor(
        () => (fake.producer('child-1')?.records.length ?? 0) >= 1,
        'something recorded',
      );
      crash(fake, a);
      assert.ok(stateFiles(fake, 'child-1').length > 0);

      // pi starts again and resumes the run from its session file.
      fake.script({});
      const b = startParent(fake, sessions, {pid: 3_999_961});
      const resumed = new Subagent('child-1', b.root).load(b.registry);
      resumed.entries = [{type: 'message'}, {type: 'message'}];
      resumed.run('Continue where you left off', 'Finished after the crash');
      await childDone(b);
      await waitFor(
        () => b.session.status().queued === 0,
        'the parent caught up',
      );

      const records = childRecords(fake, 'child-1');
      assert.ok(contiguous(records.map((r) => r.sequence)));
      assert.deepEqual(fake.state().conflicts ?? [], []);
      const recorded = records.filter((r) => r.disposition === 'recorded');
      const texts = recorded
        .filter((r) => 'content' in r.update)
        .map(
          (r) =>
            (r.update as {content: {text: string}[]}).content[0]?.text ?? '',
        );
      for (const text of [
        'Before the crash',
        'Part of it reached Delta',
        'Continue where you left off',
        'Finished after the crash',
      ]) {
        assert.equal(
          texts.filter((t) => t === text).length,
          1,
          `${text}: ${JSON.stringify(texts)}`,
        );
      }
      assert.equal(
        childThreads(fake, b.session.status().threadId as string).length,
        1,
      );
      assert.equal(fake.producer('child-1')?.turn?.status, 'finished');
      await shutdown(b);
      for (const kind of ['watch', 'append', 'mount'] as const) {
        assert.deepEqual(livePids(fake, kind), [], `no ${kind} left`);
      }
    });
  });

  it('sends what a subagent left unsent the next time the session starts (S11.8)', async () => {
    await withFake(async (fake, sessions) => {
      const a = startParent(fake, sessions, {pid: 3_999_962});
      await parentReady(a);
      // Delta stops answering appends for a while.
      fake.script({receiptDelayMs: 5000});
      const child = new Subagent('child-1', a.root).load(a.registry);
      child.run('Offline task', 'Answer that waits');
      await sleep(200);
      await shutdown(a);
      assert.match(
        a.stderr.join('\n'),
        /records? of this session's subagents (was|were) not sent/,
      );
      fake.killLiveChildren();
      fake.script({});
      const b = startParent(fake, sessions, {pid: 3_999_963});
      await waitFor(
        () => fake.producer('child-1')?.turn?.status === 'finished',
        'the subagent’s records sent',
      );
      await childDone(b);
      assert.deepEqual(b.recorder.status(), {
        state: 'on',
        recorded: 1,
        recording: 0,
        failed: 0,
        waiting: 0,
      });
      await shutdown(b);
    });
  });
});

describe('a subagent’s records are not lost', () => {
  it('keeps a recorded subagent’s files with unsent records from retention (S6.8)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      fake.script({failFirst: {create: 100}});
      const child = new Subagent('child-unsent', parent.root).load(
        parent.registry,
      );
      child.run('Unsent subagent task', 'Unsent subagent answer');
      await sleep(300);
      await shutdown(parent);
      const files = ['child-unsent.json', 'child-unsent.journal.jsonl'].map(
        (f) => path.join(fake.stateDir, f),
      );
      const old = new Date(Date.now() - 31 * DAY_MS);
      for (const f of files) utimesSync(f, old, old);
      const removed = removeStaleJournals(
        fake.stateDir,
        'other-session',
        Date.now(),
        30 * DAY_MS,
      );
      assert.deepEqual(removed, []);
      for (const f of files) assert.ok(existsSync(f), f);
      // Once nothing is left to send, the rule applies as to any session.
      writeFileSync(files[1] as string, '');
      utimesSync(files[1] as string, old, old);
      assert.deepEqual(
        removeStaleJournals(
          fake.stateDir,
          'other-session',
          Date.now(),
          30 * DAY_MS,
        ),
        ['child-unsent'],
      );
    }));

  it('does not promise to send what Delta refuses for good (S11.8)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      // The subagent's identity already belongs to another thread.
      fake.seedProducer('child-taken', 1);
      const child = new Subagent('child-taken', parent.root).load(
        parent.registry,
      );
      child.run('A task', 'An answer');
      await waitFor(() => parent.notes.length > 0, 'the refusal');
      await shutdown(parent);
      const lines = parent.stderr.join('\n');
      assert.doesNotMatch(lines, /Opening this session again sends/);
      assert.match(lines, /won't be/);
    }));
});

describe('what a killed pi left of a subagent', () => {
  it('closes a subagent whose turn Delta ended once nothing of it is left to send (S11.8)', () =>
    withFake(async (fake, sessions) => {
      const a = startParent(fake, sessions, {pid: 3_999_970});
      await parentReady(a);
      const child = new Subagent('child-1', a.root).load(a.registry);
      child.start('Task before the crash');
      child.answer('Answer that reached Delta');
      await waitFor(
        () => (fake.producer('child-1')?.records.length ?? 0) >= 3,
        'the content recorded',
      );
      await sleep(150);
      crash(fake, a);
      assert.equal(fake.producer('child-1')?.turn?.status, 'superseded');

      const b = startParent(fake, sessions, {pid: 3_999_971});
      await waitFor(
        () => b.session.status().connection === 'connected',
        'the session connected',
      );
      await childDone(b, 'the leftover closed');
      // Its `delta` processes are gone; the session's own run on.
      await waitFor(
        () =>
          livePids(fake, 'watch').length === 1 &&
          livePids(fake, 'append').length === 1,
        'only the session’s delta processes',
      );
      assert.ok(!existsSync(path.join(fake.stateDir, 'child-1.lock')));
      await shutdown(b);
    }));

  it('closes a subagent whose journal holds only what Delta has (S11.8)', () =>
    withFake(async (fake, sessions) => {
      const a = startParent(fake, sessions, {pid: 3_999_972});
      await parentReady(a);
      const child = new Subagent('child-1', a.root).load(a.registry);
      child.start('Done task');
      child.answer('Done answer');
      await waitFor(
        () => (fake.producer('child-1')?.records.length ?? 0) >= 3,
        'the content recorded',
      );
      await sleep(150);
      // Killed with the turn closed on disk and the journal not yet
      // compacted.
      // biome-ignore lint/suspicious/noExplicitAny: shaping what the crash leaves
      const session = entryOf(a, 'child-1')?.session as any;
      session.store.state.openTurn = undefined;
      session.store.saveState();
      crash(fake, a);

      const b = startParent(fake, sessions, {pid: 3_999_973});
      await waitFor(
        () => b.session.status().connection === 'connected',
        'the session connected',
      );
      await childDone(b, 'the leftover closed');
      // Its `delta` processes are gone; the session's own run on.
      await waitFor(
        () =>
          livePids(fake, 'watch').length === 1 &&
          livePids(fake, 'append').length === 1,
        'only the session’s delta processes',
      );
      assert.ok(!existsSync(path.join(fake.stateDir, 'child-1.lock')));
      await shutdown(b);
    }));
});

describe('a subagent’s session, like a top-level one', () => {
  it('records again, as a new turn, what Delta refused after pi was killed (S6.5)', () =>
    withFake(async (fake, sessions) => {
      // Delta takes a while over each record, so what is sent just before
      // the crash isn't recorded.
      fake.script({receiptDelayMs: 150});
      const a = startParent(fake, sessions, {pid: 3_999_980});
      await parentReady(a);
      const child = new Subagent('child-1', a.root).load(a.registry);
      child.start('Task before the crash');
      await waitFor(
        () => recordedTexts(fake, 'child-1').includes('Task before the crash'),
        'the prompt recorded',
      );
      // Journalled, and killed before any of it was sent.
      child.answer('Answer never sent');
      crash(fake, a);
      assert.equal(fake.producer('child-1')?.turn?.status, 'superseded');
      assert.ok(!recordedTexts(fake, 'child-1').includes('Answer never sent'));

      fake.script({});
      const b = startParent(fake, sessions, {pid: 3_999_981});
      await childDone(b, 'the leftover closed');
      const records = childRecords(fake, 'child-1');
      // Delta refused it once, in the turn it ended.
      assert.deepEqual(
        records.filter((r) => r.disposition === 'fenced').map(kindOf),
        ['agent_message'],
      );
      assert.ok(contiguous(records.map((r) => r.sequence)));
      assert.deepEqual(
        recordedTexts(fake, 'child-1').filter((t) => t === 'Answer never sent'),
        ['Answer never sent'],
      );
      // In a turn of its own, which ended.
      const turn = fake.producer('child-1')?.turn;
      assert.equal(turn?.status, 'finished', JSON.stringify(turn));
      const shown = fake
        .shown(childThreads(fake, b.session.status().threadId as string)[0]?.id)
        .map((i) => i.text);
      assert.deepEqual(
        shown.filter((t) => t === 'Answer never sent'),
        ['Answer never sent'],
      );
      await shutdown(b);
    }));
});
