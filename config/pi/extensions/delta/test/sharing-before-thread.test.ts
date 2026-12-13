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
  type SlashUI,
} from '../slash.ts';
import {
  FAST_TIMING,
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

/** "a private" or "an organization", for a test's title. */
const article = (mode: Mode) =>
  `${mode === 'organization' ? 'an' : 'a'} ${mode}`;

const MAY_BE_VISIBLE = /may still be visible to your organization/;

/**
 * A session in a checkout whose setting is `mode`. It tries to reconnect
 * only when a test makes it, so a session that has found Delta out of reach
 * stays so until then.
 */
async function start(fake: FakeDelta, sessions: DeltaSession[], mode: Mode) {
  repoSettings(fake, {mode});
  const started = privateSession(fake, sessions, {
    timing: {...FAST_TIMING, reconnectDelayMs: 60_000, reconnectMaxMs: 60_000},
  });
  await waitFor(() => started.session.status().mode === mode, 'the mode');
  return started;
}

/**
 * Makes Delta unreachable. A session that syncs by its mode tries to send
 * something, and is left counting itself offline between tries.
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

/** Delta can be reached again, and the session tries at once. */
function reachable(fake: FakeDelta, session: DeltaSession): void {
  fake.script({});
  session.resume();
}

/** The visibility Delta gave the session's thread, once there is one. */
async function threadVisibility(fake: FakeDelta, session: DeltaSession) {
  await waitFor(() => !!session.status().threadId, 'the thread');
  const threadId = session.status().threadId ?? '';
  return fake.state().threads[threadId]?.visibility;
}

const asked = (fake: FakeDelta, command: string) =>
  fake.calls().some((c) => c.includes(command));

const NO_THREAD_YET = {
  manual:
    'This session has no Delta thread yet, and makes none until /delta share. The thread made then is private unless you share it with your organization.',
  private:
    'This session has no Delta thread yet. The thread it makes will be private.',
  organization:
    "This session has no Delta thread yet. The thread it makes will be private, although this repository's setting shares threads with your organization.",
};

describe('/delta unshare before the session has a thread', () => {
  for (const mode of ['private', 'organization'] as const) {
    for (const offline of [false, true]) {
      const state = offline ? 'Delta out of reach' : 'Delta reachable';
      it(`in ${article(mode)} session with ${state}, succeeds and the thread made later is private (S8.10)`, () =>
        withFake(async (fake, sessions) => {
          const {session, host} = await start(fake, sessions, mode);
          if (offline) await unreachable(fake, session, host, mode);
          else
            await waitFor(() => session.status().connection === 'idle', 'idle');
          const result = await session.unshare();
          assert.equal(result.ok, true, result.message);
          assert.equal(result.message, NO_THREAD_YET[mode]);
          assert.doesNotMatch(result.message, /confirmed/);
          assert.equal(stateFile(fake).visibilityChoice, 'private');
          assert.ok(!asked(fake, 'unshare'));
          if (offline) reachable(fake, session);
          else simpleRun(session, host, 'hello', 'hi');
          assert.equal(await threadVisibility(fake, session), 'private');
          assert.ok(!asked(fake, 'unshare'));
        }));
    }
  }

  for (const offline of [false, true]) {
    const state = offline ? 'Delta out of reach' : 'Delta reachable';
    it(`in a manual session with ${state}, succeeds, makes no thread, and the thread /delta share makes is private (S8.10)`, () =>
      withFake(async (fake, sessions) => {
        const {session, host} = await start(fake, sessions, 'manual');
        if (offline) await unreachable(fake, session, host, 'manual');
        const result = await session.unshare();
        assert.equal(result.ok, true, result.message);
        assert.equal(result.message, NO_THREAD_YET.manual);
        assert.equal(stateFile(fake).visibilityChoice, 'private');
        assert.ok(!asked(fake, 'create'));
        assert.equal(session.status().connection, 'manual');
        fake.script({});
        // Inviting people leaves the choice as it was.
        const invited = await session.share({
          kind: 'emails',
          emails: ['a@example.com'],
        });
        assert.equal(invited.ok, true, invited.message);
        assert.equal(await threadVisibility(fake, session), 'private');
      }));
  }

  it('in an organization session, /delta status says the thread will be, and then is, private by your choice (S8.10, S12.2)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await start(fake, sessions, 'organization');
      await waitFor(() => session.status().connection === 'idle', 'idle');
      const plain = formatStatus(await session.refreshStatus());
      assert.match(plain, /^Visibility: no thread yet$/m);
      await session.unshare();
      const before = formatStatus(await session.refreshStatus());
      assert.match(before, /^Mode: organization /m);
      assert.match(
        before,
        /^Visibility: no thread yet \(it will be private, by your choice\)$/m,
      );
      simpleRun(session, host, 'hello', 'hi');
      assert.equal(await threadVisibility(fake, session), 'private');
      await uploaded(fake, session);
      const after = formatStatus(await session.refreshStatus());
      assert.match(after, /^Mode: organization /m);
      assert.match(after, /^Visibility: private, by your choice$/m);
    }));

  it('in a private session, /delta status names no choice: the thread would be private anyway (S8.10, S12.2)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await start(fake, sessions, 'private');
      await waitFor(() => session.status().connection === 'idle', 'idle');
      await session.unshare();
      const before = formatStatus(await session.refreshStatus());
      assert.match(before, /^Visibility: no thread yet$/m);
      simpleRun(session, host, 'hello', 'hi');
      await threadVisibility(fake, session);
      await uploaded(fake, session);
      const after = formatStatus(await session.refreshStatus());
      assert.match(after, /^Visibility: private$/m);
    }));

  it('while an organization session may be creating its thread, says it may still be visible to the organization (S8.5, S8.10)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await start(fake, sessions, 'organization');
      const create = holdCli(session, 'threadCreate', () => true);
      simpleRun(session, host, 'hello', 'hi');
      await waitFor(() => create.holding, 'the thread being created');
      const result = await session.unshare();
      assert.equal(result.ok, false);
      assert.match(result.message, MAY_BE_VISIBLE);
      assert.match(result.message, /Run \/delta unshare again/);
      assert.equal(stateFile(fake).visibilityChoice, 'private');
      assert.match(
        formatStatus(session.status()),
        /^Visibility: no thread yet$/m,
      );
      create.release();
      // Asked for before the choice: the organization's.
      assert.equal(await threadVisibility(fake, session), 'organization');
    }));
});

/** `/delta share` with a dialog that picks `choice` and confirms it. */
async function shareByDialog(session: DeltaSession, choice: string) {
  const shown: {message: string; level: string}[] = [];
  const ui: SlashUI = {
    hasUI: true,
    select: async () => choice,
    confirm: async () => true,
    show: (message, level) => shown.push({message, level}),
  };
  await runDeltaCommand('share', session, ui);
  const [last] = shown;
  assert.ok(last);
  return {ok: last.level === 'info', message: last.message};
}

/** What a `/delta share` that made no thread offline says, as a pattern. */
function keptOffline(rest: string): RegExp {
  const literal = (t: string) => t.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  return new RegExp(
    `^Delta can't be reached, so no thread was made \\([^)]+\\)\\. ${literal(rest)}$`,
  );
}

const LATER =
  'this session makes its thread when it can connect to Delta, without /delta share being run again, and the thread will be';

const KEPT = {
  private: `Your choice is kept: ${LATER} private.`,
  organization: `Your choice is kept: ${LATER} visible to your organization. /delta unshare chooses private instead.`,
};

const TARGETS = [
  {kind: 'private', choice: CHOOSE_PRIVATE},
  {kind: 'organization', choice: CHOOSE_ORGANIZATION},
] as const;

describe('/delta share before the session has a thread', () => {
  for (const mode of ['manual', 'private', 'organization'] as const) {
    for (const target of TARGETS) {
      for (const dialog of [false, true]) {
        const how = dialog ? 'chosen in the dialog' : 'given as an argument';
        const run = (session: DeltaSession) =>
          dialog
            ? shareByDialog(session, target.choice)
            : session.share({kind: target.kind} as ShareTarget);

        it(`${target.kind}, ${how}, in ${article(mode)} session creates the thread now with that visibility (S8.4, S8.10)`, () =>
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
            assert.equal(await threadVisibility(fake, session), target.kind);
          }));

        it(`${target.kind}, ${how}, in ${article(mode)} session with Delta out of reach fails, and the thread made later has that visibility (S8.10)`, () =>
          withFake(async (fake, sessions) => {
            const {session, host} = await start(fake, sessions, mode);
            await unreachable(fake, session, host, mode);
            const result = await run(session);
            assert.equal(result.ok, false);
            assert.match(result.message, keptOffline(KEPT[target.kind]));
            assert.equal(session.status().threadId, undefined);
            assert.equal(stateFile(fake).visibilityChoice, target.kind);
            reachable(fake, session);
            assert.equal(await threadVisibility(fake, session), target.kind);
          }));
      }
    }

    // The visibility the session gives a thread by its mode.
    const visibility = mode === 'organization' ? 'organization' : 'private';
    it(`to people by address, in ${article(mode)} session with Delta out of reach, fails, invites nobody, and the thread made later is ${visibility} (S8.10)`, () =>
      withFake(async (fake, sessions) => {
        const {session, host} = await start(fake, sessions, mode);
        await unreachable(fake, session, host, mode);
        const result = await session.share({
          kind: 'emails',
          emails: ['a@example.com'],
        });
        assert.equal(result.ok, false);
        const will =
          visibility === 'organization'
            ? 'visible to your organization'
            : 'private';
        assert.match(
          result.message,
          keptOffline(
            `Nobody was invited. This session makes its thread when it can connect to Delta, without /delta share being run again, and the thread will be ${will}. Run /delta share again to invite a@example.com once the thread exists.`,
          ),
        );
        reachable(fake, session);
        assert.equal(await threadVisibility(fake, session), visibility);
        assert.ok(!asked(fake, 'invite'));
      }));
  }

  for (const mode of ['manual', 'private'] as const) {
    it(`with the organization, in ${article(mode)} session with Delta out of reach, makes /delta status say the thread will be visible to the organization (S8.10, S12.2)`, () =>
      withFake(async (fake, sessions) => {
        const {session, host} = await start(fake, sessions, mode);
        await unreachable(fake, session, host, mode);
        await session.share({kind: 'organization'});
        // Between tries to connect: the session is shown offline.
        await waitFor(() => inside(session).conn === 'offline', 'offline');
        assert.match(
          formatStatus(session.status()),
          /^Visibility: no thread yet \(it will be visible to your organization, by your choice\)$/m,
        );
        reachable(fake, session);
        assert.equal(await threadVisibility(fake, session), 'organization');
      }));
  }

  it('with the organization, while the thread is being created, makes /delta status say nothing of what it will be (S8.10, S12.2)', () =>
    withFake(async (fake, sessions) => {
      const {session} = await start(fake, sessions, 'private');
      await waitFor(() => session.status().connection === 'idle', 'idle');
      const create = holdCli(session, 'threadCreate', () => true);
      const sharing = session.share({kind: 'organization'});
      await waitFor(() => create.holding, 'the thread being created');
      assert.equal(session.status().connection, 'connecting');
      assert.match(
        formatStatus(session.status()),
        /^Visibility: no thread yet$/m,
      );
      create.release();
      const result = await sharing;
      assert.equal(result.ok, true, result.message);
    }));

  it('in a manual session asked to sync by a share that failed, lets /delta unshare answer as a private session does (S8.10)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await start(fake, sessions, 'manual');
      await unreachable(fake, session, host, 'manual');
      const shared = await session.share({kind: 'organization'});
      assert.equal(shared.ok, false);
      // Not connecting: no thread can be being created, whatever the choice.
      await waitFor(() => inside(session).conn === 'offline', 'offline');
      const result = await session.unshare();
      assert.equal(result.ok, true, result.message);
      assert.equal(result.message, NO_THREAD_YET.private);
      reachable(fake, session);
      assert.equal(await threadVisibility(fake, session), 'private');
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
  const targets: {name: string; target: ShareTarget; not: string}[] = [
    {
      name: 'sharing with the organization',
      target: {kind: 'organization'},
      not: "the thread wasn't shared with your organization",
    },
    {
      name: 'an invitation',
      target: {kind: 'emails', emails: ['a@example.com']},
      not: "the invitation wasn't sent",
    },
  ];
  for (const {name, target, not} of targets) {
    const command =
      target.kind === 'organization' ? 'threadShare' : 'threadInvite';

    it(`${name} with Delta out of reach says so first, with delta's reason after it (S12.4)`, () =>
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
          `Delta can't be reached, so ${not} (Cloud could not validate saved credentials). Run /delta share again when Delta can be reached. /delta status says who can see the thread.`,
        );
      }));

    it(`${name} while connected gives delta's reason, with one full stop (S12.4)`, () =>
      withFake(async (fake, sessions) => {
        const {session} = await withThread(fake, sessions);
        failing(session, command, 'Delta refused this.', false);
        const result = await session.share(target);
        assert.equal(session.status().connection, 'connected');
        assert.equal(result.ok, false);
        const what =
          target.kind === 'organization'
            ? 'share the thread with your organization'
            : 'send the invitation';
        assert.equal(
          result.message,
          `Delta could not ${what} (Delta refused this). /delta status says who can see the thread.`,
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
      assert.match(result.message, MAY_BE_VISIBLE);
    }));
});
