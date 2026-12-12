// What shutdown, and the readiness of a file-sync mount or a watch, do
// around a stop's read of the process table (SPEC.md S13.3). Split from
// `processes-lookup.test.ts`, whose readers and signal recording these
// tests share (`processes-lookup-helpers.ts`).

import assert from 'node:assert/strict';
import {chmodSync, existsSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import type {DeltaCli} from '../cli.ts';
import type {MountManager} from '../mount.ts';
import * as processes from '../processes.ts';
import {type LineChild, raceTimeout} from '../processes.ts';
import type {DeltaSession} from '../session.ts';
import {
  alive,
  CAPTURE_TIMING,
  FAST_TIMING,
  type FakeDelta,
  inside,
  mounted,
  privateSession,
  type RecordingHost,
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

  /** The stops the manager's time limits began that haven't ended. */
  const readyStops = (m: MountManager) =>
    (m as unknown as {readyStops: Set<Promise<void>>}).readyStops;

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
        assert.equal(
          await raceTimeout(
            second.exited.then(() => true),
            30_000,
            false,
          ),
          true,
          'the second never exited',
        );
        await waitFor(
          () => readyStops(m).size === 1,
          'the stop the second’s time limit began to end',
        );
        // A stop of the manager that waited for no more than that has
        // nothing left that isn't already settled.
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
      // and that process runs on until SIGKILL. It writes its PID once it
      // ignores SIGTERM, whole, under the name the test looks for.
      const started = path.join(fake.root, 'started.pid');
      const wrapper = path.join(fake.root, 'bin', 'delta-append-wrapper');
      writeFileSync(
        wrapper,
        [
          '#!/bin/sh',
          'if [ "$2 $3" = "thread append" ]; then',
          `  '${process.execPath}' -e "process.on('SIGTERM', () => {}); const fs = require('node:fs'); fs.writeFileSync('${started}.tmp', String(process.pid)); fs.renameSync('${started}.tmp', '${started}'); setInterval(() => {}, 1000)" </dev/null >/dev/null 2>&1 &`,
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
        // Shutdown's last wait, for reads of the process table.
        let readsAsked = false;
        const readsEnded = mounts.cli.readsEnded;
        mounts.cli.readsEnded = (withinMs) => {
          readsAsked = true;
          return readsEnded(withinMs);
        };
        let returned = false;
        shutdown = session.shutdown().then(() => {
          returned = true;
        });
        // Shutdown stops it too, which waits for that same stop.
        await Promise.race([
          shutdown,
          waitFor(() => calls.length === 2, 'shutdown stopping the mount'),
        ]);
        // Teardown stops the watch alongside the mount, after the append;
        // once those stops have ended, a shutdown that didn't wait for the
        // mount's has nothing left that isn't already settled.
        const s = inside(session);
        await Promise.all([
          s.stoppingSenders.ended(),
          s.stoppingWatches.ended(),
        ]);
        await settled();
        await settled();
        assert.equal(readsAsked, false, 'shutdown went on with the stop held');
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
      // A limit no other timer has, by which its timer is told apart.
      const readyMs = HELD_MS + 1;
      const realSetTimeout = globalThis.setTimeout;
      const realClearTimeout = globalThis.clearTimeout;
      const timers: ReturnType<typeof setTimeout>[] = [];
      let watchPid: number | undefined;
      let signals: ReturnType<typeof recordSignals> | undefined;
      let connecting: Promise<unknown> | undefined;
      let shutdown: Promise<void> | undefined;
      try {
        fake.script({watchReadyDelayMs: 600_000});
        const {session} = privateSession(fake, sessions, {
          timing: {
            ...CAPTURE_TIMING,
            watchReadyTimeoutMs: readyMs,
            shutdownFlushMs: 0,
          },
          cli,
        });
        // The watch's timer for becoming ready is set as it starts.
        globalThis.setTimeout = ((
          callback: () => void,
          ms?: number,
          ...rest: unknown[]
        ) => {
          const timer: ReturnType<typeof setTimeout> = Reflect.apply(
            realSetTimeout,
            globalThis,
            [callback, ms, ...rest],
          );
          if (ms === readyMs) timers.push(timer);
          return timer;
        }) as unknown as typeof setTimeout;
        try {
          connecting = session.connect();
          await waitFor(
            () => fake.state().pids.watch.some(alive),
            'the watch started',
          );
        } finally {
          globalThis.setTimeout = realSetTimeout;
        }
        assert.equal(timers.length, 1, 'the watch’s timer to become ready');
        watchPid = fake.state().pids.watch.find(alive) as number;
        const held = watchPid;
        signals = recordSignals((sent) => sent.pid === held);
        // Each timer shutdown clears; one cleared can't run.
        const cleared = new Set<unknown>();
        globalThis.clearTimeout = ((t?: Parameters<typeof clearTimeout>[0]) => {
          cleared.add(t);
          realClearTimeout(t);
        }) as typeof clearTimeout;
        try {
          shutdown = session.shutdown();
          await shutdown;
        } finally {
          globalThis.clearTimeout = realClearTimeout;
        }
        assert.ok(alive(held), 'the watch was stopped');
        assert.ok(cleared.has(timers[0]), 'the timer left pending');
        // Its start has given up waiting.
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
        globalThis.setTimeout = realSetTimeout;
        globalThis.clearTimeout = realClearTimeout;
        for (const timer of timers) realClearTimeout(timer);
        signals?.restore();
        fake.script({});
        if (watchPid && alive(watchPid)) process.kill(watchPid, 'SIGKILL');
        await shutdown;
        await connecting;
      }
    }));
});
