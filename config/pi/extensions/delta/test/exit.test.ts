// What happens when pi exits (SPEC.md sections 6.4 and 13.2): the wait for
// Delta to acknowledge what is queued, and the process ending right after.
// pi's print and JSON modes return without `process.exit()`, so any timer left
// running after `shutdown()` keeps pi alive; those cases run a session in a
// real Node process and time its exit.

import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {describe, it} from 'node:test';
import type {DeltaSession} from '../session.ts';
import {
  FAST_TIMING,
  FakeDelta,
  isIdle,
  journalLines,
  privateSession,
  simpleRun,
  sleep,
  text,
  waitFor,
  withFake,
} from './helpers.ts';
import {
  entryOf,
  parentReady,
  Subagent,
  shutdown,
  startParent,
} from './subagent-harness.ts';

const child = path.join(import.meta.dirname, 'exit-child.ts');

/** Milliseconds from `shutdown()` resolving to the process exiting. */
function exitLag(
  kind: string,
  fake: FakeDelta,
  binary = fake.binary,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      process.execPath,
      [child, kind, binary, fake.stateDir, fake.root],
      {stdio: ['ignore', 'pipe', 'pipe']},
    );
    let out = '';
    let err = '';
    let doneAt: number | undefined;
    const kill = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(
        new Error(
          doneAt === undefined
            ? `no shutdown within 20 s: ${err}`
            : `still running ${Date.now() - doneAt} ms after shutdown`,
        ),
      );
    }, 20_000);
    proc.stdout.on('data', (d) => {
      out += String(d);
      if (doneAt === undefined && out.includes('shutdown-done')) {
        doneAt = Date.now();
        // Fail fast rather than wait out a leaked 10 s flush timer.
        setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) {
            clearTimeout(kill);
            proc.kill('SIGKILL');
            reject(new Error('still running 3 s after shutdown'));
          }
        }, 3000).unref();
      }
    });
    proc.stderr.on('data', (d) => {
      err += String(d);
    });
    proc.on('exit', (code) => {
      clearTimeout(kill);
      if (doneAt === undefined) {
        reject(new Error(`exited (${code}) before shutdown finished: ${err}`));
      } else resolve(Date.now() - doneAt);
    });
  });
}

describe('pi can exit right after shutdown', () => {
  for (const kind of ['synced', 'manual', 'paused', 'offline']) {
    it(`${kind === 'offline' ? 'an' : 'a'} ${kind} session leaves no timer behind (S13.2)`, async () => {
      const fake = new FakeDelta();
      try {
        const lag = await exitLag(kind, fake);
        assert.ok(lag < 1000, `exited ${lag} ms after shutdown`);
      } finally {
        fake.cleanup();
      }
    });
  }
});

/** The fake's long-lived processes still running. */
function fakeAlive(fake: FakeDelta): number[] {
  const {pids} = fake.state();
  return [...pids.watch, ...pids.append, ...pids.mount].filter((pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  });
}

describe('pi exits with a deltaBinary that is a wrapper script', () => {
  for (const kind of ['synced', 'exit-now']) {
    it(`stops what the wrapper started: ${kind} (S13.3)`, async () => {
      const fake = new FakeDelta();
      try {
        const lag = await exitLag(kind, fake, fake.wrapper());
        assert.ok(lag < 1000, `exited ${lag} ms after shutdown`);
        const until = Date.now() + 2000;
        while (fakeAlive(fake).length > 0 && Date.now() < until) {
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.deepEqual(
          fakeAlive(fake),
          [],
          JSON.stringify(fake.state().pids),
        );
      } finally {
        fake.cleanup();
      }
    });
  }
});

describe('the shutdown flush', () => {
  it('keeps sending until the slow first receipt arrives (S6.4)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({firstReceiptDelayMs: 2500});
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, shutdownFlushMs: 10_000},
      });
      simpleRun(session, host, 'one prompt', 'one answer');
      const started = Date.now();
      await session.shutdown();
      assert.ok(Date.now() - started < 9000, 'bounded');
      assert.deepEqual(journalLines(fake), []);
      const records = fake.producer('session-1')?.records ?? [];
      assert.equal(records.length, 5);
      assert.ok(isIdle(records.at(-1)));
      assert.equal(fake.producer('session-1')?.turn?.status, 'finished');
      assert.deepEqual(host.stderr, []);
    });
  });

  it('gives up at once when signed out, and says what was not sent (S6.4)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({signedOut: true});
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, shutdownFlushMs: 10_000},
      });
      simpleRun(session, host, 'one prompt', 'one answer');
      const started = Date.now();
      await session.shutdown();
      assert.ok(Date.now() - started < 3000, 'did not wait out the bound');
      assert.equal(host.stderr.length, 1);
      assert.match(
        host.stderr[0] ?? '',
        /5 records .* were not sent\. Resuming the session sends them; what belongs to a turn Delta has closed since is recorded as a new turn\./,
      );
      assert.equal(journalLines(fake).length, 5);
    });
  });

  it('waits for the fresh idle that replaces a rejected one (S6.4)', async () => {
    await withFake(async (fake, sessions) => {
      const bad = {
        code: 'invalid_record',
        message: 'bad idle',
        retryable: false,
      };
      // Receipts slower than the kill grace: stopping early loses them.
      fake.script({receiptDelayMs: 450, reject: [{sequence: 5, error: bad}]});
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, shutdownFlushMs: 10_000, killGraceMs: 150},
      });
      simpleRun(session, host, 'hello', 'world');
      await session.shutdown();
      const p = fake.producer('session-1');
      assert.ok(isIdle(p?.records.at(-1)), text(p?.records.at(-1)));
      assert.equal(p?.turn?.status, 'finished');
      assert.deepEqual(host.stderr, []);
    });
  });

  it('waits for a new generation that has more records than the old one (S6.4)', async () => {
    await withFake(async (fake, sessions) => {
      fake.seedProducer('session-1', 10);
      fake.script({receiptDelayMs: 450});
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, shutdownFlushMs: 10_000, killGraceMs: 150},
      });
      simpleRun(session, host, 'hello', 'world');
      await session.shutdown();
      const p = fake.producer('session-1.g1');
      assert.ok(isIdle(p?.records.at(-1)), text(p?.records.at(-1)));
      assert.equal(p?.turn?.status, 'finished');
      assert.deepEqual(host.stderr, []);
    });
  });

  it('gives up waiting at exit when the session can’t send (S6.4)', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions, {
        timing: {shutdownFlushMs: 3000},
      });
      await parentReady(parent);
      fake.script({delays: {'thread create': 6000}});
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.run('A task', 'An answer');
      await sleep(100);
      // The session went offline after it got its thread.
      // biome-ignore lint/suspicious/noExplicitAny: putting the session offline
      (parent.session as any).setConn('offline', {message: 'offline'});
      const started = Date.now();
      await shutdown(parent);
      const took = Date.now() - started;
      assert.ok(took < 1500, `shutdown took ${took} ms`);
    }));

  it('gives up waiting at exit for a subagent whose session has no thread and has given up (S6.4)', () =>
    withFake(async (fake, sessions) => {
      // Giving up takes well under a second. Waiting instead lasts the whole
      // `shutdownFlushMs`, 20 s here, so the limit of half of that leaves a
      // busy machine 10 s and still tells the two apart. The session's
      // `thread create` outlasts both; shutdown stops it.
      const flushMs = 20_000;
      const parent = startParent(fake, sessions, {
        timing: {shutdownFlushMs: flushMs},
      });
      fake.script({delays: {'thread create': 60_000}});
      simpleRun(parent.session, parent.host, 'a prompt', 'an answer');
      await waitFor(
        () => parent.session.status().connection === 'connecting',
        'the session creating its thread',
      );
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.run('A task', 'An answer');
      const recording = () =>
        entryOf(parent, 'child-1')?.session as DeltaSession | undefined;
      await waitFor(() => {
        const s = recording();
        return s !== undefined && !s.running && s.queued > 0;
      }, 'the subagent’s records waiting for the session’s thread');
      // Paused before it has a thread, the session gives up at exit at once,
      // though its connection is in none of the states that make a subagent
      // give up on their own.
      assert.equal(parent.session.pause().ok, true);
      const status = parent.session.status();
      assert.equal(status.threadId, undefined);
      assert.equal(status.connection, 'connecting');
      const started = Date.now();
      await shutdown(parent);
      const took = Date.now() - started;
      assert.ok(took < flushMs / 2, `shutdown took ${took} ms`);
      assert.match(
        parent.stderr.join('\n'),
        /of this session's subagents (was|were) not sent/,
      );
    }));
});
