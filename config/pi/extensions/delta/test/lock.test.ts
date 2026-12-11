import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, describe, it} from 'node:test';
import {pathToFileURL} from 'node:url';
import {acquireLockFile, type LockOps} from '../lock.ts';
import {realProcessOps} from '../session.ts';
import {SessionStore} from '../store.ts';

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

const livenessOnly = (isAlive: (pid: number) => boolean): LockOps => ({
  isAlive,
  startTime: () => undefined,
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
