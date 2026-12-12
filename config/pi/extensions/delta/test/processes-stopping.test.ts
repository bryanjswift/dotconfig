// A `thread append` or `thread watch` the session has let go of and is
// stopping (SPEC.md S13.3): until it has stopped, and for as long as it is
// alive if it can't be stopped, the session's recorded children list it,
// the exit backstop kills it, and a shutdown that can no longer wait for the
// step stopping it stops it. The same for a mount is in `processes.test.ts`.

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {createDeltaCli, type DeltaCli} from '../cli.ts';
import {type LineChild, raceTimeout} from '../processes.ts';
import type {DeltaSession} from '../session.ts';
import type {ChildRecord} from '../store.ts';
import {
  alive,
  CAPTURE_TIMING,
  type FakeDelta,
  inside,
  mounted,
  privateSession,
  type RecordingHost,
  stateFile,
  testConfig,
  waitFor,
  withFake,
} from './helpers.ts';
import type {Switches} from './switches.ts';

/** The session's children, as its state file records them. */
const children = (fake: FakeDelta): ChildRecord[] =>
  (stateFile(fake).owner as {children: ChildRecord[]} | undefined)?.children ??
  [];

const listed = (fake: FakeDelta, pid: number) =>
  children(fake).some((c) => c.pid === pid);

const recorded = (what: string, fake: FakeDelta) =>
  `${what} among the recorded children: ${JSON.stringify(children(fake))}`;

const left = (what: string, fake: FakeDelta) =>
  `the ${what} left out of the recorded children: ${JSON.stringify(children(fake))}`;

/** Kills a process the test left running, and waits for it to go. */
async function killed(pid: number | undefined): Promise<void> {
  if (!pid || !alive(pid)) return;
  process.kill(pid, 'SIGKILL');
  await waitFor(() => !alive(pid), `process ${pid} to exit`);
}

/** Every append and watch the stand-in started, killed if still running. */
async function killAll(fake: FakeDelta): Promise<void> {
  const {append, watch} = fake.state().pids;
  for (const pid of [...append, ...watch]) await killed(pid);
}

/** The run settles with a pause asked for, so the pause takes effect. */
function pause(session: DeltaSession, host: RecordingHost): void {
  assert.equal(session.pause().ok, true);
  host.idle = true;
  session.onAgentSettled({aborted: false});
}

/**
 * Hands the append a record that it holds, unanswered, until the script
 * changes; until then the end of its input doesn't end it.
 */
async function heldRecord(
  fake: FakeDelta,
  session: DeltaSession,
  also: Switches = {},
) {
  const s = inside(session);
  const before = s.store.state.sentThrough as number;
  fake.script({...also, receiptsHeld: true});
  session.onMessageEnd({role: 'user', content: 'held'});
  await waitFor(
    () => s.store.state.sentThrough > before,
    'the record handed to the append',
  );
}

interface Spawned {
  kind: 'append' | 'watch';
  pid: number | undefined;
}

interface Signal {
  kind: 'append' | 'watch';
  /** `kill` is how a stop signals; `killNow`, how the exit backstop does. */
  how: 'kill' | 'killNow';
  signal: string;
}

/**
 * The CLI a session in the fake's checkout builds for itself, running
 * `binary` if given, except that each signal it sends a `thread append` or
 * `thread watch` is first added to `log`, and then sent only while
 * `withheld` doesn't hold it back. Each append and watch it starts is added
 * to `spawned`, in the order started.
 */
function withholdingCli(
  fake: FakeDelta,
  withheld: (signal: Signal) => boolean,
  options: {log?: Signal[]; spawned?: Spawned[]; binary?: string} = {},
): DeltaCli {
  const {log = [], spawned = []} = options;
  const config = testConfig(fake);
  const cli = createDeltaCli({
    binary: options.binary ?? config.deltaBinary,
    source: config.source,
    acknowledge: config.acknowledge,
    participateName: config.participateName,
    cwd: fake.root,
  });
  const wrap = (kind: Signal['kind'], child: LineChild): LineChild => {
    spawned.push({kind, pid: child.pid});
    return new Proxy(child, {
      get(target, key) {
        if (key === 'kill' || key === 'killNow') {
          return (signal: NodeJS.Signals = 'SIGTERM') => {
            const sent: Signal = {kind, how: key, signal};
            log.push(sent);
            if (!withheld(sent)) target[key](signal);
          };
        }
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };
  return {
    ...cli,
    spawnAppend: (threadId, externalId, handlers) =>
      wrap('append', cli.spawnAppend(threadId, externalId, handlers)),
    spawnWatch: (threadId, externalId, handlers) =>
      wrap('watch', cli.spawnWatch(threadId, externalId, handlers)),
  };
}

/**
 * A mounted session paused while the sender's stop is held: the teardown
 * has let go of the sender and the watch, and waits for the sender's stop.
 * Every call to `stop` waits for `hold.release`, which is set before
 * anything here can fail, so the caller can always release it.
 */
async function pausedWhileHeld(
  fake: FakeDelta,
  sessions: DeltaSession[],
  hold: {release: () => void},
) {
  const {session, host} = await mounted(fake, sessions, {
    timing: {...CAPTURE_TIMING, shutdownFlushMs: 0},
  });
  const s = inside(session);
  const held = new Promise<void>((r) => {
    hold.release = r;
  });
  const sender = s.sender;
  const stop = sender.stop.bind(sender);
  let calls = 0;
  sender.stop = async (graceMs?: number) => {
    calls++;
    await held;
    return stop(graceMs);
  };
  const appendPid = sender.pid as number;
  const watchPid = s.watch.pid as number;
  pause(session, host);
  await waitFor(() => calls > 0, 'the teardown stopping the sender');
  assert.equal(s.sender, undefined);
  assert.equal(s.watch, undefined);
  return {session, appendPid, watchPid};
}

/**
 * Shuts `session` down while the teardown is held, and runs `check` once
 * shutdown has returned; then releases the hold and waits for the shutdown
 * and the teardown to end, so that nothing runs into the next test. With
 * these timings a correct shutdown takes under 5 s: a kill grace (300 ms)
 * waiting for the queue, then a kill grace and about a second for each of
 * the sender and the watch, alongside the mount's stop, which stops a
 * `worktree` command within about 3 s.
 */
async function shutDownWhileHeld(
  session: DeltaSession,
  release: () => void,
  check: () => void,
): Promise<void> {
  const shutdown = session.shutdown().then(() => true);
  let finished = false;
  try {
    const returned = await raceTimeout(shutdown, 30_000, false);
    assert.ok(returned, 'shutdown still waiting for the held teardown');
    check();
  } finally {
    release();
    // Both to their end, also when one of them fails.
    const rest = Promise.allSettled([shutdown, inside(session).opChain]);
    finished = await raceTimeout(
      rest.then(() => true),
      10_000,
      false,
    );
  }
  assert.ok(finished, 'the shutdown or the held teardown was still running');
}

describe('a sender being stopped', () => {
  it('stays among the session’s recorded children until it has stopped (S13.3)', () =>
    withFake(async (fake, sessions) => {
      try {
        // The stop waits the grace, which is long, for the append to end
        // after its input does; it holds a record until the script changes.
        // With no failures allowed, the watch exiting takes the session
        // offline and a mount exiting is not started again.
        const {session} = await mounted(fake, sessions, {
          timing: {
            ...CAPTURE_TIMING,
            killGraceMs: 30_000,
            maxConsecutiveFailures: 0,
          },
        });
        const s = inside(session);
        const appendPid = s.sender.pid as number;
        const mountPid = s.mount.pid as number;
        await heldRecord(fake, session);
        process.kill(s.watch.pid as number, 'SIGKILL');
        await waitFor(
          () => s.sender === undefined && s.mount === undefined,
          'the teardown letting go of the sender and the mount',
        );
        // The mount, let go of and not yet stopped, exiting makes the
        // session record its children again.
        await killed(mountPid);
        await waitFor(
          () => !listed(fake, mountPid),
          'the children recorded without the mount',
        );
        assert.ok(alive(appendPid), 'the append exited');
        assert.ok(listed(fake, appendPid), left('append', fake));
        fake.script({});
        await waitFor(() => !alive(appendPid), 'the append to stop');
        await waitFor(() => !listed(fake, appendPid), 'the record without it');
      } finally {
        fake.script({});
        await killAll(fake);
      }
    }));

  it('stays among the recorded children while it can’t be stopped (S13.3)', () =>
    withFake(async (fake, sessions) => {
      let withholding = true;
      try {
        // No signal a stop sends reaches the append, which holds a record,
        // so the end of its input doesn't end it either.
        const cli = withholdingCli(
          fake,
          (sig) => withholding && sig.kind === 'append' && sig.how === 'kill',
        );
        const {session, host} = await mounted(fake, sessions, {
          timing: {...CAPTURE_TIMING, pauseDrainMs: 50},
          cli,
        });
        const appendPid = inside(session).sender.pid as number;
        await heldRecord(fake, session);
        pause(session, host);
        await waitFor(
          () => session.status().connection === 'paused',
          'the pause done',
        );
        assert.ok(alive(appendPid), 'the append exited');
        assert.ok(listed(fake, appendPid), left('append', fake));
        // Once it ends by itself, the record says so.
        fake.script({});
        await waitFor(() => !alive(appendPid), 'the append to end');
        await waitFor(() => !listed(fake, appendPid), 'the record without it');
      } finally {
        withholding = false;
        fake.script({});
        await killAll(fake);
      }
    }));

  it('is killed by the exit backstop (S13.3)', () =>
    withFake(async (fake, sessions) => {
      try {
        // The stop waits the grace, which is long, for the append, which
        // holds a record, to end after its input does: only the backstop
        // signals it meanwhile.
        const {session, host} = await mounted(fake, sessions, {
          timing: {...CAPTURE_TIMING, killGraceMs: 30_000, pauseDrainMs: 50},
        });
        const s = inside(session);
        const appendPid = s.sender.pid as number;
        await heldRecord(fake, session);
        pause(session, host);
        await waitFor(() => s.sender === undefined, 'the sender let go of');
        assert.ok(alive(appendPid), 'the append exited');
        // What runs when pi's process exits without shutting down.
        session.killProcessesNow();
        await waitFor(() => !alive(appendPid), 'the append killed');
      } finally {
        fake.script({});
        await killAll(fake);
      }
    }));

  it('is stopped by a shutdown that can no longer wait for the step stopping it (S13.3)', () =>
    withFake(async (fake, sessions) => {
      const hold = {release: () => {}};
      try {
        const {session, appendPid} = await pausedWhileHeld(
          fake,
          sessions,
          hold,
        );
        assert.ok(alive(appendPid), 'the append exited');
        await shutDownWhileHeld(session, hold.release, () =>
          assert.equal(alive(appendPid), false, 'the append outlived shutdown'),
        );
      } finally {
        hold.release();
        await killAll(fake);
      }
    }));
});

describe('a watch being stopped', () => {
  it('stays among the session’s recorded children until it has stopped (S13.3)', () =>
    withFake(async (fake, sessions) => {
      try {
        // A watch that ignores SIGTERM: its stop waits the grace, which is
        // long, before it sends SIGKILL.
        fake.script({watchIgnoreTerm: true});
        const {session} = await mounted(fake, sessions, {
          timing: {...CAPTURE_TIMING, killGraceMs: 30_000},
        });
        const s = inside(session);
        const watchPid = s.watch.pid as number;
        const mountPid = s.mount.pid as number;
        // Every append fails as Delta going away does, until the session
        // goes offline and tears down; it stops the watch and the mount
        // together, and the mount exiting makes it record its children.
        fake.script({watchIgnoreTerm: true, appendFailLines: 1000});
        session.onMessageEnd({role: 'user', content: 'not sent'});
        await waitFor(
          () => !alive(mountPid) && !listed(fake, mountPid),
          'the mount stopped and the children recorded without it',
        );
        assert.ok(alive(watchPid), 'the watch exited');
        assert.ok(listed(fake, watchPid), left('watch', fake));
        fake.script({});
        await killed(watchPid);
        await waitFor(() => !listed(fake, watchPid), 'the record without it');
      } finally {
        fake.script({});
        await killAll(fake);
      }
    }));

  it('stays among the recorded children while it can’t be stopped (S13.3)', () =>
    withFake(async (fake, sessions) => {
      let withholding = true;
      let watchPid: number | undefined;
      try {
        // No signal a stop sends reaches the watch.
        const cli = withholdingCli(
          fake,
          (sig) => withholding && sig.kind === 'watch' && sig.how === 'kill',
        );
        const {session, host} = await mounted(fake, sessions, {cli});
        watchPid = inside(session).watch.pid as number;
        const pid = watchPid;
        pause(session, host);
        await waitFor(
          () => session.status().connection === 'paused',
          'the pause done',
        );
        assert.ok(alive(pid), 'the watch exited');
        assert.ok(listed(fake, pid), left('watch', fake));
        // Once it has exited, the record says so.
        await killed(pid);
        await waitFor(() => !listed(fake, pid), 'the record without it');
      } finally {
        withholding = false;
        await killAll(fake);
      }
    }));

  it('is killed by the exit backstop (S13.3)', () =>
    withFake(async (fake, sessions) => {
      let withholding = true;
      try {
        // The stop's signals don't reach the watch, and it waits the grace,
        // which is long, before the next: only the backstop's do.
        const log: Signal[] = [];
        const cli = withholdingCli(
          fake,
          (sig) => withholding && sig.kind === 'watch' && sig.how === 'kill',
          {log},
        );
        const {session, host} = await mounted(fake, sessions, {
          timing: {...CAPTURE_TIMING, killGraceMs: 30_000},
          cli,
        });
        const watchPid = inside(session).watch.pid as number;
        pause(session, host);
        await waitFor(
          () => log.some((sig) => sig.kind === 'watch' && sig.how === 'kill'),
          'the stop signalling the watch',
        );
        assert.ok(alive(watchPid), 'the watch exited');
        // What runs when pi's process exits without shutting down.
        session.killProcessesNow();
        await waitFor(() => !alive(watchPid), 'the watch killed');
      } finally {
        withholding = false;
        await killAll(fake);
      }
    }));

  it('is stopped by a shutdown that can no longer wait for the step stopping it (S13.3)', () =>
    withFake(async (fake, sessions) => {
      const hold = {release: () => {}};
      try {
        // The teardown stops the sender before the watch: holding that
        // stop holds the teardown, with the watch let go of.
        const {session, watchPid} = await pausedWhileHeld(fake, sessions, hold);
        assert.ok(alive(watchPid), 'the watch exited');
        await shutDownWhileHeld(session, hold.release, () =>
          assert.equal(alive(watchPid), false, 'the watch outlived shutdown'),
        );
      } finally {
        hold.release();
        await killAll(fake);
      }
    }));

  it('one that missed its time limit to become ready is among the recorded children when it is let go of (S13.3)', () =>
    withFake(async (fake, sessions) => {
      let withholding = true;
      try {
        // A watch that never becomes ready, and that the stop its time
        // limit begins can't reach.
        fake.script({watchReadyDelayMs: 600_000});
        const spawned: Spawned[] = [];
        const cli = withholdingCli(
          fake,
          (sig) => withholding && sig.kind === 'watch' && sig.how === 'kill',
          {spawned},
        );
        const {session} = privateSession(fake, sessions, {
          timing: {
            ...CAPTURE_TIMING,
            watchReadyTimeoutMs: 200,
            oneShotAttempts: 1,
          },
          cli,
        });
        assert.equal(await session.connect(), false);
        // The first try's watch: a reconnection may have started another.
        const pid = spawned.find((p) => p.kind === 'watch')?.pid as number;
        assert.ok(pid && alive(pid), 'the watch exited');
        assert.ok(listed(fake, pid), left('watch', fake));
      } finally {
        withholding = false;
        fake.script({});
        await killAll(fake);
      }
    }));
});

describe('a wrapper script that has exited while its delta runs on', () => {
  /**
   * A mounted session whose `deltaBinary` is a wrapper script running
   * `delta` as its child, paused. The stop's SIGTERM ends the wrapper, its
   * `delta` ignores it and keeps the wrapper's output open, and the stop's
   * SIGKILL never reaches either, so the session keeps the handle. A resume
   * then makes the session record its children again, once the wrapper is
   * known to have exited.
   */
  async function resumedAfterWrapperExited(
    fake: FakeDelta,
    sessions: DeltaSession[],
    kind: Signal['kind'],
    withholding: () => boolean,
    before: (session: DeltaSession) => Promise<void> = async () => {},
  ): Promise<number> {
    const cli = withholdingCli(
      fake,
      (sig) =>
        withholding() &&
        sig.kind === kind &&
        sig.how === 'kill' &&
        sig.signal === 'SIGKILL',
      {binary: fake.wrapper()},
    );
    // The watch gets long to become ready: one given up on would be left
    // running by this CLI beside the next, and the test counts on one.
    const {session, host} = await mounted(fake, sessions, {
      timing: {
        ...CAPTURE_TIMING,
        pauseDrainMs: 50,
        watchReadyTimeoutMs: 60_000,
      },
      cli,
    });
    const s = inside(session);
    const wrapperPid = (kind === 'watch' ? s.watch : s.sender).pid as number;
    // The stand-in's append registers its PID after it has set itself to
    // ignore SIGTERM: a pause before that would end it with its wrapper.
    // Its watch has done so before it says it is ready, which a mounted
    // session has waited for.
    await waitFor(
      () => fake.state().pids[kind].filter(alive).length === 1,
      `the wrapper’s ${kind} registered`,
    );
    await before(session);
    pause(session, host);
    await waitFor(
      () => session.status().connection === 'paused' && !alive(wrapperPid),
      'the pause done and the wrapper exited',
    );
    const {append, watch} = fake.state().pids;
    const inner = (kind === 'watch' ? watch : append).filter(alive);
    assert.equal(inner.length, 1, 'its delta exited');
    assert.equal(session.resume().ok, true);
    await waitFor(
      () => children(fake).some((c) => c.kind === kind && c.pid !== wrapperPid),
      'the children recorded with the resumed connection',
    );
    // Still held by the session, which is what could have listed it.
    const held = kind === 'watch' ? s.stoppingWatches : s.stoppingSenders;
    assert.ok(
      held.all.some((part: {pid?: number}) => part.pid === wrapperPid),
      `the session no longer holds the stopped ${kind}`,
    );
    return wrapperPid;
  }

  it('is left out of the recorded children, for a watch being stopped (S13.3, L15.19)', () =>
    withFake(async (fake, sessions) => {
      let withholding = true;
      try {
        fake.script({watchIgnoreTerm: true});
        const pid = await resumedAfterWrapperExited(
          fake,
          sessions,
          'watch',
          () => withholding,
        );
        assert.ok(!listed(fake, pid), recorded('the exited wrapper', fake));
      } finally {
        withholding = false;
        fake.script({});
        await killAll(fake);
      }
    }));

  it('is left out of the recorded children, for a sender being stopped (S13.3, L15.19)', () =>
    withFake(async (fake, sessions) => {
      let withholding = true;
      try {
        // Its delta holds a record, so the end of its input doesn't end it.
        fake.script({appendIgnoreTerm: true});
        const pid = await resumedAfterWrapperExited(
          fake,
          sessions,
          'append',
          () => withholding,
          (session) => heldRecord(fake, session, {appendIgnoreTerm: true}),
        );
        assert.ok(!listed(fake, pid), recorded('the exited wrapper', fake));
      } finally {
        withholding = false;
        fake.script({});
        await killAll(fake);
      }
    }));
});
