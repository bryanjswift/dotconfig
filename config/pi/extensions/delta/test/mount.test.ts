// `MountManager` (`mount.ts`) on its own: what its `stop` waits for, and
// what it stops. How a session uses it is tested in `file-sync`, `pause`,
// `processes` and `attribution-end`.
//
// No requirement of `SPEC.md` says that a mount's start must not overlap
// the stop of the one before it, so most of these tests name none.

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {createDeltaCli, type DeltaCli} from '../cli.ts';
import {
  MountManager,
  type MountTiming,
  type WorktreeBinding,
} from '../mount.ts';
import {
  alive,
  FAST_TIMING,
  FakeDelta,
  REPO_CHECKOUT,
  waitFor,
} from './helpers.ts';

const THREAD = 'thread-1';

interface Options {
  timing?: MountTiming;
  /** Called as the manager remembers a worktree it created. */
  onCandidate?: (manager: MountManager) => void;
}

/** A manager for the fake's checkout, keeping its binding in memory. */
function manager(fake: FakeDelta, cli: DeltaCli, options: Options) {
  let saved: ReturnType<WorktreeBinding['get']>;
  let candidate: string | undefined;
  const m: MountManager = new MountManager({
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
        if (reference) options.onCandidate?.(m);
      },
    },
    timing: options.timing ?? FAST_TIMING,
    onChange: () => {},
    onPid: () => {},
  });
  return m;
}

/** Runs `fn` with a fresh fake and a `delta` that runs it; cleans up. */
async function withManagers(
  fn: (
    fake: FakeDelta,
    make: (o?: Options) => MountManager,
    asked: string[],
  ) => Promise<void>,
): Promise<void> {
  const fake = new FakeDelta();
  const real = createDeltaCli({
    binary: fake.binary,
    source: 'pi',
    acknowledge: 'server',
    participateName: 'pi',
    cwd: fake.root,
  });
  // Each attach and detach a manager asks the CLI for, run or not.
  const asked: string[] = [];
  const cli: DeltaCli = {
    ...real,
    worktreeAttach: (...args) => {
      asked.push('attach');
      return real.worktreeAttach(...args);
    },
    worktreeDetach: (...args) => {
      asked.push('detach');
      return real.worktreeDetach(...args);
    },
  };
  const made: MountManager[] = [];
  try {
    await fn(
      fake,
      (options = {}) => {
        const m = manager(fake, cli, options);
        made.push(m);
        return m;
      },
      asked,
    );
  } finally {
    try {
      fake.script({});
      await Promise.all(made.map((m) => m.stop(0)));
    } finally {
      try {
        cli.close();
      } finally {
        fake.cleanup();
      }
    }
  }
}

/** The PID of the held or delayed `worktree create`, once it has started. */
async function heldCreate(fake: FakeDelta): Promise<number> {
  const find = () =>
    fake.oneshotPids().find((p) => p.command === 'worktree create')?.pid;
  await waitFor(() => find() !== undefined, 'the worktree create');
  return find() as number;
}

const calls = (fake: FakeDelta, command: string) =>
  fake.calls().filter((c) => c[1] === 'worktree' && c[2] === command);

describe('stopping a mount', () => {
  it('lets a worktree command that ends within the wait finish, and resolves after it', () =>
    withManagers(async (fake, make) => {
      // A command that ends by itself, after a delay long enough for a stop
      // that didn't wait to have killed it, and short next to the wait.
      fake.script({delays: {'worktree create': 2000}});
      const first = make({timing: {...FAST_TIMING, killGraceMs: 10_000}});
      const starting = first.start(THREAD);
      const pid = await heldCreate(fake);
      // The next manager starts the moment `stop` resolves, before the
      // first start's own continuation has run.
      const next = first.stop().then(() => {
        const ranPastStop = alive(pid);
        fake.script({});
        const second = make();
        return {ranPastStop, second, started: second.start(THREAD)};
      });
      const {ranPastStop, second, started} = await next;
      assert.equal(ranPastStop, false, 'stop resolved while it ran');
      await Promise.all([starting, started]);
      await waitFor(() => second.state === 'mounted', 'the second mount');
      // Both creates finished: the first was not stopped.
      assert.equal(fake.state().worktrees.length, 2, 'the first was stopped');
      assert.equal(calls(fake, 'attach').length, 1, 'the first attached');
      assert.equal(fake.state().pids.mount.length, 1);
      assert.equal(first.state, 'off');
    }));

  it('stops a worktree command that does not end within the wait, and resolves once it has exited, also when it ignores SIGTERM', () =>
    withManagers(async (fake, make) => {
      fake.script({held: {'worktree create': true}, heldIgnoreTerm: true});
      const m = make();
      const starting = m.start(THREAD);
      const pid = await heldCreate(fake);
      const ranPastStop = m.stop().then(() => alive(pid));
      // Should nothing stop it, letting it go ends the test.
      const release = setTimeout(() => fake.script({}), 20_000);
      try {
        assert.equal(await ranPastStop, false, 'stop resolved while it ran');
      } finally {
        clearTimeout(release);
      }
      await starting;
      const terms = fake
        .oneshotPids()
        .filter((p) => p.command === 'worktree create SIGTERM');
      assert.deepEqual(
        terms.map((p) => p.pid),
        [pid],
        'SIGTERM came, and was ignored',
      );
      assert.equal(fake.state().worktrees.length, 0, 'the create finished');
      assert.equal(calls(fake, 'attach').length, 0);
      assert.equal(m.state, 'off');
    }));

  it('ends the wait under way when stopped again with a shorter one', () =>
    withManagers(async (fake, make) => {
      fake.script({held: {'worktree create': true}});
      const m = make({timing: {...FAST_TIMING, killGraceMs: 30_000}});
      void m.start(THREAD);
      const pid = await heldCreate(fake);
      let firstDone = false;
      const first = m.stop().then(() => {
        firstDone = true;
      });
      // Should the wait not end, letting the command go ends the test.
      const release = setTimeout(() => fake.script({}), 20_000);
      try {
        await m.stop(0);
      } finally {
        clearTimeout(release);
      }
      // Both calls waited for the same stop: none is left waiting.
      assert.equal(firstDone, true, 'the first stop still waited');
      assert.equal(alive(pid), false);
      assert.equal(fake.state().worktrees.length, 0, 'the create finished');
      await first;
    }));

  it('starts no worktree command after a stop between a create and the attach', () =>
    withManagers(async (fake, make, asked) => {
      let stopping: Promise<void> | undefined;
      const m = make({
        onCandidate: (manager) => {
          stopping = manager.stop();
        },
      });
      await m.start(THREAD);
      assert.ok(stopping, 'stopped once the create was done');
      await stopping;
      assert.equal(calls(fake, 'create').length, 1);
      assert.deepEqual(asked, [], 'asked for after the stop');
      assert.equal(m.state, 'off');
    }));

  it('keeps the mount listed until it has exited', () =>
    withManagers(async (_fake, make) => {
      const m = make();
      await m.start(THREAD);
      await waitFor(() => m.state === 'mounted', 'the mount');
      const pid = m.childInfo?.pid as number;
      assert.ok(pid);
      const stopping = m.stop();
      // Signalled, but not yet seen to exit.
      assert.equal(m.childInfo?.pid, pid);
      await stopping;
      assert.equal(m.childInfo, undefined);
      assert.equal(alive(pid), false);
    }));
});
