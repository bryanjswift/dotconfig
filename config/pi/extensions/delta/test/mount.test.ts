// `MountManager` (`mount.ts`) on its own: what its `stop` waits for. How a
// session uses it is tested in `file-sync`, `pause` and `processes`.

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {createDeltaCli, type DeltaCli} from '../cli.ts';
import {MountManager, type WorktreeBinding} from '../mount.ts';
import {
  alive,
  FAST_TIMING,
  FakeDelta,
  REPO_CHECKOUT,
  waitFor,
} from './helpers.ts';

const THREAD = 'thread-1';

/** A manager for the fake's checkout, keeping its binding in memory. */
function manager(fake: FakeDelta, cli: DeltaCli): MountManager {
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
    timing: FAST_TIMING,
    onChange: () => {},
    onPid: () => {},
  });
}

/** Runs `fn` with a fresh fake and a `delta` that runs it; cleans up. */
async function withManagers(
  fn: (fake: FakeDelta, make: () => MountManager) => Promise<void>,
): Promise<void> {
  const fake = new FakeDelta();
  const cli = createDeltaCli({
    binary: fake.binary,
    source: 'pi',
    acknowledge: 'server',
    participateName: 'pi',
    cwd: fake.root,
  });
  const made: MountManager[] = [];
  try {
    await fn(fake, () => {
      const m = manager(fake, cli);
      made.push(m);
      return m;
    });
  } finally {
    fake.script({});
    for (const m of made) await m.stop();
    cli.close();
    fake.cleanup();
  }
}

/** The PID of the held `worktree create`, once it has started. */
async function heldCreate(fake: FakeDelta): Promise<number> {
  const find = () =>
    fake.oneshotPids().find((p) => p.command === 'worktree create')?.pid;
  await waitFor(() => find() !== undefined, 'the worktree create');
  return find() as number;
}

describe('stopping a mount', () => {
  it('waits for a worktree command under way, so the next start does not overlap it (S13.3)', () =>
    withManagers(async (fake, make) => {
      fake.script({held: {'worktree create': true}});
      const first = make();
      const starting = first.start(THREAD);
      const pid = await heldCreate(fake);
      // Whether the command still ran when `stop` resolved.
      const ranPastStop = first.stop().then(() => alive(pid));
      // Without the wait, `stop` has resolved by now: it awaited only
      // promises already settled.
      await new Promise((r) => setImmediate(r));
      fake.script({});
      assert.equal(await ranPastStop, false, 'stop resolved first');
      await starting;
      assert.equal(first.state, 'off');
      const second = make();
      await second.start(THREAD);
      await waitFor(() => second.state === 'mounted', 'the second mount');
      const attaches = fake.calls().filter((c) => c.includes('attach'));
      assert.equal(attaches.length, 1, 'the first start attached nothing');
      assert.equal(fake.state().pids.mount.length, 1);
    }));

  it('waits for a worktree command no longer than it is asked to (S13.2)', () =>
    withManagers(async (fake, make) => {
      fake.script({held: {'worktree create': true}});
      const m = make();
      void m.start(THREAD);
      const pid = await heldCreate(fake);
      // Held until the script changes: still running when `stop` resolves,
      // unless `stop` waited for the release that ends a wait with no limit.
      const ranPastStop = m.stop(100).then(() => alive(pid));
      const release = setTimeout(() => fake.script({}), 20_000);
      try {
        assert.equal(await ranPastStop, true, 'stop waited for the command');
      } finally {
        clearTimeout(release);
      }
    }));

  it('keeps the mount listed until it has exited (S13.3)', () =>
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
