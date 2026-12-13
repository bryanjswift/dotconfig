// The `delta` processes a session starts (SPEC.md section 13.3): none
// outlives it, those a killed pi left are stopped by the next one, and only
// processes this extension started are ever stopped. A `deltaBinary` may be a
// wrapper script that runs `delta` as its child rather than replacing itself
// with it, so each is stopped with whatever it started.

import assert from 'node:assert/strict';
import {type ChildProcess, execFileSync, spawn} from 'node:child_process';
import {existsSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import {EditCapture} from '../capture.ts';
import {createDeltaCli} from '../cli.ts';
import {isDeltaChild, type ProcessOps, stopOrphans} from '../housekeeping.ts';
import {raceTimeout} from '../processes.ts';
import {type DeltaSession, realProcessOps} from '../session.ts';
import type {ChildRecord} from '../store.ts';
import {
  type Ctx,
  context,
  gitCheckout,
  type Loaded,
  load,
  run,
  statusShows,
  withAgentDir,
} from './entry-point.ts';
import {
  alive,
  CAPTURE_TIMING,
  call,
  captured,
  connected,
  drained,
  FAST_TIMING,
  type FakeDelta,
  inside,
  mounted,
  newSession,
  privateSession,
  REPO_CHECKOUT,
  type RecordingHost,
  simpleRun,
  sleep,
  stateFile,
  text,
  waitFor,
  withFake,
} from './helpers.ts';
import {events, signalledCli} from './mount-signals.ts';

const NO_PS = (() => {
  try {
    execFileSync('ps', ['-o', 'command=', '-p', String(process.pid)], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return false;
  } catch {
    return 'ps cannot run here';
  }
})();

describe('shutdown and the next start', () => {
  it('stops children, releases the lock and records no children (S13.3)', async () => {
    await withFake(async (fake) => {
      const {session, host} = privateSession(fake, []);
      simpleRun(session, host, 'x', 'y');
      await waitFor(
        () => session.status().mount.state === 'mounted',
        'mounted',
      );
      const pids = [...fake.state().pids.watch, ...fake.state().pids.mount];
      await session.shutdown();
      await sleep(100);
      for (const pid of pids) {
        assert.throws(() => process.kill(pid, 0), `child ${pid} still alive`);
      }
      assert.equal(
        existsSync(path.join(fake.stateDir, 'session-1.lock')),
        false,
      );
      assert.deepEqual(
        (stateFile(fake).owner as {children: unknown[]}).children,
        [],
      );
      assert.equal(host.statuses.at(-1), undefined);
      // Late calls after shutdown are harmless.
      session.onAgentStart();
      assert.deepEqual(
        readdirSync(fake.stateDir).filter((f) => f.endsWith('.tmp')),
        [],
      );
    });
  });

  it('kills a dead session’s leftover watch at the next start (S13.3)', {
    skip: NO_PS,
  }, async () => {
    await withFake(async (fake, sessions) => {
      // Looks like `delta --json thread watch T` to ps.
      const child = spawn(
        process.execPath,
        [
          '-e',
          'setTimeout(()=>{}, 30000)',
          '--',
          '--json',
          'thread',
          'watch',
          'T',
        ],
        {stdio: 'ignore', argv0: 'delta'},
      );
      const exited = new Promise((r) => child.on('exit', r));
      try {
        const old = newSession(fake, {sessionId: 'old', pid: 3_999_990});
        await waitFor(() => old.session.status().mode !== undefined, 'init');
        await old.session.shutdown();
        const statePath = path.join(fake.stateDir, 'old.json');
        const state = JSON.parse(readFileSync(statePath, 'utf8'));
        state.owner = {
          pid: 3_999_990,
          children: [{pid: child.pid, kind: 'watch', target: 'T'}],
        };
        writeFileSync(statePath, JSON.stringify(state));
        privateSession(fake, sessions, {sessionId: 'new'});
        await Promise.race([exited, sleep(3000)]);
        assert.equal(child.signalCode, 'SIGTERM');
        await waitFor(
          () =>
            (JSON.parse(readFileSync(statePath, 'utf8')).owner?.children ?? [])
              .length === 0,
          'old state cleaned',
        );
      } finally {
        child.kill('SIGKILL');
      }
    });
  });
});

describe('nothing carries on after shutdown', () => {
  it('no write after shutdown from a slow worktree create', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({delays: {'worktree create': 1500}});
      const a = newSession(fake, {
        checkout: {root: fake.root, hasRemote: true, mountable: true},
        pid: 3_999_980,
      });
      simpleRun(a.session, a.host, 'x', 'y');
      await waitFor(
        () =>
          fake
            .calls()
            .some((c) => c.includes('create') && c.includes('worktree')),
        'create started',
      );
      await a.session.shutdown();
      const b = privateSession(fake, sessions);
      assert.equal(b.session.pause().ok, true);
      await sleep(400);
      assert.equal(stateFile(fake).paused, true);
      await sleep(1600);
      assert.equal(stateFile(fake).paused, true, 'old controller wrote state');
    });
  });
});

describe('the processes a session starts', () => {
  it('records a watch PID before it is ready (S13.3)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({watchReadyDelayMs: 1500});
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'a', 'b');
      await waitFor(() => {
        const owner = stateFile(fake).owner as
          | {children: {kind: string}[]}
          | undefined;
        return !!owner?.children.some((c) => c.kind === 'watch');
      }, 'watch recorded');
      assert.equal(session.status().connection, 'connecting');
    });
  });

  it('kills a slow one-shot command at shutdown (S13.3)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({delays: {'thread create': 5000}});
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, shutdownFlushMs: 300},
      });
      simpleRun(session, host, 'a', 'b');
      await waitFor(
        () => fake.oneshotPids().some((p) => p.command === 'thread create'),
        'create running',
      );
      const pid =
        fake.oneshotPids().find((p) => p.command === 'thread create')?.pid ?? 0;
      const started = Date.now();
      await session.shutdown();
      assert.ok(Date.now() - started < 2500, 'bounded');
      await waitFor(() => !alive(pid), 'create killed', 2000);
    });
  });
});

describe('a thread append left by a killed pi', () => {
  it('is recorded among the session’s children (S13.3)', async () => {
    await withFake(async (fake, sessions) => {
      const {session} = privateSession(fake, sessions);
      await connected(session);
      const pid = inside(session).sender.pid as number;
      await waitFor(
        () =>
          (
            (stateFile(fake).owner as {children: {pid: number; kind: string}[]})
              ?.children ?? []
          ).some((c) => c.pid === pid && c.kind === 'append'),
        'the append child recorded',
      );
    });
  });

  it('is recognised by its command line (S13.3)', () => {
    const child = {pid: 1, kind: 'append', target: 'thread-1'} as const;
    assert.ok(
      isDeltaChild(
        '/bin/delta --json thread append --source pi --external-id s --acknowledge server thread-1',
        '/bin/delta',
        child as never,
      ),
    );
    assert.ok(
      !isDeltaChild(
        '/bin/delta --json thread watch thread-1 --source pi',
        '/bin/delta',
        child as never,
      ),
    );
  });

  it('is stopped before the session connects again (S13.3)', async () => {
    await withFake(async (fake, sessions) => {
      const a = newSession(fake, {
        checkout: REPO_CHECKOUT(fake.root),
        pid: 3_999_990,
      });
      await connected(a.session);
      await a.session.shutdown();
      // The state an earlier process left: its append child still running.
      const statePath = path.join(fake.stateDir, 'session-1.json');
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      state.owner = {
        pid: 3_999_990,
        children: [{pid: 4_000_001, kind: 'append', target: state.threadId}],
      };
      writeFileSync(statePath, JSON.stringify(state));
      const alive = new Set([4_000_001]);
      let callsAtKill = -1;
      const ops: ProcessOps = {
        isAlive: (pid) => alive.has(pid) || realProcessOps.isAlive(pid),
        startTime: realProcessOps.startTime,
        commandLine: async (pid) => {
          if (pid !== 4_000_001) return realProcessOps.commandLine(pid);
          await sleep(300);
          return `${fake.binary} --json thread append --source pi --external-id session-1 --acknowledge server ${state.threadId}`;
        },
        kill: (pid, signal) => {
          if (pid !== 4_000_001) return realProcessOps.kill(pid, signal);
          callsAtKill = fake.calls().length;
          alive.delete(pid);
        },
      };
      const {session} = privateSession(fake, sessions, {processOps: ops});
      simpleRun(session, recordingHostOf(session), 'q', 'a');
      await drained(session);
      assert.ok(callsAtKill >= 0, 'the orphan was stopped');
      const before = fake.calls().slice(0, callsAtKill);
      const after = fake.calls();
      const firstWatch = after.findIndex((c) => c.includes('watch'));
      const watchesBefore = before.filter((c) => c.includes('watch')).length;
      // One watch from the earlier process, none yet from this one.
      assert.equal(watchesBefore, 1, JSON.stringify(after));
      assert.ok(firstWatch >= 0);
    });
  });
});

function recordingHostOf(session: DeltaSession): RecordingHost {
  return inside(session).host;
}

/** The fake's own long-lived processes (the wrappers' children). */
function fakePids(fake: FakeDelta): number[] {
  const {pids} = fake.state();
  return [...pids.watch, ...pids.append, ...pids.mount].filter(alive);
}

describe('a deltaBinary that is a wrapper script', () => {
  it('has what it started stopped when the session shuts down (S13.3)', () =>
    withFake(async (fake, sessions) => {
      const deltaBinary = fake.wrapper();
      const {session, host} = privateSession(fake, sessions, {
        config: {deltaBinary},
      });
      simpleRun(session, host, 'a question', 'an answer');
      await waitFor(
        () =>
          session.status().connection === 'connected' &&
          session.status().queued === 0 &&
          session.status().mount.state === 'mounted',
        'synced',
      );
      const started = fakePids(fake);
      assert.ok(started.length >= 3, JSON.stringify(fake.state().pids));
      await session.shutdown();
      await waitFor(
        () => started.every((pid) => !alive(pid)),
        `every delta process stopped (${started.filter(alive)} left)`,
        3000,
      );
    }));

  it('has what it started stopped by the next pi after pi was killed (S13.3)', () =>
    withFake(async (fake, sessions) => {
      const deltaBinary = fake.wrapper();
      const a = newSession(fake, {
        checkout: REPO_CHECKOUT(fake.root),
        pid: 3_999_970,
        config: {deltaBinary},
      });
      simpleRun(a.session, a.host, 'a question', 'an answer');
      await waitFor(
        () =>
          a.session.status().connection === 'connected' &&
          a.session.status().queued === 0,
        'synced',
      );
      await a.session.shutdown();
      // What a killed pi leaves: its watch, run by the wrapper, still
      // running, and recorded as its child.
      const statePath = path.join(fake.stateDir, 'session-1.json');
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      const wrapper: ChildProcess = spawn(
        deltaBinary,
        [
          '--json',
          'thread',
          'watch',
          state.threadId,
          '--source',
          'pi',
          '--external-id',
          'session-1',
        ],
        {stdio: 'ignore'},
      );
      try {
        await waitFor(() => fakePids(fake).length === 1, 'the watch started');
        const [inner] = fakePids(fake) as [number];
        assert.notEqual(inner, wrapper.pid, 'the wrapper runs it as a child');
        state.owner = {
          pid: 3_999_970,
          children: [{pid: wrapper.pid, kind: 'watch', target: state.threadId}],
        };
        writeFileSync(statePath, JSON.stringify(state));

        privateSession(fake, sessions, {config: {deltaBinary}});
        await waitFor(
          () => !alive(inner) && !alive(wrapper.pid as number),
          'the wrapper and its delta stopped',
          4000,
        );
      } finally {
        wrapper.kill('SIGKILL');
      }
    }));
});

describe('a recorded delta child run by a shell', () => {
  const bin = '/opt/delta/bin/delta';
  const child: ChildRecord = {pid: 1, kind: 'watch', target: 'T-1'};
  const args = '--json thread watch T-1 --source pi';

  it('is recognised (S13.3, L15.19)', () => {
    for (const command of [
      `/bin/sh ${bin} ${args}`,
      `sh ${bin} ${args}`,
      `/bin/bash ${bin} ${args}`,
      `bash -e ${bin} ${args}`,
      `/bin/zsh ${bin} ${args}`,
      `/bin/dash -eu ${bin} ${args}`,
    ]) {
      assert.ok(isDeltaChild(command, bin, child), command);
    }
    assert.ok(
      isDeltaChild(`/bin/sh /usr/local/bin/delta ${args}`, 'delta', child),
    );
  });

  it('is not confused with something else (S13.3, L15.19)', () => {
    for (const command of [
      // A command string, not a script: not how pi starts it.
      `/bin/sh -c ${bin} ${args}`,
      `sh -c "${bin} ${args}"`,
      // Another script, or another interpreter.
      `/bin/sh /opt/other/delta ${args}`,
      `/bin/sh ${bin}-old ${args}`,
      `python3 ${bin} ${args}`,
      `/usr/bin/vim ${bin} ${args}`,
      // Not the recorded child.
      `/bin/sh ${bin} --json thread watch T-2 --source pi`,
      `/bin/sh ${bin} --json thread append T-1`,
      `/bin/sh ${bin}`,
      '/bin/sh',
    ]) {
      assert.ok(!isDeltaChild(command, bin, child), command);
    }
  });
});

describe('stopping what an orphan started', () => {
  const bin = '/opt/delta/bin/delta';
  const args = '--json thread watch T-1 --source pi';
  const leader: ChildRecord = {pid: 10, kind: 'watch', target: 'T-1'};

  it('kills it only while it is the process that was found (S13.3)', async () => {
    const signals: string[] = [];
    // The wrapper stops at once; what it started ignores SIGTERM, and 11's
    // PID is meanwhile another program's.
    const alive = new Set([10, 11, 12]);
    const ops: ProcessOps = {
      isAlive: (pid) => alive.has(pid),
      startTime: () => undefined,
      commandLine: async (pid) =>
        pid === 10
          ? `/bin/sh ${bin} ${args}`
          : pid === 11
            ? 'vim notes.txt'
            : `/real/delta ${args}`,
      descendants: async () => [
        {pid: 11, command: `/real/delta ${args}`},
        {pid: 12, command: `/real/delta ${args}`},
      ],
      kill: (pid, signal) => {
        signals.push(`${pid} ${signal}`);
        if (pid === 10) alive.delete(10);
      },
    };
    const {killed, gone} = await stopOrphans([leader], 1, bin, ops);
    assert.deepEqual(killed, [10]);
    assert.ok(gone.has(10));
    assert.deepEqual(signals, [
      '10 SIGTERM',
      '11 SIGTERM',
      '12 SIGTERM',
      '12 SIGKILL',
    ]);
  });

  it('lists nothing for a process that is not the recorded child (S13.3)', async () => {
    let listed = false;
    const signals: string[] = [];
    const ops: ProcessOps = {
      isAlive: () => true,
      startTime: () => undefined,
      commandLine: async () => `/bin/sh /opt/other/delta ${args}`,
      descendants: async () => {
        listed = true;
        return [{pid: 11, command: 'x'}];
      },
      kill: (pid, signal) => {
        signals.push(`${pid} ${signal}`);
      },
    };
    const {killed} = await stopOrphans([leader], 1, bin, ops);
    assert.deepEqual(killed, []);
    assert.equal(listed, false);
    assert.deepEqual(signals, []);
  });
});

describe('one-shot commands of a wrapper script', () => {
  /**
   * A wrapper that runs a child instead of replacing itself with it. The
   * child writes its pid to `started`, and `finished` 1.2 s later unless it
   * is killed first.
   */
  function wrapper(fake: FakeDelta, command: string) {
    const script = path.join(fake.root, 'wrapper.sh');
    const child = path.join(fake.root, 'child.cjs');
    const started = path.join(fake.root, 'started');
    const finished = path.join(fake.root, 'finished');
    writeFileSync(
      child,
      `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(started)}, String(process.pid));
setTimeout(() => fs.writeFileSync(${JSON.stringify(finished)}, 'done'), 1200);
`,
    );
    writeFileSync(
      script,
      `#!/bin/sh
case " $* " in
  *" ${command} "*) '${process.execPath}' '${child}' ;;
esac
exit 0
`,
      {mode: 0o700},
    );
    const cli = createDeltaCli({
      binary: script,
      source: 'pi',
      acknowledge: 'server',
      participateName: 'pi',
      cwd: fake.root,
    });
    const childPid = () =>
      existsSync(started) ? Number(readFileSync(started, 'utf8')) : undefined;
    const cleanup = () => {
      cli.close();
      const pid = childPid();
      if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    };
    return {cli, started, finished, childPid, cleanup};
  }

  /**
   * About how long `holdTimers` holds a timer while `ready()` stays false.
   * A child that takes longer than that to start can fail the test.
   */
  const HOLD_MS = 120_000;

  /**
   * Until the function it returns is called, a timer set for `ms` runs its
   * callback once it is due and either `ready()` is true or `HOLD_MS` has
   * passed since it was set, checking every 5 ms after it is due; clearing
   * it before then stops it. Other timers are left as they are.
   */
  function holdTimers(ms: number, ready: () => boolean): () => void {
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    const cleared = new WeakSet<object>();
    const set = (
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (delay !== ms) return realSet(callback, delay, ...args);
      const until = Date.now() + HOLD_MS;
      const handle = realSet(function due() {
        if (cleared.has(handle)) return;
        if (ready() || Date.now() >= until) callback(...args);
        else realSet(due, 5);
      }, delay);
      return handle;
    };
    globalThis.setTimeout = set as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((handle) => {
      if (handle && typeof handle === 'object') cleared.add(handle);
      realClear(handle);
    }) as typeof clearTimeout;
    return () => {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
    };
  }

  it('leaves no child of it running after a capture start times out (S13.3)', () =>
    withFake(async (fake) => {
      const w = wrapper(fake, 'start');
      // The extension's code is unchanged; the test decides when the timers
      // of its 300 ms limits may run: once they are due and the child has
      // written its process id, which waits for `sh` and Node to start the
      // child. After about `HOLD_MS` they run anyway, so that a child that
      // never starts ends the test and doesn't hang it.
      const release = holdTimers(300, () => (w.childPid() ?? 0) > 0);
      try {
        const capture = new EditCapture({
          cli: w.cli,
          enabled: true,
          ownerPid: process.pid,
          timing: {
            captureStartTimeoutMs: 300,
            captureStopTimeoutMs: 300,
            captureMaxFailures: 3,
          },
          target: () => ({threadId: 'thread', externalId: 'session'}),
          onTurnedOff: () => {},
          onStopOwed: () => {},
          now: Date.now,
        });
        await capture.start('untouched', 'write');
        await capture.close();
        assert.ok(existsSync(w.started), 'the child ran');
        await waitFor(() => !alive(w.childPid() as number), 'the child killed');
        // Gone, so it can't write `finished` later.
        assert.ok(!existsSync(w.finished), 'the child went on running');
      } finally {
        release();
        w.cleanup();
      }
    }));

  it('leaves no child of it running when pi shuts down (S13.3)', () =>
    withFake(async (fake) => {
      const w = wrapper(fake, 'status');
      try {
        const pending = w.cli.threadStatus('thread', 'session');
        await waitFor(() => existsSync(w.started), 'the child started');
        w.cli.close();
        const result = await pending;
        assert.equal(result.ok, false);
        await waitFor(() => !alive(w.childPid() as number), 'the child killed');
        await sleep(1400);
        assert.ok(!existsSync(w.finished), 'the child went on running');
      } finally {
        w.cleanup();
      }
    }));
});

describe('a mount being stopped', () => {
  /** The session's children, as its state file records them. */
  const children = (fake: FakeDelta): ChildRecord[] =>
    (stateFile(fake).owner as {children: ChildRecord[]} | undefined)
      ?.children ?? [];

  const listed = (fake: FakeDelta, pid: number) =>
    children(fake).some((c) => c.kind === 'mount' && c.pid === pid);

  /** The PID of a `thread capture` held by the `held` switch. */
  const heldStop = (fake: FakeDelta) =>
    fake.oneshotPids().find((p) => p.command === 'thread capture')?.pid;

  /** Kills a process the test left running, and waits for it to go. */
  async function killed(pid: number | undefined): Promise<void> {
    if (!pid || !alive(pid)) return;
    process.kill(pid, 'SIGKILL');
    await waitFor(() => !alive(pid), `process ${pid} to exit`);
  }

  /**
   * A mounted session in a run with a tool call captured, paused once the
   * run settles. Returns once the pause has let go of the mount and waits
   * for the call's capture to end, which the stand-in holds until its
   * script changes.
   */
  async function pausedWhileStopping(
    fake: FakeDelta,
    sessions: DeltaSession[],
    extra: Parameters<typeof mounted>[2] = {},
  ): Promise<{session: DeltaSession; mountPid: number}> {
    const {session, host} = await mounted(fake, sessions, extra);
    const mountPid = inside(session).mount.pid as number;
    await session.onToolCall(call('a'));
    assert.ok(captured(fake, 'a')?.startedAt, 'the capture started');
    fake.script({held: {'thread capture': true}});
    assert.equal(session.pause().ok, true);
    host.idle = true;
    session.onAgentSettled({aborted: false});
    await waitFor(
      () => inside(session).mount === undefined && !!heldStop(fake),
      'the pause waiting for the capture to end',
    );
    return {session, mountPid};
  }

  it('stays among the session’s recorded children until it has stopped (S13.3)', () =>
    withFake(async (fake, sessions) => {
      let mountPid: number | undefined;
      try {
        // A mount that ignores SIGTERM: its stop waits the grace, which is
        // long, for it to exit, until the test kills it.
        const stopped = await pausedWhileStopping(fake, sessions, {
          timing: {...CAPTURE_TIMING, killGraceMs: 30_000},
          cli: signalledCli(fake, fake.root, (sig) => sig === 'SIGTERM'),
        });
        const {session} = stopped;
        mountPid = stopped.mountPid;
        const pid = mountPid;
        // While the captures end: the watch exiting makes the session
        // record its children again.
        const watchPid = inside(session).watch.pid as number;
        assert.ok(children(fake).some((c) => c.pid === watchPid));
        process.kill(watchPid, 'SIGKILL');
        await waitFor(
          () => !children(fake).some((c) => c.pid === watchPid),
          'the children recorded without the watch',
        );
        assert.ok(listed(fake, pid), JSON.stringify(children(fake)));
        // While the mount is being signalled: the append exiting does.
        fake.script({});
        await waitFor(
          () => events(fake).some((e) => e.pid === pid),
          'the mount signalled',
        );
        const appendPid = inside(session).sender.pid as number;
        assert.ok(children(fake).some((c) => c.pid === appendPid));
        process.kill(appendPid, 'SIGKILL');
        await waitFor(
          () => !children(fake).some((c) => c.pid === appendPid),
          'the children recorded without the append',
        );
        assert.ok(alive(pid));
        assert.ok(listed(fake, pid), JSON.stringify(children(fake)));
        await killed(pid);
        await waitFor(() => !listed(fake, pid), 'the record without it');
      } finally {
        try {
          fake.script({});
        } finally {
          await killed(mountPid);
        }
      }
    }));

  it('stays among the recorded children while it can’t be stopped (S13.3)', () =>
    withFake(async (fake, sessions) => {
      let mountPid: number | undefined;
      try {
        // No signal reaches the mount: its stop gives up with it running.
        const {session, host} = await mounted(fake, sessions, {
          cli: signalledCli(fake, fake.root, () => true),
        });
        mountPid = inside(session).mount.pid as number;
        const pid = mountPid;
        assert.equal(session.pause().ok, true);
        host.idle = true;
        session.onAgentSettled({aborted: false});
        await waitFor(
          () => session.status().connection === 'paused',
          'the pause done',
        );
        assert.ok(alive(pid));
        assert.ok(listed(fake, pid), JSON.stringify(children(fake)));
      } finally {
        await killed(mountPid);
      }
    }));

  it('is killed by the exit backstop (S13.3)', () =>
    withFake(async (fake, sessions) => {
      try {
        const {session, mountPid} = await pausedWhileStopping(fake, sessions);
        const stopPid = heldStop(fake) as number;
        // What runs when pi's process exits without shutting down.
        session.killProcessesNow();
        await waitFor(() => !alive(mountPid), 'the mount killed');
        // The pause still waits for the capture: only the backstop can have
        // stopped the mount.
        assert.ok(alive(stopPid), 'the capture’s stop ended');
      } finally {
        fake.script({});
      }
    }));

  it('is stopped by a shutdown that can no longer wait for the step stopping it (S13.3)', () =>
    withFake(async (fake, sessions) => {
      const {session} = await mounted(fake, sessions, {
        timing: {...CAPTURE_TIMING, shutdownFlushMs: 0},
      });
      const s = inside(session);
      const mountPid = s.mount.pid as number;
      const watchPid = s.watch.pid as number;
      // The teardown stops the sender before the mount: holding that stop
      // holds the teardown, with the mount let go of, until released.
      let release = () => {};
      const held = new Promise<void>((r) => {
        release = r;
      });
      const sender = s.sender;
      const stopSender = sender.stop.bind(sender);
      sender.stop = async (graceMs?: number) => {
        await held;
        return stopSender(graceMs);
      };
      let shutdown: Promise<unknown> | undefined;
      let finished = false;
      try {
        // Every append fails as Delta going away does, until the session
        // goes offline and tears down.
        fake.script({appendFailLines: 1000});
        session.onMessageEnd({role: 'user', content: 'not sent'});
        await waitFor(() => s.mount === undefined, 'the teardown under way');
        assert.ok(alive(mountPid), 'the mount stopped before shutdown');
        assert.ok(alive(watchPid), 'the watch stopped before shutdown');
        // With these timings a correct shutdown takes under 5 s: a kill
        // grace (300 ms) waiting for the queue, then the watch's stop and
        // the mount's, which stops a `worktree` command within about 3 s.
        shutdown = session.shutdown();
        const returned = await raceTimeout(
          shutdown.then(() => true),
          30_000,
          false,
        );
        assert.ok(returned, 'shutdown still waiting for the held teardown');
        assert.equal(alive(mountPid), false, 'the mount outlived shutdown');
        // The watch, let go of with the mount, and every append too: the
        // held teardown has nothing left to stop.
        const {append, watch} = fake.state().pids;
        for (const pid of [...append, ...watch]) {
          assert.equal(alive(pid), false, `process ${pid} outlived shutdown`);
        }
      } finally {
        release();
        fake.script({});
        // What the shutdown and the teardown have left to do runs out
        // here, not in the next test: both to their end, also when one of
        // them fails.
        const rest = Promise.allSettled([shutdown, s.opChain]).then(() => true);
        finished = await raceTimeout(rest, 10_000, false);
      }
      assert.ok(
        finished,
        'the shutdown or the held teardown was still running',
      );
    }));
});

/** A long-lived stand-in `delta` that is running, with its command line. */
interface LiveChild {
  kind: 'watch' | 'append' | 'mount';
  pid: number;
  command: string;
}

/** Every long-lived stand-in `delta` running now, as `ps` shows it. */
function liveChildren(fake: FakeDelta): LiveChild[] {
  const {pids} = fake.state();
  const found: LiveChild[] = [];
  for (const kind of ['watch', 'append', 'mount'] as const) {
    for (const pid of pids[kind]) {
      try {
        const command = execFileSync(
          'ps',
          ['-o', 'command=', '-p', String(pid)],
          {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']},
        ).trim();
        if (command) found.push({kind, pid, command});
      } catch {
        // not running
      }
    }
  }
  return found;
}

/**
 * Whether `child` is one of session `sessionId`'s: its watch or append
 * names the session's producer, its mount the checkout at `root`.
 */
function belongs(child: LiveChild, sessionId: string, root: string): boolean {
  if (child.kind === 'mount') return child.command.includes(` ${root} `);
  return child.command.includes(` --external-id ${sessionId} `);
}

/** Waits until session `sessionId` has a live watch, append and mount. */
async function fullSet(
  fake: FakeDelta,
  sessionId: string,
  root: string,
): Promise<LiveChild[]> {
  let set: LiveChild[] = [];
  await waitFor(() => {
    set = liveChildren(fake).filter((c) => belongs(c, sessionId, root));
    return ['append', 'mount', 'watch'].every((k) =>
      set.some((c) => c.kind === k),
    );
  }, `a watch, an append and a mount for ${sessionId}`);
  return set;
}

describe('pi replacing the session', () => {
  // pi's order of events for each command (`session_shutdown` with the
  // command's reason, then the extension loaded again and given
  // `session_start`). `/reload` imports the extension's modules afresh;
  // here the same modules are loaded again, so what a fresh import would
  // reset isn't.
  const commands = [
    {command: '/reload', reason: 'reload', next: 'sess-a'},
    {command: '/new', reason: 'new', next: 'sess-b'},
    {command: '/resume', reason: 'resume', next: 'sess-r'},
    {command: '/fork', reason: 'fork', next: 'sess-b'},
  ];
  for (const {command, reason, next} of commands) {
    it(
      `${command} leaves one set of delta processes, the next session's (S13.4)`,
      {
        skip: NO_PS,
      },
      () =>
        withFake((fake) =>
          withAgentDir(fake, {}, async () => {
            const root = gitCheckout(path.join(fake.root, 'checkout'));
            const open: [Loaded, Ctx][] = [];
            const start = async (sessionId: string, why: string) => {
              const loaded = load();
              const ctx = context(fake, sessionId, root);
              open.push([loaded, ctx]);
              await loaded.fire('session_start', {reason: why}, ctx);
              await run(loaded, ctx, `${sessionId} asks`, 'an answer');
              return {loaded, ctx, set: await fullSet(fake, sessionId, root)};
            };
            try {
              if (reason === 'resume') {
                // The session `/resume` goes back to, synced here before.
                const earlier = await start('sess-r', 'startup');
                await earlier.loaded.fire(
                  'session_shutdown',
                  {reason: 'quit'},
                  earlier.ctx,
                );
              }
              const first = await start('sess-a', 'startup');
              await first.loaded.fire('session_shutdown', {reason}, first.ctx);
              const then = await start(next, reason);
              // The next session says its checkout is mounted.
              await statusShows(
                then.loaded,
                then.ctx,
                /File sync: on \(two-way\)/,
              );
              // The control: the next session's own set is running (`start`
              // waited for it), so a set left over would be running beside it.
              const live = liveChildren(fake);
              assert.deepEqual(
                live.map((c) => c.kind).sort(),
                ['append', 'mount', 'watch'],
                text(live),
              );
              for (const c of live) {
                assert.ok(belongs(c, next, root), text(c));
              }
              for (const c of first.set) {
                assert.equal(
                  alive(c.pid),
                  false,
                  `${c.kind} ${c.pid} lives on`,
                );
              }
            } finally {
              for (const [loaded, ctx] of open) {
                await loaded.fire('session_shutdown', {reason: 'quit'}, ctx);
              }
            }
          }),
        ),
    );
  }
});
