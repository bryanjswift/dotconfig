import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, describe, it} from 'node:test';
import {
  cleanupOrphans,
  isDeltaChild,
  type ProcessOps,
  removeStaleJournals,
  stopOrphans,
} from '../housekeeping.ts';
import {pidAlive} from '../lock.ts';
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
