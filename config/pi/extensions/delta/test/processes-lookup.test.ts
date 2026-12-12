// What a stop does around its read of the process table (SPEC.md S13.3):
// a signal first reads the table to find what its process started (a
// wrapper script's `delta`, L15.19). These tests give the CLI a reader of
// the table that they hold open and release themselves, so that a read
// "still under way" is one the test holds, not one that happens to be slow.
// Signals are seen by recording each call that sends one, in the order made.

import assert from 'node:assert/strict';
import {ChildProcess, execFileSync, spawn} from 'node:child_process';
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
import {createDeltaCli, type DeltaCli} from '../cli.ts';
import {
  MountManager,
  type MountTiming,
  type WorktreeBinding,
} from '../mount.ts';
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
import type {DeltaSession} from '../session.ts';
import {
  alive,
  CAPTURE_TIMING,
  FAST_TIMING,
  type FakeDelta,
  inside,
  mounted,
  privateSession,
  REPO_CHECKOUT,
  type RecordingHost,
  testConfig,
  waitFor,
  withFake,
} from './helpers.ts';

/**
 * A reader of the process table that, while `hold` is set, holds each read
 * it is asked for until the test releases it; otherwise it reads the table
 * as the extension does. `reads` counts every read asked for, and
 * `underway` those not yet ended.
 */
function heldTables() {
  const held: ((table: string) => void)[] = [];
  let reads = 0;
  let ended = 0;
  const tables = {
    hold: false,
    get reads() {
      return reads;
    },
    underway: () => reads - ended,
    reader: ((done, commands) => {
      reads++;
      const end = (table: string) => {
        ended++;
        done(table);
      };
      if (tables.hold) held.push(end);
      else processes.readProcessTable(end, commands);
    }) as ProcessTableReader,
    /** Ends every read held so far with `table`; holds no more unless `hold`. */
    release(table = '', hold = false) {
      tables.hold = hold;
      for (const end of held.splice(0)) end(table);
    },
  };
  return tables;
}

/**
 * The CLI a session in the fake's checkout builds, reading with `reader`.
 * `binary` runs in place of the fake; `lookupMs` is how long a one-shot
 * command's signal waits for its read, which a test that lets a held read
 * go after a while gives as `HELD_MS`.
 */
function cliWith(
  fake: FakeDelta,
  reader: ProcessTableReader,
  options: {timeoutMs?: number; binary?: string; lookupMs?: number} = {},
): DeltaCli {
  const config = testConfig(fake);
  return createDeltaCli({
    binary: options.binary ?? config.deltaBinary,
    source: config.source,
    acknowledge: config.acknowledge,
    participateName: config.participateName,
    cwd: fake.root,
    timeoutMs: options.timeoutMs,
    processTable: reader,
    lookupMs: options.lookupMs,
  });
}

/** Longer than any test: a read held this long is let go by the test. */
const HELD_MS = 600_000;

interface Sent {
  pid: number | undefined;
  signal: string;
}

/**
 * Records every signal this process sends, to a child it started or to any
 * process by PID, as it is sent; `restore` stops recording. Checks that a
 * process exists (signal 0) aren't recorded. A signal `withheld` says so of
 * is recorded and not sent, as to a process that can't be stopped. Every
 * attempt is recorded, also one that fails, and from anything in this
 * process, the test runner and the test itself included: so the tests look
 * only at the signals to PIDs they hold, and record from after their own.
 */
function recordSignals(withheld: (sent: Sent) => boolean = () => false) {
  const sent: Sent[] = [];
  const childKill = ChildProcess.prototype.kill;
  const processKill = process.kill;
  ChildProcess.prototype.kill = function (
    this: ChildProcess,
    signal?: NodeJS.Signals | number,
  ) {
    const s = {pid: this.pid, signal: String(signal ?? 'SIGTERM')};
    sent.push(s);
    return withheld(s) ? true : childKill.call(this, signal);
  };
  process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
    if (signal === 0) return processKill.call(process, pid, signal);
    const s = {pid, signal: String(signal ?? 'SIGTERM')};
    sent.push(s);
    return withheld(s) ? true : processKill.call(process, pid, signal);
  }) as typeof process.kill;
  return {
    to: (pid: number | undefined) =>
      sent.filter((s) => s.pid === pid).map((s) => s.signal),
    restore() {
      ChildProcess.prototype.kill = childKill;
      process.kill = processKill;
    },
  };
}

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

/** Until every callback already due, and what they lead to, has run. */
const settled = () => new Promise((resolve) => setImmediate(resolve));

/** The PID of the one-shot `command` the stand-in holds, once it waits. */
async function heldPid(fake: FakeDelta, command: string): Promise<number> {
  const find = () => fake.oneshotPids().find((p) => p.command === command)?.pid;
  await waitFor(() => find() !== undefined, command);
  return find() as number;
}

/** A manager for the fake's checkout, keeping its binding in memory. */
function manager(fake: FakeDelta, cli: DeltaCli, timing: MountTiming) {
  let saved: ReturnType<WorktreeBinding['get']>;
  let candidate: string | undefined;
  return new MountManager({
    cli,
    checkout: REPO_CHECKOUT(fake.root),
    organization: undefined,
    binding: {
      get: () => saved,
      set: (binding) => {
        saved = binding;
      },
      candidate: () => candidate,
      setCandidate: (reference) => {
        candidate = reference;
      },
    },
    timing,
    onChange: () => {},
    onPid: () => {},
  });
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
      // The last row is cut short: it reads as process 4, child of 1.
      `printf '  10 1\\n  4'\nkill -9 $$`,
      async () => {
        assert.equal(await readTable(false), '');
      },
    ));

  it('ends a read only once ps has ended or been given up on, also when ps closes its output and keeps running', () =>
    withPs(
      `echo $$ > "$PIDFILE"\nprintf '  10 1\\n'\nexec >&- 2>&-\nexec /bin/sleep 30`,
      async (pidFile) => {
        const signals = recordSignals();
        let ps: number | undefined;
        let sent: string[] | undefined;
        try {
          const table = await new Promise<string>((resolve) =>
            processes.readProcessTable((t) => {
              ps = Number(readFileSync(pidFile, 'utf8'));
              sent = signals.to(ps);
              resolve(t);
            }, false),
          );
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
  it('has what the script started signalled when its caller stops it, when the table was read while pi was held up (S13.3, L15.19)', () =>
    withFake(async (fake) => {
      // The extension's reader, with pi held up from the moment the read
      // begins until past every limit of the read: `ps` ends meanwhile,
      // and its output is there to read once pi runs again.
      const reader: ProcessTableReader = (done, commands) => {
        processes.readProcessTable(done, commands);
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

/**
 * A CLI whose file-sync mounts each hold every signal asked for them until
 * the test lets that mount's signals go (`release`), once `gating` is on.
 * `asked` lists each mount a signal was asked for, in order.
 */
function gatedMounts(real: DeltaCli) {
  const gates = new Map<LineChild, () => void>();
  const held = new Map<LineChild, Promise<void>>();
  const mounts = {
    gating: false,
    children: [] as LineChild[],
    asked: [] as LineChild[],
    release(child: LineChild) {
      gates.get(child)?.();
    },
    releaseAll() {
      for (const open of gates.values()) open();
    },
    cli: {
      ...real,
      spawnMount: (reference, directory, handlers) => {
        const child = real.spawnMount(reference, directory, handlers);
        mounts.children.push(child);
        if (mounts.gating) {
          held.set(
            child,
            new Promise<void>((resolve) => gates.set(child, resolve)),
          );
        }
        return new Proxy(child, {
          get(target, key) {
            if (key === 'kill') {
              return async (signal: NodeJS.Signals = 'SIGTERM') => {
                mounts.asked.push(target);
                await held.get(target);
                await target.kill(signal);
              };
            }
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
    } as DeltaCli,
  };
  return mounts;
}

describe('a mount that never became ready', () => {
  /** The manager's timer for becoming ready, which only it otherwise sees. */
  const readyTimer = (m: MountManager) =>
    (m as unknown as {readyTimer: unknown}).readyTimer;

  it('has its timer for becoming ready cleared by its stop, also when it outlives the stop', () =>
    withFake(async (fake) => {
      // A mount that never becomes ready, and that no signal reaches: it is
      // still running when its stop ends.
      const real = cliWith(fake, processes.readProcessTable);
      let mountPid: number | undefined;
      const cli: DeltaCli = {
        ...real,
        spawnMount: (reference, directory, handlers) => {
          const child = real.spawnMount(reference, directory, handlers);
          mountPid = child.pid;
          return {
            pid: child.pid,
            alive: () => child.alive(),
            running: () => child.running(),
            startedAlive: () => child.startedAlive(),
            exited: child.exited,
            kill: async () => {},
            killNow: () => {},
            write: (data) => child.write(data),
            endInput: () => child.endInput(),
          };
        },
      };
      const m = manager(fake, cli, {
        ...FAST_TIMING,
        mountReadyTimeoutMs: 60_000,
      });
      try {
        fake.script({mountHang: true});
        await m.start('thread-1');
        await waitFor(() => mountPid !== undefined, 'the mount');
        const timer = readyTimer(m);
        assert.notEqual(timer, undefined, 'no timer to clear');
        // Each timer the stop clears; one cleared can't run.
        const cleared = new Set<unknown>();
        const clear = globalThis.clearTimeout;
        globalThis.clearTimeout = ((t?: Parameters<typeof clear>[0]) => {
          cleared.add(t);
          clear(t);
        }) as typeof clearTimeout;
        try {
          await m.stop(0);
        } finally {
          globalThis.clearTimeout = clear;
        }
        assert.ok(alive(mountPid as number), 'the mount was stopped');
        assert.ok(cleared.has(timer), 'the timer left pending');
      } finally {
        fake.script({});
        if (mountPid && alive(mountPid)) process.kill(mountPid, 'SIGKILL');
        real.close();
      }
    }));

  it('has the stop its time limit began waited for by the stop of its manager', () =>
    withFake(async (fake) => {
      // The stop its time limit begins waits for a read the test holds;
      // the mount then exits, so the manager's own stop of it has nothing
      // left to do.
      const tables = heldTables();
      const real = cliWith(fake, tables.reader);
      let mount: LineChild | undefined;
      const ended: string[] = [];
      const cli: DeltaCli = {
        ...real,
        spawnMount: (reference, directory, handlers) => {
          const child = real.spawnMount(reference, directory, handlers);
          mount = child;
          return new Proxy(child, {
            get(target, key) {
              if (key === 'kill') {
                return (signal: NodeJS.Signals = 'SIGTERM') =>
                  target.kill(signal).then(() => {
                    ended.push(signal);
                  });
              }
              const value = Reflect.get(target, key, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        },
      };
      // No second try: it would start another mount.
      const m = manager(fake, cli, {
        ...FAST_TIMING,
        mountReadyTimeoutMs: 50,
        retryBaseMs: 600_000,
        retryMaxMs: 600_000,
      });
      let stopped: Promise<string[]> | undefined;
      try {
        fake.script({mountHang: true});
        tables.hold = true;
        await m.start('thread-1');
        await waitFor(() => tables.reads === 1, 'the time limit’s stop');
        const child = mount as LineChild;
        process.kill(child.pid as number, 'SIGKILL');
        await waitFor(() => !child.alive(), 'the mount’s exit handled');
        stopped = m.stop(0).then(() => [...ended]);
        // Everything the stop does without waiting for that read has run.
        await settled();
        tables.release();
        assert.deepEqual(await raceTimeout(stopped, 30_000, undefined), [
          'SIGTERM',
        ]);
      } finally {
        tables.release();
        fake.script({});
        await raceTimeout(
          Promise.allSettled([stopped, m.stop(0)]),
          30_000,
          undefined,
        );
        real.close();
      }
    }));

  it('has every stop its time limit began waited for by the stop of its manager, also when another mount was started meanwhile', () =>
    withFake(async (fake) => {
      // Each mount that misses its time limit is stopped by a stop whose
      // signals the test holds; the first is killed by the test, so the
      // manager starts another.
      const real = cliWith(fake, processes.readProcessTable);
      const mounts = gatedMounts(real);
      mounts.gating = true;
      const m = manager(fake, mounts.cli, {
        ...FAST_TIMING,
        mountReadyTimeoutMs: 50,
      });
      let stopped: Promise<void> | undefined;
      try {
        fake.script({mountHang: true});
        await m.start('thread-1');
        await waitFor(() => mounts.asked.length === 1, 'the first’s stop');
        const [first] = mounts.children as [LineChild];
        process.kill(first.pid as number, 'SIGKILL');
        await waitFor(() => mounts.asked.length === 2, 'the second’s stop');
        const second = mounts.children[1] as LineChild;
        let ended = false;
        stopped = m.stop(0).then(() => {
          ended = true;
        });
        // The second's stops end with it; the first's is still held.
        mounts.release(second);
        await raceTimeout(second.exited, 30_000, undefined);
        await settled();
        await settled();
        assert.equal(ended, false, 'the stop ended before the first’s');
        mounts.release(first);
        await raceTimeout(stopped, 30_000, undefined);
        assert.equal(ended, true, 'the stop still waiting');
      } finally {
        mounts.releaseAll();
        fake.script({});
        await Promise.allSettled([stopped, m.stop(0)]);
        real.close();
      }
    }));
});

describe('shutdown', () => {
  /** The run settles with a pause asked for, so the pause takes effect. */
  function pause(session: DeltaSession, host: RecordingHost): void {
    assert.equal(session.pause().ok, true);
    host.idle = true;
    session.onAgentSettled({aborted: false});
  }

  /**
   * Sends the append a record it holds, so that the end of its input
   * doesn't end it.
   */
  async function heldRecord(
    fake: FakeDelta,
    session: DeltaSession,
    switches: Parameters<FakeDelta['script']>[0] = {},
  ) {
    const s = inside(session);
    const before = s.store.state.sentThrough as number;
    // With the test's other switches, which an append started late reads.
    fake.script({...switches, receiptsHeld: true});
    session.onMessageEnd({role: 'user', content: 'held'});
    await waitFor(
      () => s.store.state.sentThrough > before,
      'the record handed to the append',
    );
  }

  it('stops a thread append again by joining the read under way, and returns once no read is (S13.3)', () =>
    withFake(async (fake, sessions) => {
      const tables = heldTables();
      const real = cliWith(fake, tables.reader);
      // Shutdown's wait for the reads is seen to begin; the test then lets
      // go of the read it holds. That wait has no deadline of its own here,
      // so it ends because the read was let go, however slow the test.
      let draining = false;
      const cli: DeltaCli = {
        ...real,
        readsEnded: () => {
          draining = true;
          return real.readsEnded(HELD_MS);
        },
      };
      let appendPid: number | undefined;
      let withholding = true;
      const signals = recordSignals(
        (sent) => withholding && sent.pid === appendPid,
      );
      let shutdown: Promise<void> | undefined;
      try {
        // The append ignores SIGTERM from its start.
        fake.script({appendIgnoreTerm: true});
        const {session, host} = await mounted(fake, sessions, {
          timing: {...CAPTURE_TIMING, shutdownFlushMs: 0, pauseDrainMs: 50},
          cli,
        });
        const s = inside(session);
        const sender = s.sender;
        appendPid = sender.pid as number;
        await heldRecord(fake, session, {appendIgnoreTerm: true});
        // From the pause's stop of the append on, every read is held; and
        // until shutdown stops it again no signal reaches it, so it is
        // still running then however long that takes.
        let base: number | undefined;
        const stop = sender.stop.bind(sender);
        sender.stop = (graceMs?: number) => {
          tables.hold = true;
          base = tables.reads;
          return stop(graceMs);
        };
        let readsAtSecondStop: number | undefined;
        const stopAtOnce = sender.stopAtOnce.bind(sender);
        sender.stopAtOnce = (graceMs?: number) => {
          withholding = false;
          const stopping = stopAtOnce(graceMs);
          readsAtSecondStop = tables.reads;
          return stopping;
        };
        pause(session, host);
        await waitFor(
          () => base !== undefined && tables.reads === base + 1,
          'the pause’s stop of the append reading the process table',
        );
        let underway: number | undefined;
        shutdown = session.shutdown().then(() => {
          underway = tables.underway();
        });
        // Each signal waits the limit for the read held throughout, and
        // the append is gone before shutdown waits for the reads.
        await waitFor(() => draining, 'shutdown waiting for the reads');
        assert.equal(alive(appendPid), false, 'the append outlived its stop');
        tables.release();
        const returned = await raceTimeout(
          shutdown.then(() => true),
          30_000,
          false,
        );
        assert.ok(returned, 'shutdown still waiting');
        assert.equal(
          readsAtSecondStop,
          (base as number) + 1,
          'a read of its own',
        );
        assert.equal(underway, 0, 'a read under way after shutdown');
      } finally {
        signals.restore();
        tables.release();
        fake.script({});
        if (appendPid && alive(appendPid)) process.kill(appendPid, 'SIGKILL');
        await shutdown;
      }
    }));

  it('waits for a stop another step began, so what a wrapper script started gets that stop’s SIGKILL before it returns (S13.3)', () =>
    withFake(async (fake, sessions) => {
      // A `thread append` run by a wrapper script that has also started a
      // process of its own, which ignores SIGTERM and doesn't hold the
      // wrapper's output open: a SIGTERM ends the wrapper and the append,
      // and that process runs on until SIGKILL.
      const started = path.join(fake.root, 'started.pid');
      const wrapper = path.join(fake.root, 'bin', 'delta-append-wrapper');
      writeFileSync(
        wrapper,
        [
          '#!/bin/sh',
          'if [ "$2 $3" = "thread append" ]; then',
          `  '${process.execPath}' -e "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)" </dev/null >/dev/null 2>&1 &`,
          `  echo $! > '${started}'`,
          `  '${fake.binary}' "$@"`,
          '  exit $?',
          'fi',
          `exec '${fake.binary}' "$@"`,
          '',
        ].join('\n'),
      );
      chmodSync(wrapper, 0o755);
      const tables = heldTables();
      const cli = cliWith(fake, tables.reader, {binary: wrapper});
      let startedPid: number | undefined;
      let earlier: Promise<void> | undefined;
      let shutdown: Promise<void> | undefined;
      try {
        const {session, host} = await mounted(fake, sessions, {
          timing: {
            ...CAPTURE_TIMING,
            killGraceMs: 200,
            shutdownFlushMs: 0,
            pauseDrainMs: 50,
          },
          cli,
        });
        const sender = inside(session).sender;
        const wrapperPid = sender.pid as number;
        await waitFor(() => existsSync(started), 'the wrapper’s own process');
        startedPid = Number(readFileSync(started, 'utf8'));
        await heldRecord(fake, session);
        // The pause's stop of the append gets a grace longer than
        // shutdown waits for the step under way: it is still waiting for
        // what the wrapper started to exit, with no read under way, once
        // shutdown has stopped everything else.
        const stop = sender.stop.bind(sender);
        sender.stop = () => {
          earlier = stop(3000);
          return earlier;
        };
        pause(session, host);
        await waitFor(
          () => earlier !== undefined && !alive(wrapperPid),
          'the pause’s stop ending the wrapper',
        );
        assert.ok(alive(startedPid), 'the SIGKILL sent already');
        let left: boolean | undefined;
        let underway: number | undefined;
        shutdown = session.shutdown().then(() => {
          left = alive(startedPid as number);
          underway = tables.underway();
        });
        const returned = await raceTimeout(
          shutdown.then(() => true),
          30_000,
          false,
        );
        assert.ok(returned, 'shutdown still waiting');
        assert.equal(left, false, 'what the wrapper started outlived shutdown');
        assert.equal(underway, 0, 'a read under way after shutdown');
      } finally {
        tables.release();
        fake.script({});
        if (startedPid && alive(startedPid)) {
          process.kill(startedPid, 'SIGKILL');
        }
        await Promise.allSettled([earlier, shutdown]);
      }
    }));

  it('waits for the stop of a mount let go of to be started again, while that stop waits for one its time limit began (S13.3)', () =>
    withFake(async (fake, sessions) => {
      const real = cliWith(fake, processes.readProcessTable);
      const mounts = gatedMounts(real);
      let shutdown: Promise<void> | undefined;
      try {
        // A second failure of the mount fails it, and the session lets go
        // of it to start it again.
        const {session} = await mounted(fake, sessions, {
          timing: {
            ...CAPTURE_TIMING,
            shutdownFlushMs: 0,
            mountReadyTimeoutMs: 2000,
            maxConsecutiveFailures: 1,
          },
          cli: mounts.cli,
        });
        const m = inside(session).mount as MountManager;
        const calls: unknown[] = [];
        const stop = m.stop.bind(m);
        m.stop = (waitMs?: number) => {
          calls.push(waitMs);
          return stop(waitMs);
        };
        // The next mount never becomes ready, and the stop its time limit
        // begins holds its signals until the test lets them go.
        fake.script({mountHang: true});
        mounts.gating = true;
        process.kill(mounts.children[0]?.pid as number, 'SIGKILL');
        await waitFor(() => mounts.asked.length === 1, 'the time limit’s stop');
        const second = mounts.children[1] as LineChild;
        process.kill(second.pid as number, 'SIGKILL');
        await waitFor(() => calls.length === 1, 'the restart stopping it');
        let returned = false;
        shutdown = session.shutdown().then(() => {
          returned = true;
        });
        // Shutdown stops it too, which waits for that same stop.
        await Promise.race([
          shutdown,
          waitFor(() => calls.length === 2, 'shutdown stopping the mount'),
        ]);
        assert.equal(returned, false, 'shutdown returned with the stop held');
        mounts.release(second);
        await shutdown;
      } finally {
        mounts.releaseAll();
        fake.script({});
        await shutdown;
      }
    }));

  it('ends a watch’s wait to become ready when it stops the watch, also when what the watch started holds its output open', () =>
    withFake(async (fake, sessions) => {
      // The watch is a wrapper script's child: no signal reaches it, so it
      // keeps the script's output open after the script has ended.
      const cli = cliWith(fake, processes.readProcessTable, {
        binary: fake.wrapper(),
      });
      let watchPid: number | undefined;
      let signals: ReturnType<typeof recordSignals> | undefined;
      let connecting: Promise<unknown> | undefined;
      let shutdown: Promise<void> | undefined;
      try {
        fake.script({watchReadyDelayMs: 600_000});
        const {session} = privateSession(fake, sessions, {
          timing: {
            ...CAPTURE_TIMING,
            watchReadyTimeoutMs: 600_000,
            shutdownFlushMs: 0,
          },
          cli,
        });
        connecting = session.connect();
        await waitFor(
          () => fake.state().pids.watch.some(alive),
          'the watch started',
        );
        watchPid = fake.state().pids.watch.find(alive) as number;
        const held = watchPid;
        signals = recordSignals((sent) => sent.pid === held);
        shutdown = session.shutdown();
        await shutdown;
        assert.ok(alive(held), 'the watch was stopped');
        // Its start has given up waiting, so its timer is cleared.
        assert.equal(
          await raceTimeout(
            connecting.then(() => 'ended'),
            10_000,
            'waiting',
          ),
          'ended',
          'the watch still waiting to become ready',
        );
      } finally {
        signals?.restore();
        fake.script({});
        if (watchPid && alive(watchPid)) process.kill(watchPid, 'SIGKILL');
        await shutdown;
        await connecting;
      }
    }));
});
