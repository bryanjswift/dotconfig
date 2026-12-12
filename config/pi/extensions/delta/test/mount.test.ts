// `MountManager` (`mount.ts`) on its own: what its `stop` waits for, and
// what it stops. How a session uses it is tested in `file-sync`, `pause`,
// `processes` and `attribution-end`.
//
// No requirement of `SPEC.md` says that a mount's start must not overlap
// the stop of the one before it, so most of these tests name none.

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {createDeltaCli, type DeltaCli, type OneShotStop} from '../cli.ts';
import {
  MountManager,
  type MountTiming,
  type WorktreeBinding,
} from '../mount.ts';
import {raceTimeout} from '../processes.ts';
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
  /** In place of the CLI that runs the stand-in. */
  cli?: DeltaCli;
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

/** What the managers asked of the CLI, whether it ran or not. */
interface Asked {
  /** Each attach and detach. */
  commands: string[];
  /** The stop handle of each `worktree create`. */
  creates: OneShotStop[];
}

/** Runs `fn` with a fresh fake and a `delta` that runs it; cleans up. */
async function withManagers(
  fn: (
    fake: FakeDelta,
    make: (o?: Options) => MountManager,
    asked: Asked,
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
  const asked: Asked = {commands: [], creates: []};
  const cli: DeltaCli = {
    ...real,
    worktreeCreate: (root, organization, stop) => {
      if (stop) asked.creates.push(stop);
      return real.worktreeCreate(root, organization, stop);
    },
    worktreeAttach: (...args) => {
      asked.commands.push('attach');
      return real.worktreeAttach(...args);
    },
    worktreeDetach: (...args) => {
      asked.commands.push('detach');
      return real.worktreeDetach(...args);
    },
  };
  const made: MountManager[] = [];
  try {
    await fn(
      fake,
      (options = {}) => {
        const m = manager(fake, options.cli ?? cli, options);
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

/** The PID of the held `worktree create`, once it is waiting. */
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
    withManagers(async (fake, make, asked) => {
      fake.script({held: {'worktree create': true}});
      // A wait only a stall of that length could outlast.
      const first = make({timing: {...FAST_TIMING, killGraceMs: 30_000}});
      const starting = first.start(THREAD);
      const pid = await heldCreate(fake);
      let released = false;
      // The next manager starts the moment `stop` resolves, without waiting
      // for the first `start` to return.
      const next = first.stop().then(() => {
        const seen = {released, ranPastStop: alive(pid)};
        const second = make();
        return {...seen, second, started: second.start(THREAD)};
      });
      try {
        // A `stop` that didn't wait, starting from a timer of no delay or
        // none, has told the command to stop by now.
        await new Promise((r) => setTimeout(r, 0));
        assert.equal(asked.creates[0]?.signal.aborted, false, 'no wait');
      } finally {
        released = true;
        fake.script({});
        // Also when that failed: the next manager is made here, before the
        // cleanup that stops every manager made.
        await next;
      }
      const result = await next;
      assert.equal(result.released, true, 'stop resolved before the release');
      assert.equal(result.ranPastStop, false, 'stop resolved while it ran');
      await Promise.all([starting, result.started]);
      await waitFor(() => result.second.state === 'mounted', 'the 2nd mount');
      // Both creates finished: the first was not stopped.
      assert.equal(fake.state().worktrees.length, 2, 'the first was stopped');
      assert.equal(calls(fake, 'attach').length, 1, 'the first attached');
      assert.equal(fake.state().pids.mount.length, 1);
      assert.equal(first.state, 'off');
    }));

  it('stops a worktree command that does not end within the wait, and resolves once it has exited, also when it ignores SIGTERM', () =>
    withManagers(async (fake, make) => {
      fake.script({held: {'worktree create': true}, heldIgnoreTerm: true});
      // SIGKILL follows SIGTERM after a grace only a stall of that length
      // could outlast; the wait before SIGTERM is left out.
      const m = make({timing: {...FAST_TIMING, killGraceMs: 5000}});
      const starting = m.start(THREAD);
      // Once it ignores SIGTERM.
      const pid = await heldCreate(fake);
      const ranPastStop = m.stop(0).then(() => alive(pid));
      // Should nothing stop it, letting it go ends the test.
      const release = setTimeout(() => fake.script({}), 30_000);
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

  it('resolves in bounded time when a command never ends', () =>
    withManagers(async (fake, make) => {
      // A CLI whose `worktree create` ignores being stopped, and whose end
      // is never reported until the test lets it go.
      let settle = () => {};
      let createStop: OneShotStop | undefined;
      const stuck = {
        worktreeList: async () => ({ok: true, value: []}),
        worktreeCreate: (_root: string, _org: unknown, stop?: OneShotStop) =>
          new Promise((resolve) => {
            createStop = stop;
            settle = () =>
              resolve({ok: false, error: {code: 'x', message: 'x'}});
          }),
      } as unknown as DeltaCli;
      const m = make({cli: stuck});
      try {
        const starting = m.start(THREAD);
        await waitFor(() => createStop !== undefined, 'the create');
        // Far past the bound, which is under four seconds here.
        const resolved = await raceTimeout(
          m.stop().then(() => true),
          30_000,
          false,
        );
        assert.equal(resolved, true, 'stop waited without end');
        assert.equal(createStop?.signal.aborted, true, 'never told to stop');
        assert.equal(m.state, 'off');
        settle();
        await starting;
      } finally {
        settle();
      }
      assert.equal(fake.calls().length, 0);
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
      assert.deepEqual(asked.commands, [], 'asked for after the stop');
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
