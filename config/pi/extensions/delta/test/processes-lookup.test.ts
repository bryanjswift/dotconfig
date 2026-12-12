// What a stop does around its read of the process table (SPEC.md S13.3):
// a signal first reads the table to find what its process started (a
// wrapper script's `delta`, L15.19). These tests give the CLI a reader of
// the table that they hold open and release themselves, so that a read
// "still under way" is one the test holds, not one that happens to be slow.
// Signals are seen by recording each call that sends one, in the order made.

import assert from 'node:assert/strict';
import {type ChildProcess, execFileSync, spawn} from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';
import type {DeltaCli} from '../cli.ts';
// `readProcessTable` and `LOOKUP_MS` are read through the module object, so
// that this file still loads where `processes.ts` lacks them, and each test
// that needs them fails on its own.
import * as processes from '../processes.ts';
import {
  type LineChild,
  type ProcessTableReader,
  raceTimeout,
  spawnLineChild,
  stopChild,
} from '../processes.ts';
import {
  alive,
  FAST_TIMING,
  type FakeDelta,
  waitFor,
  withFake,
} from './helpers.ts';
import {
  cliWith,
  HELD_MS,
  heldTables,
  manager,
  recordSignals,
  settled,
} from './processes-lookup-helpers.ts';

/** A process of the test's own that runs until killed. */
function bystander(): ChildProcess {
  return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
}

/**
 * Holds up this process's event loop for `ms`, as a busy pi can be: timers
 * that come due meanwhile all run once it is free.
 */
function holdUp(ms: number): void {
  assert.ok(Number.isFinite(ms), `no time to hold up for: ${ms}`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The PID of the one-shot `command` the stand-in holds, once it waits. */
async function heldPid(fake: FakeDelta, command: string): Promise<number> {
  const find = () => fake.oneshotPids().find((p) => p.command === command)?.pid;
  await waitFor(() => find() !== undefined, command);
  return find() as number;
}

/** A child that ignores SIGTERM, once its handler is in place. */
async function ignoringTerm(reader: ProcessTableReader): Promise<LineChild> {
  let ready = () => {};
  const listening = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const child = spawnLineChild(
    process.execPath,
    [
      '-e',
      "process.on('SIGTERM', () => {}); console.log('{}'); setInterval(() => {}, 1000);",
    ],
    undefined,
    false,
    {onJson: () => ready(), onExit: () => {}},
    reader,
  );
  await listening;
  return child;
}

/**
 * Runs `test` with a `ps` of the test's own first on `PATH`: a shell script
 * with `body`, in which `$PIDFILE` names a file it can write its PID to.
 */
async function withPs(
  body: string,
  test: (pidFile: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pi-delta-ps-'));
  const pidFile = path.join(dir, 'ps.pid');
  writeFileSync(
    path.join(dir, 'ps'),
    `#!/bin/sh\nPIDFILE='${pidFile}'\n${body}\n`,
  );
  chmodSync(path.join(dir, 'ps'), 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${before ?? ''}`;
  try {
    await test(pidFile);
  } finally {
    process.env.PATH = before;
    rmSync(dir, {recursive: true, force: true});
  }
}

/** What the extension's reader of the process table calls back with. */
const readTable = (commands: boolean) =>
  new Promise<string>((resolve) =>
    processes.readProcessTable(resolve, commands),
  );

describe('reading the process table', () => {
  it('gives no table from a ps that ends part-way through its output (S13.3)', () =>
    withPs(
      // One whole row, then part of another, and `ps` is killed: neither
      // row is used.
      `printf '  10 1\\n  4'\nkill -9 $$`,
      async () => {
        assert.equal(await readTable(false), '');
      },
    ));

  it('ends a read only once ps has ended or been given up on, also when ps closes its output and keeps running', () =>
    withPs(
      // It says its PID only once its output is closed, so a PID read
      // means the read met a `ps` with its output closed and still running.
      `printf '  10 1\\n'\nexec >&- 2>&-\necho $$ > "$PIDFILE"\nexec /bin/sleep 30`,
      async (pidFile) => {
        const signals = recordSignals();
        let ps: number | undefined;
        let sent: string[] | undefined;
        try {
          const table = await new Promise<string>((resolve) =>
            processes.readProcessTable((t) => {
              try {
                ps = Number(readFileSync(pidFile, 'utf8'));
                sent = signals.to(ps);
              } catch {
                // not written: `ps` was given up on before it said its PID
              }
              resolve(t);
            }, false),
          );
          assert.ok(ps, 'ps given up on before it began');
          assert.equal(table, '');
          // Given up on: killed before the read was said to have ended.
          assert.deepEqual(sent, ['SIGKILL'], 'ended with ps still running');
        } finally {
          signals.restore();
          if (ps && alive(ps)) process.kill(ps, 'SIGKILL');
        }
      },
    ));
});

describe('what a read of the process table lists', () => {
  it('is only IDs and parent IDs for a one-shot command', () =>
    withFake(async (fake) => {
      const asked: boolean[] = [];
      const cli = cliWith(fake, (done, commands) => {
        asked.push(commands);
        processes.readProcessTable(done, commands);
      });
      const abort = new AbortController();
      let result: Promise<unknown> | undefined;
      try {
        fake.script({held: {'worktree create': true}});
        result = cli.worktreeCreate(fake.root, undefined, {
          signal: abort.signal,
          graceMs: 30_000,
        });
        await heldPid(fake, 'worktree create');
        abort.abort();
        await raceTimeout(result, 30_000, undefined);
        assert.deepEqual(asked, [false]);
      } finally {
        fake.script({});
        await result;
        cli.close();
      }
    }));

  it('is read whole at exit for a long-lived child, with command lines that fill more than a megabyte (S13.3, L15.19)', async () => {
    // Processes of the test's own whose command lines together fill more
    // than a megabyte of the process table.
    const long = 'x'.repeat(600_000);
    const fillers = [0, 1].map(() =>
      spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', long], {
        stdio: 'ignore',
      }),
    );
    // A child that starts a process of its own and says its PID.
    let started: number | undefined;
    const child = spawnLineChild(
      '/bin/sh',
      [
        '-c',
        `'${process.execPath}' -e 'setInterval(() => {}, 1000)' </dev/null >/dev/null 2>&1 & echo "{\\"pid\\": $!}"; wait`,
      ],
      undefined,
      false,
      {
        onJson: (value) => {
          started = (value as {pid: number}).pid;
        },
        onExit: () => {},
      },
    );
    let signals: ReturnType<typeof recordSignals> | undefined;
    try {
      await waitFor(() => started !== undefined, 'the child’s own process');
      await waitFor(
        () => fillers.every((f) => f.pid !== undefined && alive(f.pid)),
        'the long command lines',
      );
      signals = recordSignals();
      child.killNow('SIGTERM');
      assert.deepEqual(signals.to(started), ['SIGTERM']);
    } finally {
      signals?.restore();
      for (const f of fillers) f.kill('SIGKILL');
      if (started && alive(started)) process.kill(started, 'SIGKILL');
      if (child.running()) process.kill(child.pid as number, 'SIGKILL');
    }
  });
});

describe('the wait for reads of the process table', () => {
  it('ends after a read it is due with has been given up on, when pi was held up past both', () =>
    withFake(async (fake) => {
      let ended = 0;
      const cli = cliWith(fake, (done, commands) =>
        processes.readProcessTable((table) => {
          ended++;
          done(table);
        }, commands),
      );
      const abort = new AbortController();
      let result: Promise<unknown> | undefined;
      try {
        fake.script({held: {'worktree create': true}});
        result = cli.worktreeCreate(fake.root, undefined, {
          signal: abort.signal,
          graceMs: 30_000,
        });
        await heldPid(fake, 'worktree create');
        let endedAtReturn: number | undefined;
        // A `ps` that never answers, so the reader gives up on it.
        await withPs('exec /bin/sleep 30', async () => {
          // The stop's read begins at once; the wait for reads, which
          // begins after it with the same limit, is due with its give-up.
          abort.abort();
          const waited = cli
            .readsEnded(processes.LOOKUP_MS + processes.REAP_MS)
            .then(() => {
              endedAtReturn = ended;
            });
          holdUp(processes.LOOKUP_MS + processes.REAP_MS + 500);
          await waited;
        });
        assert.equal(endedAtReturn, 1, 'a read under way when the wait ended');
      } finally {
        fake.script({});
        await raceTimeout(result ?? Promise.resolve(), 30_000, undefined);
        cli.close();
      }
    }));
});

describe('a one-shot command that exits while the process table is read', () => {
  it('has nothing found under its PID signalled, at its time limit (S13.3)', () =>
    withFake(async (fake) => {
      const tables = heldTables();
      const cli = cliWith(fake, tables.reader, {
        timeoutMs: 200,
        lookupMs: HELD_MS,
      });
      const other = bystander();
      const signals = recordSignals();
      try {
        fake.script({held: {'thread status': true}});
        tables.hold = true;
        const result = cli.threadStatus('thread', 'session');
        await waitFor(() => tables.reads === 1, 'the time limit’s read');
        const pid = await heldPid(fake, 'thread status');
        process.kill(pid, 'SIGKILL');
        // Its result comes back once node has seen it exit.
        assert.equal((await result).ok, false);
        // A table read before it exited lists what it started under it.
        tables.release(`${other.pid} ${pid} delta\n`);
        await settled();
        assert.deepEqual(signals.to(other.pid), [], 'signalled after exit');
        assert.ok(alive(other.pid as number));
      } finally {
        signals.restore();
        tables.release();
        other.kill('SIGKILL');
        cli.close();
      }
    }));

  it('has nothing found under its PID signalled, when file sync stops it (S13.3)', () =>
    withFake(async (fake) => {
      const tables = heldTables();
      const cli = cliWith(fake, tables.reader, {lookupMs: HELD_MS});
      // A grace only a stall of that length could outlast.
      const m = manager(fake, cli, {...FAST_TIMING, killGraceMs: 30_000});
      const other = bystander();
      const signals = recordSignals();
      try {
        fake.script({held: {'worktree create': true}});
        const starting = m.start('thread-1');
        const pid = await heldPid(fake, 'worktree create');
        tables.hold = true;
        const stopping = m.stop(0);
        await waitFor(() => tables.reads === 1, 'the stop’s read');
        process.kill(pid, 'SIGKILL');
        // The create's result has come back once `start` has returned.
        await starting;
        tables.release(`${other.pid} ${pid} delta\n`);
        await settled();
        assert.deepEqual(signals.to(other.pid), [], 'signalled after exit');
        // SIGKILL, asked for once its result has come back, so once it is
        // known to have exited, reads nothing.
        await stopping;
        assert.equal(tables.reads, 1, 'looked up again after it exited');
      } finally {
        signals.restore();
        tables.release();
        other.kill('SIGKILL');
        fake.script({});
        await m.stop(0);
        cli.close();
      }
    }));

  it('has nothing signalled when the CLI closes once it has exited, while what it started holds its output open (S13.3)', () =>
    withFake(async (fake) => {
      const cli = cliWith(fake, processes.readProcessTable, {
        binary: fake.wrapper(),
      });
      let signals: ReturnType<typeof recordSignals> | undefined;
      try {
        fake.script({held: {'thread status': true}});
        const result = cli.threadStatus('thread', 'session');
        // The stand-in, which the script runs as its child, and the script.
        const pid = await heldPid(fake, 'thread status');
        const script = Number(
          execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], {
            encoding: 'utf8',
          }).trim(),
        );
        process.kill(script, 'SIGKILL');
        // Gone, so node has reaped it; its result waits for its output to
        // close, which the stand-in holds open.
        await waitFor(() => !alive(script), 'the script reaped');
        signals = recordSignals();
        // Each run of `ps` adds a line to the file it is given.
        await withPs(
          'echo run >> "$PIDFILE"\nexec /bin/ps "$@"',
          async (runs) => {
            cli.close();
            assert.equal(existsSync(runs), false, 'the process table read');
          },
        );
        assert.deepEqual(signals.to(script), [], 'signalled after exit');
        assert.deepEqual(signals.to(pid), []);
        // Its result comes once the stand-in ends.
        fake.script({});
        assert.notEqual(
          await raceTimeout(result, 30_000, 'running'),
          'running',
        );
      } finally {
        signals?.restore();
        fake.script({});
        cli.close();
      }
    }));

  it('reads nothing at its time limit once it has exited, while what it started holds its output open (S13.3)', () =>
    withFake(async (fake) => {
      const tables = heldTables();
      // A limit no test reaches, told apart by its length: the test runs
      // the limit's own callback itself, once the script has been reaped.
      const limitMs = HELD_MS + 1;
      const cli = cliWith(fake, tables.reader, {
        binary: fake.wrapper(),
        timeoutMs: limitMs,
      });
      const realSetTimeout = globalThis.setTimeout;
      let atLimit: (() => void) | undefined;
      let signals: ReturnType<typeof recordSignals> | undefined;
      try {
        fake.script({held: {'thread status': true}});
        // The command's timer for its limit is set as it starts.
        globalThis.setTimeout = ((callback: () => void, ms?: number) => {
          if (ms === limitMs) atLimit = callback;
          return realSetTimeout(callback, ms);
        }) as unknown as typeof setTimeout;
        let result: ReturnType<DeltaCli['threadStatus']>;
        try {
          result = cli.threadStatus('thread', 'session');
        } finally {
          globalThis.setTimeout = realSetTimeout;
        }
        assert.ok(atLimit, 'the time limit set as the command started');
        const pid = await heldPid(fake, 'thread status');
        const script = Number(
          execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], {
            encoding: 'utf8',
          }).trim(),
        );
        process.kill(script, 'SIGKILL');
        await waitFor(() => !alive(script), 'the script reaped');
        signals = recordSignals();
        // A read would have begun by the time the limit's callback returns.
        atLimit();
        assert.equal(tables.reads, 0, 'the process table read');
        await settled();
        assert.deepEqual(signals.to(script), [], 'signalled after exit');
        assert.deepEqual(signals.to(pid), []);
        fake.script({});
        assert.notEqual(
          await raceTimeout(result, 30_000, 'running'),
          'running',
        );
      } finally {
        globalThis.setTimeout = realSetTimeout;
        signals?.restore();
        tables.release();
        fake.script({});
        cli.close();
      }
    }));
});

describe('a one-shot command run by a wrapper script', () => {
  it('has what the script started signalled when its caller stops it, when its table came in while pi was held up (S13.3, L15.19)', () =>
    withFake(async (fake) => {
      // A read whose table has come in by the time pi, held up from the
      // moment the read begins until past its limit, runs again. The table
      // is read at once; a timer set before the limit's, and so run before
      // it once both are due, queues its handing over for after the timers,
      // as output that has arrived is read, and so before anything the
      // limit queues then.
      const reader: ProcessTableReader = (done, commands) => {
        const table = execFileSync(
          'ps',
          ['-A', '-o', commands ? 'pid=,ppid=,command=' : 'pid=,ppid='],
          // A `ps` that doesn't end is killed and fails the test instead of
          // holding it.
          {
            encoding: 'utf8',
            maxBuffer: 16 * 1024 * 1024,
            timeout: 10_000,
            killSignal: 'SIGKILL',
          },
        );
        setTimeout(() => setImmediate(() => done(table)), 0);
        queueMicrotask(() =>
          holdUp(processes.LOOKUP_MS + processes.REAP_MS + 500),
        );
      };
      const cli = cliWith(fake, reader, {binary: fake.wrapper()});
      const abort = new AbortController();
      // Only signals to the stand-in's PID, which the test knows, count.
      const signals = recordSignals();
      try {
        fake.script({held: {'worktree create': true}});
        const result = cli.worktreeCreate(fake.root, undefined, {
          signal: abort.signal,
          graceMs: 30_000,
        });
        // The stand-in, which the script runs as its child, is running
        // before the stop is asked for.
        const pid = await heldPid(fake, 'worktree create');
        abort.abort();
        // Its result comes once the stand-in, which holds its output open,
        // has exited.
        const ended = await raceTimeout(
          result.then(() => true),
          10_000,
          false,
        );
        assert.deepEqual(signals.to(pid), ['SIGTERM'], 'the script alone');
        assert.ok(ended, 'its result never came');
      } finally {
        signals.restore();
        fake.script({});
        cli.close();
      }
    }));

  it('has what the script started signalled when the CLI closes, with command lines that fill more than a megabyte (S13.3, L15.19)', () =>
    withFake(async (fake) => {
      const cli = cliWith(fake, processes.readProcessTable, {
        binary: fake.wrapper(),
      });
      // Processes of the test's own whose command lines together fill
      // more than a megabyte of the process table.
      const long = 'x'.repeat(600_000);
      const fillers = [0, 1].map(() =>
        spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', long], {
          stdio: 'ignore',
        }),
      );
      // Only signals to the stand-in's PID, which the test knows, count.
      const signals = recordSignals();
      try {
        fake.script({held: {'thread status': true}});
        const result = cli.threadStatus('thread', 'session');
        const pid = await heldPid(fake, 'thread status');
        await waitFor(
          () => fillers.every((f) => f.pid !== undefined && alive(f.pid)),
          'the long command lines',
        );
        cli.close();
        assert.deepEqual(signals.to(pid), ['SIGTERM']);
        assert.equal((await raceTimeout(result, 30_000, undefined))?.ok, false);
      } finally {
        signals.restore();
        fake.script({});
        for (const f of fillers) f.kill('SIGKILL');
        cli.close();
      }
    }));
});

describe('a one-shot command its caller stops', () => {
  it('is stopped, with no error reaching pi, when the caller’s hook for the stop throws (S13.5)', () =>
    withFake(async (fake) => {
      const cli = cliWith(fake, processes.readProcessTable);
      const uncaught: unknown[] = [];
      const record = (err: unknown) => uncaught.push(err);
      process.on('uncaughtException', record);
      const abort = new AbortController();
      try {
        fake.script({held: {'worktree create': true}});
        const result = cli.worktreeCreate(fake.root, undefined, {
          signal: abort.signal,
          graceMs: 30_000,
          onStopping: () => {
            throw new Error('hook failed');
          },
        });
        const pid = await heldPid(fake, 'worktree create');
        abort.abort();
        const ended = await raceTimeout(result, 10_000, undefined);
        assert.equal(ended?.ok, false, 'still running');
        assert.equal(alive(pid), false);
        await settled();
        assert.deepEqual(uncaught, []);
      } finally {
        process.off('uncaughtException', record);
        fake.script({});
        cli.close();
      }
    }));
});

describe('a stop whose read of the process table is held', () => {
  it('sends a long-lived child its SIGKILL before it ends (S13.3)', async () => {
    const tables = heldTables();
    tables.hold = true;
    const child = await ignoringTerm(tables.reader);
    const signals = recordSignals();
    try {
      // Each signal waits for a read held until the end, and is sent to
      // the child alone once that read misses its limit.
      const sent = await raceTimeout(
        stopChild(child, 100).then(() => signals.to(child.pid)),
        30_000,
        undefined,
      );
      assert.deepEqual(sent, ['SIGTERM', 'SIGKILL']);
      assert.deepEqual(await raceTimeout(child.exited, 10_000, 'running'), {
        code: null,
        signal: 'SIGKILL',
      });
    } finally {
      signals.restore();
      tables.release();
      if (child.running()) process.kill(child.pid as number, 'SIGKILL');
    }
  });

  it('sends a worktree command file sync is stopping its SIGKILL before the stop ends, also after pi was held up (S13.3)', () =>
    withFake(async (fake) => {
      const tables = heldTables();
      const cli = cliWith(fake, tables.reader);
      const m = manager(fake, cli, FAST_TIMING);
      let signals: ReturnType<typeof recordSignals> | undefined;
      try {
        fake.script({held: {'worktree create': true}, heldIgnoreTerm: true});
        const starting = m.start('thread-1');
        const pid = await heldPid(fake, 'worktree create');
        tables.hold = true;
        signals = recordSignals();
        const recorded = signals;
        const stopped = m.stop(0).then(() => recorded.to(pid));
        await waitFor(() => tables.reads === 1, 'the read for SIGTERM');
        // SIGTERM goes once this read ends, and is ignored. pi is then held
        // up past every limit of the stop, so all are due together when it
        // runs again. A read SIGKILL begins is held throughout, and SIGKILL
        // goes to the command alone once it misses its limit.
        tables.release('', true);
        holdUp(2 * processes.LOOKUP_MS);
        const sent = await raceTimeout(stopped, 30_000, undefined);
        assert.deepEqual(sent, ['SIGTERM', 'SIGKILL']);
        // Killed: its result comes back with nothing more done.
        const result = await raceTimeout(starting, 10_000, 'running');
        assert.equal(result, undefined);
        assert.equal(alive(pid), false);
      } finally {
        signals?.restore();
        tables.release();
        fake.script({});
        await m.stop(0);
        cli.close();
      }
    }));
});

describe('reads of the process table', () => {
  it('are shared by two stops of the same child under way together', async () => {
    const tables = heldTables();
    tables.hold = true;
    const child = await ignoringTerm(tables.reader);
    const stops: Promise<void>[] = [];
    try {
      stops.push(stopChild(child, 30_000), stopChild(child, 30_000));
      const reads = tables.reads;
      // With the table read, each sends SIGTERM, which this child ignores;
      // killing it ends both stops' graces.
      tables.release();
      await settled();
      process.kill(child.pid as number, 'SIGKILL');
      await Promise.all(stops);
      assert.equal(reads, 1, 'each stop read the table');
    } finally {
      tables.release();
      if (child.running()) process.kill(child.pid as number, 'SIGKILL');
      // Both to their end, also when the test failed.
      await raceTimeout(Promise.allSettled(stops), 10_000, undefined);
    }
  });
});
