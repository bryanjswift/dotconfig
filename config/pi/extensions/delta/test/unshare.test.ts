// Making a shared thread private again (SPEC.md section 8.5). Success is
// reported only when Delta confirms it, and every message for an unshare that
// couldn't be confirmed says the thread may still be visible to the
// organization: the session never knows a thread wasn't shared from the Delta
// app or another session.

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import type {DeltaSession} from '../session.ts';
import {
  alive,
  allSent,
  FAST_TIMING,
  type FakeDelta,
  inside,
  privateSession,
  repoSettings,
  shown,
  simpleRun,
  stateFile,
  text,
  waitFor,
  withFake,
} from './helpers.ts';
import {holdCli, moveToNewThread} from './new-thread.ts';

const MAY_BE_VISIBLE = /may still be visible to your organization/;

async function uploaded(fake: FakeDelta, sessions: DeltaSession[]) {
  const {session, host} = privateSession(fake, sessions);
  simpleRun(session, host, 'hello', 'hi');
  const threadId = () => session.status().threadId ?? '';
  await waitFor(
    () =>
      session.status().queued === 0 && !!fake.state().threads[threadId()]?.url,
    'the first upload',
  );
  const id = threadId();
  // Shared from the Delta app, say.
  fake.update((s) => {
    const t = s.threads[id];
    if (t) t.visibility = 'organization';
  });
  return {session, threadId: id};
}

type Wrapped = (real: () => Promise<unknown>, n: number) => Promise<unknown>;

/** Replaces one of the session's `delta` commands with `fn` around it. */
function wrapCli(session: DeltaSession, name: string, fn: Wrapped): void {
  // biome-ignore lint/suspicious/noExplicitAny: replacing a CLI call
  const cli = (session as any).cli;
  const real = cli[name].bind(cli);
  let n = 0;
  cli[name] = (...args: unknown[]) => fn(() => real(...args), ++n);
}

const failed = (retryable: boolean) =>
  Promise.resolve({
    ok: false,
    error: {code: 'failed', message: 'it went wrong', retryable},
  });

const commands = [
  {name: '/delta unshare', run: (s: DeltaSession) => s.unshare()},
  {
    name: '/delta share private',
    run: (s: DeltaSession) => s.share({kind: 'private'}),
  },
];

for (const command of commands) {
  describe(`${command.name} that can't be confirmed`, () => {
    it('warns when Delta could not be asked beforehand (S8.5)', () =>
      withFake(async (fake, sessions) => {
        const {session} = await uploaded(fake, sessions);
        wrapCli(session, 'threadStatus', () => failed(false));
        const result = await command.run(session);
        assert.equal(result.ok, false);
        assert.match(result.message, /could not be asked/);
        assert.match(result.message, MAY_BE_VISIBLE);
      }));

    it('warns when Delta refused the unshare (S8.5)', () =>
      withFake(async (fake, sessions) => {
        const {session, threadId} = await uploaded(fake, sessions);
        wrapCli(session, 'threadUnshare', () => failed(false));
        const result = await command.run(session);
        assert.equal(result.ok, false);
        assert.match(result.message, /it went wrong/);
        assert.match(result.message, MAY_BE_VISIBLE);
        assert.equal(
          fake.state().threads[threadId]?.visibility,
          'organization',
        );
      }));

    it('warns when Delta could not be asked afterwards (S8.5)', () =>
      withFake(async (fake, sessions) => {
        const {session} = await uploaded(fake, sessions);
        wrapCli(session, 'threadStatus', (real) =>
          fake.calls().some((c) => c.includes('unshare'))
            ? failed(true)
            : real(),
        );
        const result = await command.run(session);
        assert.equal(result.ok, false);
        assert.match(result.message, /could not be asked to confirm/);
        assert.match(result.message, MAY_BE_VISIBLE);
      }));

    it('warns when pi shuts down before it is confirmed (S8.5)', () =>
      withFake(async (fake, sessions) => {
        const {session} = await uploaded(fake, sessions);
        wrapCli(session, 'threadStatus', async (real) => {
          await session.shutdown();
          return real();
        });
        const result = await command.run(session);
        assert.equal(result.ok, false);
        assert.match(result.message, /shutting down/);
        assert.match(result.message, MAY_BE_VISIBLE);
      }));
  });
}

describe('a session that moves to a new thread while making it private', () => {
  for (const command of commands) {
    it(`${command.name} gives the new thread nothing Delta says about the old one (S6.7, S8.9, S12.2)`, () =>
      withFake(async (fake, sessions) => {
        const {session, threadId: old} = await uploaded(fake, sessions);
        const oldUrl = fake.state().threads[old]?.url;
        assert.ok(oldUrl);
        let release = () => {};
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        let holding = false;
        // Delta's answer about the old thread is held back.
        wrapCli(session, 'threadStatus', async (real, n) => {
          if (n !== 1) return real();
          holding = true;
          const answer = await real();
          await released;
          return answer;
        });
        const running = command.run(session);
        await waitFor(() => holding, 'the old thread asked about');
        inside(session).restartInNewGeneration('sequence_gap');
        await waitFor(() => {
          const status = session.status();
          return (
            status.generation === 1 &&
            status.connection === 'connected' &&
            !!status.threadId
          );
        }, 'the new thread');
        const fresh = session.status().threadId;
        assert.notEqual(fresh, old);
        release();
        const result = await running;
        const status = session.status();
        assert.equal(status.threadId, fresh);
        assert.notEqual(status.url, oldUrl);
        assert.notEqual(status.visibility, 'organization');
        assert.notEqual(result.url, oldUrl);
        assert.equal(result.ok, false);
        assert.match(result.message, /continued in a new thread/);
        assert.match(result.message, MAY_BE_VISIBLE);
      }));
  }
});

describe('making a thread private while the session moves to a new thread', () => {
  /** Holds the `n`th status read about `old` after `thread unshare`. */
  const afterUnshare = (
    fake: FakeDelta,
    session: DeltaSession,
    old: string,
    n: number,
  ) => {
    let seen = 0;
    return holdCli(
      session,
      'threadStatus',
      (args) =>
        args[0] === old &&
        fake.calls().some((c) => c.includes('unshare')) &&
        ++seen === n,
    );
  };

  for (const command of commands) {
    it(`${command.name} says the old thread is private when Delta confirms it after the move (S6.7, S8.5, S8.9)`, () =>
      withFake(async (fake, sessions) => {
        const {session, threadId: old} = await uploaded(fake, sessions);
        const oldUrl = fake.state().threads[old]?.url;
        const confirmation = afterUnshare(fake, session, old, 1);
        const running = command.run(session);
        await waitFor(() => confirmation.holding, 'the confirmation asked');
        await moveToNewThread(session);
        confirmation.release();
        const result = await running;
        assert.equal(fake.state().threads[old]?.visibility, 'private');
        assert.equal(result.ok, false);
        assert.equal(result.url, undefined);
        assert.doesNotMatch(result.message, MAY_BE_VISIBLE);
        assert.match(
          result.message,
          new RegExp(
            `^Delta confirmed the earlier thread \\(${oldUrl}\\) private\\. This session has since continued in a new thread\\.`,
          ),
        );
      }));
  }

  it('/delta share private keeps a confirmation from before the move (S6.7, S8.5, S8.9)', () =>
    withFake(async (fake, sessions) => {
      const {session, threadId: old} = await uploaded(fake, sessions);
      // The read that waits for the link, after the confirmation.
      const link = afterUnshare(fake, session, old, 2);
      const running = session.share({kind: 'private'});
      await waitFor(() => link.holding, 'the link asked for');
      await moveToNewThread(session);
      link.release();
      const result = await running;
      assert.equal(result.ok, false);
      assert.doesNotMatch(result.message, MAY_BE_VISIBLE);
      assert.match(
        result.message,
        /^Delta confirmed the earlier thread \(.+\) private\. This session has since continued in a new thread\./,
      );
    }));

  it('/delta share private reports the move, not pi shutting down, and nothing of the new thread (S6.7, S8.5, S8.9)', () =>
    withFake(async (fake, sessions) => {
      const {session, threadId: old} = await uploaded(fake, sessions);
      const confirmation = afterUnshare(fake, session, old, 1);
      const running = session.share({kind: 'private'});
      await waitFor(() => confirmation.holding, 'the confirmation asked');
      await moveToNewThread(session);
      const down = session.shutdown();
      await waitFor(() => inside(session).stopped, 'stopped');
      confirmation.release();
      const result = await running;
      await down;
      assert.equal(result.ok, false);
      assert.equal(result.url, undefined);
      assert.equal(result.visibility, undefined);
      assert.doesNotMatch(result.message, /shutting down/);
      assert.match(result.message, /continued in a new thread/);
    }));
});

describe('unsharing says private only when Delta does', () => {
  async function uploaded(fake: FakeDelta, sessions: DeltaSession[]) {
    const result = privateSession(fake, sessions);
    const {session, host} = result;
    simpleRun(session, host, 'hello', 'hi');
    const threadId = () => session.status().threadId ?? '';
    await waitFor(
      () =>
        session.status().queued === 0 &&
        !!fake.state().threads[threadId()]?.url,
      'the first upload',
    );
    return {...result, threadId: threadId()};
  }

  /** Replaces the session's `thread status` with `fn` around the real one. */
  function wrapStatus(
    session: DeltaSession,
    fn: (real: () => Promise<unknown>, n: number) => Promise<unknown>,
  ): void {
    // biome-ignore lint/suspicious/noExplicitAny: replacing a CLI call
    const cli = (session as any).cli;
    const real = cli.threadStatus.bind(cli);
    let n = 0;
    cli.threadStatus = (...args: unknown[]) => fn(() => real(...args), ++n);
  }

  it('never says private again with the thread visible to the organization (S8.5)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, threadId} = await uploaded(fake, sessions);
      // Shared from elsewhere right after the session asked.
      wrapStatus(session, (real, n) => {
        if (n === 2) {
          fake.update((s) => {
            const t = s.threads[threadId];
            if (t) t.visibility = 'organization';
          });
        }
        return real();
      });
      const result = await session.unshare();
      assert.equal(result.ok, true, result.message);
      assert.match(result.message, /private again/);
      assert.equal(result.visibility, 'private');
    });
  });

  it('unshares an uploaded thread whose status gives no visibility (S8.5)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, threadId} = await uploaded(fake, sessions);
      fake.update((s) => {
        const t = s.threads[threadId];
        if (t) t.visibility = 'organization';
      });
      fake.script({noVisibility: true});
      const result = await session.unshare();
      assert.equal(result.ok, true, result.message);
      assert.equal(fake.calls().filter((c) => c.includes('unshare')).length, 1);
      assert.equal(fake.state().threads[threadId]?.visibility, 'private');
    });
  });

  it('does not say private when the read after unsharing fails (S8.5)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, threadId} = await uploaded(fake, sessions);
      fake.update((s) => {
        const t = s.threads[threadId];
        if (t) t.visibility = 'organization';
      });
      wrapStatus(session, async (real) => {
        if (fake.calls().some((c) => c.includes('unshare'))) {
          return {
            ok: false,
            error: {code: 'failed', message: 'unreachable', retryable: true},
          };
        }
        return real();
      });
      const result = await session.unshare();
      assert.equal(result.ok, false);
      assert.match(result.message, /could not be asked to confirm/);
      assert.match(result.message, /\/delta unshare/);
    });
  });
});

describe('a thread shared from outside this session', () => {
  it('is really unshared by unshare, whatever the session remembers (S8.5)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'hello', 'hi');
      await waitFor(
        () =>
          session.status().connection === 'connected' &&
          session.status().queued === 0,
        'synced',
      );
      const threadId = session.status().threadId ?? '';
      // As the Delta app or another session would.
      fake.update((s) => {
        const t = s.threads[threadId];
        if (t) t.visibility = 'organization';
      });
      const result = await session.unshare();
      assert.equal(result.ok, true);
      assert.ok(fake.calls().some((c) => c.includes('unshare')));
      assert.equal(fake.state().threads[threadId]?.visibility, 'private');
    });
  });
});

describe('making a thread private again', () => {
  it('unshares when the visibility is not reported yet (S8.5)', async () => {
    await withFake(async (fake, sessions) => {
      repoSettings(fake, {mode: 'organization'});
      fake.script({noVisibility: true});
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'org', 'work');
      await waitFor(() => session.status().queued === 0, 'drained');
      const threadId = fake.threadOf('session-1') ?? '';
      assert.equal(fake.state().threads[threadId]?.visibility, 'organization');
      const result = await session.share({kind: 'private'});
      assert.equal(result.ok, true, result.message);
      assert.ok(fake.calls().some((c) => c.includes('unshare')));
      assert.equal(fake.state().threads[threadId]?.visibility, 'private');
      assert.equal(stateFile(fake).visibilityChoice, 'private');
    });
  });

  it('waits for the upload before unsharing an organization thread (S8.5)', async () => {
    await withFake(async (fake, sessions) => {
      repoSettings(fake, {mode: 'organization'});
      fake.script({uploadDelayMs: 1500});
      const {session, host} = privateSession(fake, sessions);
      await waitFor(() => session.status().mode === 'organization', 'mode');
      simpleRun(session, host, 'org', 'work');
      await waitFor(() => session.status().queued === 0, 'drained');
      const threadId = fake.threadOf('session-1') ?? '';
      const result = await session.share({kind: 'private'});
      assert.equal(result.ok, true, result.message);
      assert.equal(result.visibility, 'private');
      assert.match(result.url ?? '', /delta\.dev\/join/);
      assert.equal(fake.state().threads[threadId]?.visibility, 'private');
      assert.equal(
        fake.calls().filter((c) => c.includes('unshare')).length,
        1,
        'unshared once, after the upload',
      );
    });
  });

  it('says plainly when the thread could not be confirmed private (S8.5)', async () => {
    await withFake(async (fake, sessions) => {
      repoSettings(fake, {mode: 'organization'});
      fake.script({uploadDelayMs: 60_000});
      const {session, host} = privateSession(fake, sessions, {
        timing: {...FAST_TIMING, uploadWaitMs: 600},
      });
      await waitFor(() => session.status().mode === 'organization', 'mode');
      simpleRun(session, host, 'org', 'work');
      await waitFor(() => session.status().queued === 0, 'drained');
      const result = await session.share({kind: 'private'});
      assert.equal(result.ok, false);
      assert.match(result.message, /could not be confirmed private/);
      assert.match(result.message, /\/delta share private/);
      assert.equal(stateFile(fake).visibilityChoice, 'private');
    });
  });
});

describe('/delta unshare of a thread shared with people', () => {
  it('keeps syncing and keeps who was invited, and says both (S8.7)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'before', 'the first answer');
      await allSent(session);
      await waitFor(
        () => session.status().mount.state === 'mounted',
        'the checkout mounted',
      );
      const people = ['a@example.com', 'b@example.com'];
      assert.equal(
        (await session.share({kind: 'emails', emails: people})).ok,
        true,
      );
      assert.equal((await session.share({kind: 'organization'})).ok, true);
      const id = session.status().threadId as string;
      const thread = () => fake.state().threads[id];
      // The control: Delta has both people invited, the thread visible to
      // the organization, and the session's processes running.
      assert.deepEqual(thread()?.invited, people);
      assert.equal(thread()?.visibility, 'organization');
      const running = () => {
        const {pids} = fake.state();
        return [...pids.watch, ...pids.append, ...pids.mount].filter(alive);
      };
      const before = running();
      assert.equal(before.length, 3, text(fake.state().pids));
      const asked = fake.calls().length;

      const result = await session.unshare();
      assert.equal(result.ok, true, result.message);
      assert.match(result.message, /private again/);
      assert.match(result.message, /Invited people keep access/);
      assert.match(result.message, /syncing continues/);
      assert.equal(thread()?.visibility, 'private');
      assert.deepEqual(thread()?.invited, people);
      // Delta was asked only about the thread and to unshare it.
      for (const call of fake.calls().slice(asked)) {
        const command = call.filter((a) => a !== '--json').slice(0, 2);
        assert.ok(
          ['thread status', 'thread unshare'].includes(command.join(' ')),
          text(call),
        );
      }

      // Syncing goes on: not paused, the same processes, and the next run
      // reaches the thread.
      assert.equal(session.status().paused, false);
      assert.deepEqual(running(), before);
      simpleRun(session, host, 'after', 'still syncing');
      await allSent(session);
      assert.ok(shown(fake).includes('still syncing'), text(shown(fake)));
      assert.equal(session.status().mount.state, 'mounted');
    }));
});
