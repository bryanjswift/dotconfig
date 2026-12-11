import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, describe, it} from 'node:test';
import {pathToFileURL} from 'node:url';
import {
  cleanupOrphans,
  isDeltaChild,
  type ProcessOps,
  removeStaleJournals,
  stopOrphans,
} from '../housekeeping.ts';
import {acquireLockFile, type LockOps, pidAlive} from '../lock.ts';
import type {DeltaRecord} from '../records.ts';
import {realProcessOps} from '../session.ts';
import {type ChildRecord, SessionStore} from '../store.ts';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'pi-delta-store-'));
after(() => rmSync(tmp, {recursive: true, force: true}));

/** Some sandboxes deny `ps`; the tests that need it skip there. */
function psWorks(): boolean {
  try {
    execFileSync('ps', ['-o', 'command=', '-p', String(process.pid)], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}
const NO_PS = psWorks() ? false : 'ps cannot run here';

const DAY = 24 * 60 * 60 * 1000;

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

const livenessOnly = (isAlive: (pid: number) => boolean): LockOps => ({
  isAlive,
  startTime: () => undefined,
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

describe('session lock', () => {
  it('locks a session to one live pi process; a dead PID is stale (S3.4)', () => {
    const dir = path.join(tmp, 'lock');
    const s = new SessionStore(dir, 's1');
    assert.equal(
      s.acquireLock(
        111,
        livenessOnly(() => false),
      ).ok,
      true,
    );
    assert.deepEqual(
      s.acquireLock(
        222,
        livenessOnly(() => true),
      ),
      {ok: false, ownerPid: 111},
    );
    assert.equal(
      s.acquireLock(
        222,
        livenessOnly(() => false),
      ).ok,
      true,
    );
    assert.equal(
      s.acquireLock(
        222,
        livenessOnly(() => true),
      ).ok,
      true,
    );
    s.releaseLock();
    assert.equal(existsSync(s.lockFile), false);
    assert.equal(
      s.acquireLock(
        333,
        livenessOnly(() => true),
      ).ok,
      true,
    );
  });

  it('treats a reused PID as stale, by its start time (S3.4)', () => {
    const file = path.join(tmp, 'lock-reuse', 'x.lock');
    const ops = (start: number | undefined): LockOps => ({
      isAlive: () => true,
      startTime: (pid) => (pid === 111 ? start : 5_000_000),
    });
    assert.equal(acquireLockFile(file, 111, ops(1_000_000)).ok, true);
    // Same process, same start: held.
    assert.deepEqual(acquireLockFile(file, 222, ops(1_000_000)), {
      ok: false,
      ownerPid: 111,
    });
    // PID 111 is now a process that started later: stale.
    assert.equal(acquireLockFile(file, 222, ops(2_000_000)).ok, true);
    // Without `ps`, only liveness counts.
    assert.equal(acquireLockFile(file, 333, ops(undefined)).ok, false);
  });

  it('lets only one of several processes break a stale lock (S3.4)', async () => {
    const dir = mkdtempSync(path.join(tmp, 'race-'));
    const file = path.join(dir, 's.lock');
    writeFileSync(file, JSON.stringify({pid: 999_999}));
    const storeUrl = pathToFileURL(
      path.join(import.meta.dirname, '..', 'lock.ts'),
    ).href;
    const at = Date.now() + 600;
    const code = `
      const {acquireLockFile, pidAlive} = await import(${JSON.stringify(storeUrl)});
      const [file, at] = process.argv.slice(1);
      while (Date.now() < Number(at)) {}
      const r = acquireLockFile(file, process.pid, {isAlive: pidAlive, startTime: () => undefined});
      process.stdout.write(r.ok ? 'won' : 'lost');
      setTimeout(() => {}, 1000);
    `;
    const results = await Promise.all(
      Array.from(
        {length: 8},
        () =>
          new Promise<string>((resolve) => {
            const child = spawn(
              process.execPath,
              ['--input-type=module', '-e', code, file, String(at)],
              {stdio: ['ignore', 'pipe', 'inherit']},
            );
            let out = '';
            child.stdout.on('data', (d) => {
              out += String(d);
            });
            child.on('close', () => resolve(out));
          }),
      ),
    );
    assert.equal(results.filter((r) => r === 'won').length, 1, results.join());
    assert.equal(results.filter((r) => r === 'lost').length, 7);
  });

  it('is not blocked by a break guard left by a process that died (S3.4)', () => {
    const dir = mkdtempSync(path.join(tmp, 'guard-'));
    const file = path.join(dir, 's.lock');
    writeFileSync(file, JSON.stringify({pid: 999_999}));
    // The guard of an older version, and of this one.
    writeFileSync(`${file}.break`, '999998');
    const started = Date.now();
    const ops = livenessOnly((pid) => pid === process.pid);
    const r = acquireLockFile(file, process.pid, ops);
    assert.equal(r.ok, true);
    assert.ok(Date.now() - started < 1000, 'promptly');
    assert.equal(existsSync(`${file}.break`), false, 'the dead guard is gone');
    writeFileSync(file, JSON.stringify({pid: 999_999}));
    writeFileSync(
      `${file}.break`,
      JSON.stringify({pid: 999_997, startTime: 1, nonce: 'x'}),
    );
    assert.equal(acquireLockFile(file, process.pid, ops).ok, true);
  });

  it("never judges a live holder stale because it was exec'd after its fork (S3.4)", {
    skip: NO_PS,
    timeout: 20_000,
  }, async () => {
    const dir = mkdtempSync(path.join(tmp, 'exec-'));
    const file = path.join(dir, 's.lock');
    const storeUrl = pathToFileURL(
      path.join(import.meta.dirname, '..', 'lock.ts'),
    ).href;
    const sessionUrl = pathToFileURL(
      path.join(import.meta.dirname, '..', 'session.ts'),
    ).href;
    const code = `
      const {acquireLockFile} = await import(${JSON.stringify(storeUrl)});
      const {realProcessOps} = await import(${JSON.stringify(sessionUrl)});
      const r = acquireLockFile(process.argv[1], process.pid, realProcessOps);
      process.stdout.write(r.ok ? 'held' : 'refused');
      setTimeout(() => {}, 4000);
    `;
    // The shell is forked now; node replaces it 4 s later, so its own clock
    // says it started 4 s after \`ps\` says it did.
    const child = spawn(
      '/bin/sh',
      [
        '-c',
        `sleep 4; exec '${process.execPath}' --input-type=module -e "$0" "$1"`,
        code,
        file,
      ],
      {stdio: ['ignore', 'pipe', 'inherit']},
    );
    try {
      const out = await new Promise<string>((resolve) => {
        let text = '';
        child.stdout.on('data', (d) => {
          text += String(d);
          if (text) resolve(text);
        });
        child.on('close', () => resolve(text));
      });
      assert.equal(out, 'held');
      const r = acquireLockFile(file, process.pid, realProcessOps);
      assert.deepEqual(r, {ok: false, ownerPid: child.pid});
    } finally {
      child.kill('SIGKILL');
    }
  });
});

describe('stale children', () => {
  const watch = (pid: number, target = 'T-1'): ChildRecord => ({
    pid,
    kind: 'watch',
    target,
  });

  it('matches the binary, the subcommand and the recorded target (S13.3)', () => {
    const bin = '/opt/delta/bin/delta';
    const child = watch(1);
    assert.ok(
      isDeltaChild(`${bin} --json thread watch T-1 --source pi`, bin, child),
    );
    assert.ok(
      isDeltaChild('delta --json thread watch T-1 --source pi', 'delta', child),
    );
    assert.ok(
      isDeltaChild(
        '/usr/local/bin/delta --json worktree mount R#t=1 /x --existing-checkout',
        bin,
        {pid: 1, kind: 'mount', target: 'R#t=1'},
      ),
    );
    for (const command of [
      'sleep 30',
      `${bin} --json thread append T-1`,
      `${bin} --json thread watch T-2 --source pi`,
      `${bin} --json watch thread T-1`,
      `node -e x ${bin} thread watch T-1`,
      `/usr/bin/vim delta thread watch T-1`,
    ]) {
      assert.ok(!isDeltaChild(command, bin, child), command);
    }
  });

  it('kills only processes that are the recorded delta child (S13.3)', {
    skip: NO_PS,
  }, async () => {
    const keep = 'setTimeout(()=>{}, 30000)';
    const victim = spawn('sleep', ['30'], {stdio: 'ignore'});
    // A program whose arguments merely mention the words.
    const lookalike = spawn(
      process.execPath,
      ['-e', keep, 'delta', 'thread', 'watch', 'T-1'],
      {stdio: 'ignore'},
    );
    // The right executable name, the wrong thread.
    const otherThread = spawn(
      process.execPath,
      ['-e', keep, '--', '--json', 'thread', 'watch', 'T-2'],
      {stdio: 'ignore', argv0: 'delta'},
    );
    const real = spawn(
      process.execPath,
      ['-e', keep, '--', '--json', 'thread', 'watch', 'T-1'],
      {stdio: 'ignore', argv0: 'delta'},
    );
    const all = [victim, lookalike, otherThread, real];
    try {
      await new Promise((r) => setTimeout(r, 100));
      const {killed, gone} = await stopOrphans(
        all.map((c) => watch(c.pid as number)),
        process.pid,
        '/somewhere/bin/delta',
        realProcessOps,
      );
      assert.deepEqual(killed, [real.pid]);
      assert.ok(gone.has(real.pid as number));
      for (const c of [victim, lookalike, otherThread]) {
        assert.equal(pidAlive(c.pid as number), true);
        assert.equal(c.exitCode, null);
      }
    } finally {
      for (const c of all) c.kill('SIGKILL');
    }
  });

  it('kills nothing when command lines cannot be read (S13.3)', async () => {
    const killedPids: number[] = [];
    const ops: ProcessOps = {
      isAlive: () => true,
      startTime: () => undefined,
      commandLine: async () => undefined,
      kill: (pid) => {
        killedPids.push(pid);
      },
    };
    const {killed, gone} = await stopOrphans([watch(60)], 1, 'delta', ops);
    assert.deepEqual(killed, []);
    assert.deepEqual(killedPids, []);
    assert.equal(gone.size, 0);
  });

  it('cleans other sessions, rewriting a file only under its lock (S13.3)', async () => {
    const dir = path.join(tmp, 'orphans');
    const alive = new Set([50, 60, 70, 80]);
    const killedPids: number[] = [];
    const ops: ProcessOps = {
      isAlive: (pid) => alive.has(pid),
      startTime: () => undefined,
      commandLine: async (pid) =>
        pid === 60
          ? 'delta --json thread watch X'
          : pid === 80
            ? 'delta --json thread watch Y'
            : pid === 70
              ? 'vim'
              : undefined,
      kill: (pid) => {
        killedPids.push(pid);
        alive.delete(pid);
      },
    };
    const live = new SessionStore(dir, 'live');
    live.load();
    live.state.owner = {pid: 50, children: [watch(60, 'X')]};
    live.saveState();
    live.acquireLock(50, ops);

    const dead = new SessionStore(dir, 'dead');
    dead.load();
    dead.state.owner = {
      pid: 40,
      children: [watch(60, 'X'), {pid: 70, kind: 'mount', target: 'R'}],
    };
    dead.saveState();
    const killed = await cleanupOrphans(dir, 'me', 1, 'delta', ops);
    assert.deepEqual(killed, [60]);
    assert.deepEqual(killedPids, [60]);
    const after = JSON.parse(readFileSync(dead.stateFile, 'utf8'));
    assert.deepEqual(after.owner.children, []);
    assert.equal(existsSync(dead.lockFile), false, 'its lock was released');

    // A dead owner whose lock is held by a live process (it is being
    // resumed): its orphan is stopped, its file left alone.
    alive.add(80);
    const taken = new SessionStore(dir, 'taken');
    taken.load();
    taken.state.owner = {pid: 41, children: [watch(80, 'Y')]};
    taken.saveState();
    taken.acquireLock(50, ops);
    const before = readFileSync(taken.stateFile, 'utf8');
    await cleanupOrphans(dir, 'me', 1, 'delta', ops);
    assert.ok(killedPids.includes(80));
    assert.equal(readFileSync(taken.stateFile, 'utf8'), before);
  });
});

describe('removeStaleJournals', () => {
  it('deletes old journals that never connected (S6.8)', () => {
    const dir = path.join(tmp, 'stale');
    const never = new SessionStore(dir, 'never');
    never.load();
    never.append(message(never.takeSequence(), 'x'));
    const connected = new SessionStore(dir, 'connected');
    connected.load();
    connected.state.threadId = 'thread-1';
    connected.saveState();
    const fresh = new SessionStore(dir, 'fresh');
    fresh.load();
    const old = Date.now() / 1000 - 40 * 24 * 3600;
    for (const f of [never.stateFile, never.journalFile, connected.stateFile]) {
      utimesSync(f, old, old);
    }
    writeFileSync(path.join(dir, 'orphan.journal.jsonl'), '');
    utimesSync(path.join(dir, 'orphan.journal.jsonl'), old, old);
    writeFileSync(path.join(dir, 'later.g2.journal.jsonl'), '');
    utimesSync(path.join(dir, 'later.g2.journal.jsonl'), old, old);
    assert.deepEqual(
      removeStaleJournals(dir, 'me', Date.now(), 50 * DAY),
      [],
      'kept for the configured number of days',
    );
    const removed = removeStaleJournals(dir, 'me', Date.now(), 30 * DAY);
    assert.deepEqual(removed.sort(), ['later', 'never', 'orphan']);
    assert.equal(existsSync(connected.stateFile), true);
  });

  it('keeps a subagent’s unsent records only while its parent’s state is there (S6.8)', () => {
    const dir = path.join(tmp, 'stale-child');
    const parent = new SessionStore(dir, 'parent');
    parent.load();
    parent.saveState();
    const old = Date.now() / 1000 - 40 * 24 * 3600;
    for (const id of ['child-kept', 'child-orphaned']) {
      const state = path.join(dir, `${id}.json`);
      const journal = path.join(dir, `${id}.journal.jsonl`);
      writeFileSync(
        state,
        JSON.stringify({
          sessionId: id,
          child: {
            parentSessionId: id === 'child-kept' ? 'parent' : 'parent-gone',
          },
        }),
      );
      writeFileSync(journal, '{"unsent":true}\n');
      utimesSync(state, old, old);
      utimesSync(journal, old, old);
    }
    assert.deepEqual(removeStaleJournals(dir, 'me', Date.now(), 30 * DAY), [
      'child-orphaned',
    ]);
    assert.equal(existsSync(path.join(dir, 'child-kept.journal.jsonl')), true);
  });
});
