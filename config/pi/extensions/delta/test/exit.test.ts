// L1/V3: pi's print and JSON modes return without `process.exit()`, so
// any timer left running after `shutdown()` keeps pi alive. Each case runs a
// session in a real Node process and times its exit after shutdown.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {describe, it} from 'node:test';
import {FakeDelta} from './helpers.ts';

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

describe('pi can exit right after shutdown (L1/V3)', () => {
  for (const kind of ['synced', 'manual', 'paused', 'offline']) {
    it(`${kind === 'offline' ? 'an' : 'a'} ${kind} session leaves no timer behind`, async () => {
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

describe('pi exits with a deltaBinary that is a wrapper script (R5-5)', () => {
  for (const kind of ['synced', 'exit-now']) {
    it(`stops what the wrapper started (${kind})`, async () => {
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
