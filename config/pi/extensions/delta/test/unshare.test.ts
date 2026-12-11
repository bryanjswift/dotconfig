// Every message for an unshare that couldn't be confirmed says the thread may
// still be visible to the organization (S8.5): the session never knows a
// thread wasn't shared from the Delta app or another session.
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import type {DeltaSession} from '../session.ts';
import {
  type FakeDelta,
  privateSession,
  simpleRun,
  waitFor,
  withFake,
} from './helpers.ts';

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
  describe(`${command.name} that can't be confirmed (R5-4)`, () => {
    it('warns when Delta could not be asked beforehand', () =>
      withFake(async (fake, sessions) => {
        const {session} = await uploaded(fake, sessions);
        wrapCli(session, 'threadStatus', () => failed(false));
        const result = await command.run(session);
        assert.equal(result.ok, false);
        assert.match(result.message, /could not be asked/);
        assert.match(result.message, MAY_BE_VISIBLE);
      }));

    it('warns when Delta refused the unshare', () =>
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

    it('warns when Delta could not be asked afterwards', () =>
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

    it('warns when pi shuts down before it is confirmed', () =>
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
