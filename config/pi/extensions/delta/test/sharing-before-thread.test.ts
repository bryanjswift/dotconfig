// The sharing commands before the session has a thread (SPEC.md S8.10), and
// what a share that fails once the thread exists says (S12.4). Sharing an
// existing thread is in `sharing.test.ts`, unsharing it in `unshare.test.ts`.

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import type {DeltaSession, ShareTarget} from '../session.ts';
import {
  CHOOSE_ORGANIZATION,
  CHOOSE_PRIVATE,
  formatStatus,
  runDeltaCommand,
} from '../slash.ts';
import {
  type FakeDelta,
  inside,
  privateSession,
  type RecordingHost,
  repoSettings,
  simpleRun,
  stateFile,
  waitFor,
  withFake,
} from './helpers.ts';
import {holdCli} from './new-thread.ts';

type Mode = 'manual' | 'private' | 'organization';
type Visibility = 'private' | 'organization';

/** "a private" or "an organization", for a test's title. */
const article = (mode: Mode) =>
  `${mode === 'organization' ? 'an' : 'a'} ${mode}`;

/** The visibility a session in `mode` gives its threads by itself. */
const byMode = (mode: Mode): Visibility =>
  mode === 'organization' ? 'organization' : 'private';

const AUDIENCE = {
  private: 'private',
  organization: 'visible to your organization',
};

/** A session in a checkout whose setting is `mode`. */
async function start(fake: FakeDelta, sessions: DeltaSession[], mode: Mode) {
  repoSettings(fake, {mode});
  const started = privateSession(fake, sessions);
  await waitFor(() => started.session.status().mode === mode, 'the mode');
  return started;
}

/**
 * Makes Delta unreachable, and gives the session something to send. A
 * session that syncs by its mode tries to, and is left counting itself
 * offline between tries.
 */
async function unreachable(
  fake: FakeDelta,
  session: DeltaSession,
  host: RecordingHost,
  mode: Mode,
): Promise<void> {
  fake.script({offline: true});
  simpleRun(session, host, 'hello', 'hi');
  if (mode === 'manual') return;
  await waitFor(() => inside(session).conn === 'offline', 'offline');
}

/** The visibility Delta gave the session's thread, once there is one. */
async function threadVisibility(fake: FakeDelta, session: DeltaSession) {
  await waitFor(() => !!session.status().threadId, 'the thread');
  const threadId = session.status().threadId ?? '';
  return fake.state().threads[threadId]?.visibility;
}

/** The visibility each `thread create` was asked for, in order. */
const createdWith = (fake: FakeDelta) =>
  fake
    .calls()
    .filter((c) => c.includes('create') && c.includes('--visibility'))
    .map((c) => c[c.indexOf('--visibility') + 1]);

const asked = (fake: FakeDelta, command: string) =>
  fake.calls().some((c) => c.includes(command));

/**
 * Runs `/delta <args>` with a UI that picks `choice` in the share dialog
 * and confirms; what it showed, as a result.
 */
async function slash(session: DeltaSession, args: string, choice?: string) {
  const shown: {message: string; level: string}[] = [];
  await runDeltaCommand(args, session, {
    hasUI: true,
    select: async () => choice,
    confirm: async () => true,
    show: (message, level) => shown.push({message, level}),
  });
  const last = shown.at(-1);
  assert.ok(last);
  return {ok: last.level === 'info', message: last.message};
}

const NO_THREAD_YET = 'This session has no Delta thread yet.';
const UNSHARED = {
  private: `${NO_THREAD_YET} A thread it creates from now on will be private.`,
  organization: `${NO_THREAD_YET} A thread it creates from now on will be private, although this repository's setting would otherwise share it with your organization.`,
  manual: `${NO_THREAD_YET} A thread it creates from now on will be private. This command doesn't start syncing; /delta share does.`,
};
const CREATING =
  'This session is creating its Delta thread now and asked for it to be visible to your organization. The choice of private is saved for threads it creates from now on. Run /delta unshare again once /delta status shows a thread.';

describe('/delta unshare before the session has a thread', () => {
  for (const mode of ['private', 'organization'] as const) {
    it(`in ${article(mode)} session with Delta reachable, succeeds, and the thread the session then creates is asked for as private (S8.10)`, () =>
      withFake(async (fake, sessions) => {
        const {session, host} = await start(fake, sessions, mode);
        await waitFor(() => session.status().connection === 'idle', 'idle');
        const result = await session.unshare();
        assert.equal(result.ok, true, result.message);
        assert.equal(result.message, UNSHARED[mode]);
        assert.equal(stateFile(fake).visibilityChoice, 'private');
        assert.ok(!asked(fake, 'unshare'));
        simpleRun(session, host, 'hello', 'hi');
        assert.equal(await threadVisibility(fake, session), 'private');
        assert.deepEqual(createdWith(fake), ['private']);
      }));

    it(`in ${article(mode)} session with Delta out of reach, succeeds, and the thread the session creates by itself once Delta can be reached is asked for as private (S8.10)`, () =>
      withFake(async (fake, sessions) => {
        const {session, host} = await start(fake, sessions, mode);
        await unreachable(fake, session, host, mode);
        const result = await session.unshare();
        assert.equal(result.ok, true, result.message);
        assert.equal(result.message, UNSHARED[mode]);
        assert.equal(stateFile(fake).visibilityChoice, 'private');
        fake.script({});
        assert.equal(await threadVisibility(fake, session), 'private');
        assert.deepEqual(createdWith(fake), ['private']);
        assert.ok(!asked(fake, 'unshare'));
      }));
  }

  it("in a manual session, succeeds, says it doesn't start syncing, and a later /delta share a@example.com creates a private thread (S8.10)", () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await start(fake, sessions, 'manual');
      simpleRun(session, host, 'hello', 'hi');
      const result = await session.unshare();
      assert.equal(result.ok, true, result.message);
      assert.equal(result.message, UNSHARED.manual);
      // Where a session that syncs would create its thread: here nothing.
      assert.equal(await inside(session).connect(), false);
      assert.deepEqual(createdWith(fake), []);
      // Inviting people leaves the saved choice as it was.
      const invited = await slash(session, 'share a@example.com');
      assert.equal(invited.ok, true, invited.message);
      assert.deepEqual(createdWith(fake), ['private']);
      assert.equal(await threadVisibility(fake, session), 'private');
    }));

  it('in a manual session that a failed /delta share asked to sync, succeeds without saying it doesn’t start syncing (S8.10)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await start(fake, sessions, 'manual');
      await unreachable(fake, session, host, 'manual');
      const shared = await slash(session, 'share org');
      assert.equal(shared.ok, false);
      const result = await session.unshare();
      assert.equal(result.ok, true, result.message);
      assert.equal(result.message, UNSHARED.private);
      fake.script({});
      assert.equal(await threadVisibility(fake, session), 'private');
      assert.deepEqual(createdWith(fake), ['private']);
    }));

  it('in an organization session, makes /delta status show private as the saved choice for new threads (S8.10, S12.2)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await start(fake, sessions, 'organization');
      await waitFor(() => session.status().connection === 'idle', 'idle');
      const plain = formatStatus(await session.refreshStatus());
      assert.doesNotMatch(plain, /^New threads:/m);
      await session.unshare();
      const before = formatStatus(await session.refreshStatus());
      assert.match(before, /^Visibility: no thread yet$/m);
      assert.match(before, /^New threads: private, by your choice$/m);
      simpleRun(session, host, 'hello', 'hi');
      await uploaded(fake, session);
      const after = formatStatus(await session.refreshStatus());
      assert.match(after, /^Visibility: private$/m);
      assert.match(after, /^New threads: private, by your choice$/m);
    }));

  it('in a private session, leaves /delta status without a saved choice: it is what the mode gives (S8.10, S12.2)', () =>
    withFake(async (fake, sessions) => {
      const {session} = await start(fake, sessions, 'private');
      await waitFor(() => session.status().connection === 'idle', 'idle');
      await session.unshare();
      assert.equal(stateFile(fake).visibilityChoice, 'private');
      const status = formatStatus(await session.refreshStatus());
      assert.match(status, /^Visibility: no thread yet$/m);
      assert.doesNotMatch(status, /^New threads:/m);
    }));

  it('while a creation asked for as visible to the organization is outstanding, fails each time it is run, and once the creation has returned unshares the thread as for any thread (S8.5, S8.10)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await start(fake, sessions, 'organization');
      const create = holdCli(session, 'threadCreate', () => true);
      simpleRun(session, host, 'hello', 'hi');
      await waitFor(() => create.holding, 'the thread being created');
      assert.match(
        formatStatus(session.status()),
        /^Thread: none yet \(creating a thread, asked for as visible to your organization\)$/m,
      );
      for (const _ of [1, 2]) {
        const result = await session.unshare();
        assert.equal(result.ok, false);
        assert.equal(result.message, CREATING);
      }
      assert.equal(stateFile(fake).visibilityChoice, 'private');
      create.release();
      // Asked for before the choice (issue #86).
      assert.equal(await threadVisibility(fake, session), 'organization');
      assert.equal(session.status().creating, undefined);
      const threadId = session.status().threadId ?? '';
      await uploaded(fake, session);
      const result = await session.unshare();
      assert.equal(result.ok, true, result.message);
      assert.equal(
        result.message,
        'The thread is private again. Invited people keep access, and syncing continues.',
      );
      assert.equal(session.status().threadId, threadId);
      assert.equal(fake.state().threads[threadId]?.visibility, 'private');
    }));

  it('in a paused organization session whose /delta share is creating the thread, fails (S8.10)', () =>
    withFake(async (fake, sessions) => {
      const {session} = await start(fake, sessions, 'organization');
      assert.equal(session.pause().ok, true);
      const create = holdCli(session, 'threadCreate', () => true);
      const sharing = slash(session, 'share a@example.com');
      await waitFor(() => create.holding, 'the thread being created');
      assert.equal(session.status().connection, 'paused');
      const result = await session.unshare();
      assert.equal(result.ok, false);
      assert.equal(result.message, CREATING);
      create.release();
      const shared = await sharing;
      assert.equal(shared.ok, true, shared.message);
      assert.equal(session.status().creating, undefined);
      assert.deepEqual(createdWith(fake), ['organization']);
    }));
});

/** What a `/delta share` that ends with no thread says of the saved choice. */
const saved = (visibility: Visibility) =>
  `A thread this session creates from now on will be ${AUDIENCE[visibility]}; it may create one without /delta share being run again.${visibility === 'organization' ? ' /delta unshare chooses private instead.' : ''}`;

/** The lead of that message while Delta can't be reached. */
const UNREACHABLE =
  "Delta can't be reached (thread contract: disconnected). This session still has no thread.";

const TARGETS = [
  {kind: 'private', args: 'share private', choice: CHOOSE_PRIVATE},
  {kind: 'organization', args: 'share org', choice: CHOOSE_ORGANIZATION},
] as const;

describe('/delta share before the session has a thread', () => {
  for (const mode of ['manual', 'private', 'organization'] as const) {
    for (const target of TARGETS) {
      for (const dialog of [false, true]) {
        const how = dialog
          ? 'chosen in the dialog'
          : `as /delta ${target.args}`;
        const run = (session: DeltaSession) =>
          dialog
            ? slash(session, 'share', target.choice)
            : slash(session, target.args);

        it(`${target.kind}, ${how}, in ${article(mode)} session creates the thread at once, asked for with that visibility (S8.4, S8.10)`, () =>
          withFake(async (fake, sessions) => {
            const {session} = await start(fake, sessions, mode);
            if (mode !== 'manual') {
              await waitFor(
                () => session.status().connection === 'idle',
                'idle',
              );
            }
            const result = await run(session);
            assert.equal(result.ok, true, result.message);
            assert.ok(session.status().threadId);
            assert.deepEqual(createdWith(fake), [target.kind]);
          }));

        it(`${target.kind}, ${how}, in ${article(mode)} session with Delta out of reach, fails, and the session creates the thread by itself once Delta can be reached, asked for with that visibility (S8.10)`, () =>
          withFake(async (fake, sessions) => {
            const {session, host} = await start(fake, sessions, mode);
            await unreachable(fake, session, host, mode);
            const result = await run(session);
            assert.equal(result.ok, false);
            assert.equal(
              result.message,
              `${UNREACHABLE} ${saved(target.kind)}`,
            );
            assert.equal(session.status().threadId, undefined);
            assert.equal(stateFile(fake).visibilityChoice, target.kind);
            fake.script({});
            assert.equal(await threadVisibility(fake, session), target.kind);
            assert.deepEqual(createdWith(fake), [target.kind]);
          }));
      }
    }

    it(`as /delta share a@example.com, in ${article(mode)} session with Delta out of reach, fails, invites nobody, and the session creates the thread by itself once Delta can be reached, asked for as ${byMode(mode)} (S8.10)`, () =>
      withFake(async (fake, sessions) => {
        const {session, host} = await start(fake, sessions, mode);
        await unreachable(fake, session, host, mode);
        const result = await slash(session, 'share a@example.com');
        assert.equal(result.ok, false);
        assert.equal(
          result.message,
          `${UNREACHABLE} Nobody was invited. ${saved(byMode(mode))} Run /delta share again to invite a@example.com once the thread exists.`,
        );
        fake.script({});
        assert.equal(await threadVisibility(fake, session), byMode(mode));
        assert.deepEqual(createdWith(fake), [byMode(mode)]);
        assert.ok(!asked(fake, 'invite'));
      }));
  }

  for (const mode of ['manual', 'private'] as const) {
    it(`as /delta share org, in ${article(mode)} session with Delta out of reach, makes /delta status show the organization as the saved choice for new threads (S8.10, S12.2)`, () =>
      withFake(async (fake, sessions) => {
        const {session, host} = await start(fake, sessions, mode);
        await unreachable(fake, session, host, mode);
        await slash(session, 'share org');
        const status = formatStatus(session.status());
        assert.match(status, /^Visibility: no thread yet$/m);
        assert.match(
          status,
          /^New threads: visible to your organization, by your choice$/m,
        );
      }));
  }

  it('that fails after a /delta unshare made during its creation says what is saved now (S8.10)', () =>
    withFake(async (fake, sessions) => {
      const {session} = await start(fake, sessions, 'private');
      await waitFor(() => session.status().connection === 'idle', 'idle');
      const create = holdCli(
        session,
        'threadCreate',
        () => true,
        async () => ({
          ok: false,
          error: {code: 'failed', message: 'disconnected', retryable: true},
        }),
      );
      const sharing = slash(session, 'share org');
      await waitFor(() => create.holding, 'the thread being created');
      const unshared = await session.unshare();
      assert.equal(unshared.message, CREATING);
      create.release();
      const result = await sharing;
      assert.equal(result.ok, false);
      assert.equal(
        result.message,
        `Delta can't be reached (thread create: disconnected). This session still has no thread. ${saved('private')}`,
      );
    }));

  it("that Delta refuses gives delta's reason as it ends, without a full stop added after other punctuation (S8.10)", () =>
    withFake(async (fake, sessions) => {
      const {session} = await start(fake, sessions, 'private');
      await waitFor(() => session.status().connection === 'idle', 'idle');
      failing(session, 'threadCreate', 'Not allowed! ', false);
      const result = await slash(session, 'share private');
      assert.equal(result.ok, false);
      assert.equal(
        result.message,
        `thread create: Not allowed! ${saved('private')}`,
      );
    }));
});

/** The session's `delta` command `name` fails with `message`. */
function failing(
  session: DeltaSession,
  name: string,
  message: string,
  retryable: boolean,
): void {
  const cli = inside(session).cli;
  cli[name] = async () => ({
    ok: false,
    error: {code: 'failed', message, retryable},
  });
}

/** Waits until everything is sent and Delta has given the thread a link. */
async function uploaded(fake: FakeDelta, session: DeltaSession) {
  await waitFor(
    () =>
      session.status().connection === 'connected' &&
      session.status().queued === 0 &&
      !!fake.state().threads[session.status().threadId ?? '']?.url,
    'synced',
  );
}

/** A private session whose thread exists and is uploaded. */
async function withThread(fake: FakeDelta, sessions: DeltaSession[]) {
  const started = await start(fake, sessions, 'private');
  simpleRun(started.session, started.host, 'hello', 'hi');
  await uploaded(fake, started.session);
  return started;
}

/** What `delta` said in the run against Delta, full stop included. */
const CREDENTIALS = 'Cloud could not validate saved credentials.';

describe('a share that fails once the thread exists', () => {
  const targets: {name: string; target: ShareTarget; what: string}[] = [
    {
      name: 'sharing with the organization',
      target: {kind: 'organization'},
      what: 'Sharing the thread with your organization',
    },
    {
      name: 'an invitation',
      target: {kind: 'emails', emails: ['a@example.com']},
      what: 'The invitation',
    },
  ];
  for (const {name, target, what} of targets) {
    const command =
      target.kind === 'organization' ? 'threadShare' : 'threadInvite';

    it(`${name} with Delta out of reach says so first, and that it wasn't confirmed (S12.4)`, () =>
      withFake(async (fake, sessions) => {
        const {session} = await withThread(fake, sessions);
        fake.script({offline: true});
        await waitFor(
          () => session.status().connection === 'offline',
          'offline',
        );
        failing(session, command, CREDENTIALS, true);
        const result = await session.share(target);
        assert.equal(result.ok, false);
        assert.equal(
          result.message,
          `Delta can't be reached (Cloud could not validate saved credentials). ${what} wasn't confirmed. Run /delta share again when Delta can be reached. /delta status says who can see the thread.`,
        );
      }));

    it(`${name} that Delta refuses while it counts as out of reach gives delta's reason, not that it can't be reached (S12.4)`, () =>
      withFake(async (fake, sessions) => {
        const {session} = await withThread(fake, sessions);
        fake.script({offline: true});
        await waitFor(
          () => session.status().connection === 'offline',
          'offline',
        );
        failing(session, command, 'Delta refused this.', false);
        const result = await session.share(target);
        assert.equal(result.ok, false);
        const verb =
          target.kind === 'organization'
            ? 'share the thread with your organization'
            : 'send the invitation';
        assert.equal(
          result.message,
          `Delta could not ${verb} (Delta refused this). /delta status says who can see the thread.`,
        );
      }));

    it(`${name} while connected gives delta's reason, with one full stop (S12.4)`, () =>
      withFake(async (fake, sessions) => {
        const {session} = await withThread(fake, sessions);
        failing(session, command, 'Delta refused this.', false);
        const result = await session.share(target);
        assert.equal(session.status().connection, 'connected');
        assert.equal(result.ok, false);
        const verb =
          target.kind === 'organization'
            ? 'share the thread with your organization'
            : 'send the invitation';
        assert.equal(
          result.message,
          `Delta could not ${verb} (Delta refused this). /delta status says who can see the thread.`,
        );
      }));
  }

  it("unsharing gives delta's reason with one full stop (S8.5)", () =>
    withFake(async (fake, sessions) => {
      const {session} = await withThread(fake, sessions);
      failing(session, 'threadStatus', 'Delta refused this.', false);
      const result = await session.unshare();
      assert.equal(result.ok, false);
      assert.match(result.message, /\(Delta refused this\), so the thread/);
      assert.match(result.message, /may still be visible to your organization/);
    }));
});
