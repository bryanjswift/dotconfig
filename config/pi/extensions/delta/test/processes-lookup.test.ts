// What a stop does around its read of the process table (SPEC.md S13.3):
// a signal first reads the table to find what its process started (a
// wrapper script's `delta`, L15.19). These tests give the CLI a reader of
// the table that they hold open and release themselves, so that a read
// "still under way" is one the test holds, not one that happens to be slow.
// Signals are seen by recording each call that sends one, in the order made.

import assert from 'node:assert/strict';
import {ChildProcess, spawn} from 'node:child_process';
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
import {
  alive,
  FAST_TIMING,
  type FakeDelta,
  REPO_CHECKOUT,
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
    reader: ((done) => {
      reads++;
      const end = (table: string) => {
        ended++;
        done(table);
      };
      if (tables.hold) held.push(end);
      else processes.readProcessTable(end);
    }) as ProcessTableReader,
    /** Ends every read held so far with `table`; holds no more unless `hold`. */
    release(table = '', hold = false) {
      tables.hold = hold;
      for (const end of held.splice(0)) end(table);
    },
  };
  return tables;
}

/** The CLI a session in the fake's checkout builds, reading with `reader`. */
function cliWith(
  fake: FakeDelta,
  reader: ProcessTableReader,
  timeoutMs?: number,
): DeltaCli {
  const config = testConfig(fake);
  return createDeltaCli({
    binary: config.deltaBinary,
    source: config.source,
    acknowledge: config.acknowledge,
    participateName: config.participateName,
    cwd: fake.root,
    timeoutMs,
    processTable: reader,
  });
}

interface Sent {
  pid: number | undefined;
  signal: string;
}

/**
 * Records every signal this process sends, to a child it started or to any
 * process by PID, as it is sent; `restore` stops recording. Checks that a
 * process exists (signal 0) aren't recorded.
 */
function recordSignals() {
  const sent: Sent[] = [];
  const childKill = ChildProcess.prototype.kill;
  const processKill = process.kill;
  ChildProcess.prototype.kill = function (
    this: ChildProcess,
    signal?: NodeJS.Signals | number,
  ) {
    sent.push({pid: this.pid, signal: String(signal ?? 'SIGTERM')});
    return childKill.call(this, signal);
  };
  process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
    if (signal !== 0) sent.push({pid, signal: String(signal ?? 'SIGTERM')});
    return processKill.call(process, pid, signal);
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

describe('a one-shot command that exits while the process table is read', () => {
  it('has nothing found under its PID signalled, at its time limit (S13.3)', () =>
    withFake(async (fake) => {
      const tables = heldTables();
      const cli = cliWith(fake, tables.reader, 200);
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
      const cli = cliWith(fake, tables.reader);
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
        // runs again; the read for SIGKILL is held throughout.
        tables.release('', true);
        holdUp(2 * processes.LOOKUP_MS);
        const sent = await raceTimeout(stopped, 30_000, undefined);
        assert.deepEqual(sent, ['SIGTERM', 'SIGKILL']);
        assert.equal(tables.reads, 2);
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
