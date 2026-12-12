// Helpers shared by the tests of what a stop does around its read of the
// process table (`processes-lookup.test.ts`) and of what shutdown and the
// readiness of a mount or watch do around it (`processes-shutdown.test.ts`).

import {ChildProcess} from 'node:child_process';
import {createDeltaCli, type DeltaCli} from '../cli.ts';
import {
  MountManager,
  type MountTiming,
  type WorktreeBinding,
} from '../mount.ts';
import type {ProcessTableReader} from '../processes.ts';
// `readProcessTable` is read through the module object, so that this file
// still loads where `processes.ts` lacks it, and each test that needs it
// fails on its own.
import * as processes from '../processes.ts';
import {type FakeDelta, REPO_CHECKOUT, testConfig} from './helpers.ts';

/**
 * A reader of the process table that, while `hold` is set, holds each read
 * it is asked for until the test releases it; otherwise it reads the table
 * as the extension does. `reads` counts every read asked for, and
 * `underway` those not yet ended.
 */
export function heldTables() {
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
export function cliWith(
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
export const HELD_MS = 600_000;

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
export function recordSignals(withheld: (sent: Sent) => boolean = () => false) {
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

/** Until every callback already due, and what they lead to, has run. */
export const settled = () => new Promise((resolve) => setImmediate(resolve));

/** A manager for the fake's checkout, keeping its binding in memory. */
export function manager(fake: FakeDelta, cli: DeltaCli, timing: MountTiming) {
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
