// Sharing a session's thread (SPEC.md section 8). Unsharing is in
// `unshare.test.ts`, and the dialogs of `/delta share` in `slash.test.ts`.

import assert from 'node:assert/strict';
import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import type {DeltaSession} from '../session.ts';
import {
  connected,
  inside,
  journalLines,
  NO_CHECKOUT,
  newSession,
  privateSession,
  repoSettings,
  simpleRun,
  sleep,
  stateFile,
  waitFor,
  withFake,
} from './helpers.ts';

describe('sharing', () => {
  it('journals without sending in manual mode, then drains on share (S5.4, S8.4, S8.6)', async () => {
    await withFake(async (fake, sessions) => {
      const {session, host} = newSession(fake, {checkout: NO_CHECKOUT});
      sessions.push(session);
      await waitFor(() => session.status().mode === 'manual', 'mode');
      simpleRun(session, host, 'private work', 'done');
      await sleep(150);
      assert.equal(session.status().connection, 'manual');
      assert.equal(session.statusLine(), 'Δ○');
      assert.ok(!fake.calls().some((c) => c.includes('create')));
      assert.equal(journalLines(fake).length, 5);
      const result = await session.share({kind: 'organization'});
      assert.equal(result.ok, true, result.message);
      assert.equal(result.visibility, 'organization');
      assert.match(result.url ?? '', /delta\.dev\/join/);
      await waitFor(() => session.status().queued === 0, 'drained');
      assert.equal(fake.producer('session-1')?.records.length, 5);
      assert.ok(fake.calls().some((c) => c.includes('share')));
      assert.equal(session.status().mount.state, 'unavailable');
      // No checkout to mount is not news.
      assert.ok(!host.notes.some((n) => /file sync/.test(n.message)));
      // Shared by hand outside a repository: there is no repository setting
      // to mention. The symbol says the organization can see it.
      assert.equal(session.statusLine(), 'Δ◉');
      const invite = await session.share({
        kind: 'emails',
        emails: ['a@example.com'],
      });
      assert.equal(invite.ok, true);
      assert.equal(invite.message, 'Invited a@example.com.');
      // Delta exits 0 for these too; only its results say who was invited.
      const mixed = await session.share({
        kind: 'emails',
        emails: ['a@example.com', 'not-an-address', 'b@example.com'],
      });
      assert.equal(mixed.ok, true);
      assert.equal(
        mixed.message,
        "Invited b@example.com. Not invited: a@example.com (already invited); not-an-address (Email address must contain an '@' sign).",
      );
      const none = await session.share({
        kind: 'emails',
        emails: ['not-an-address'],
      });
      assert.equal(none.ok, false);
      assert.match(none.message, /^Not invited: not-an-address/);
      const unshare = await session.unshare();
      assert.equal(unshare.ok, true);
      assert.equal(unshare.visibility, 'private');
      assert.equal(session.statusLine(), 'Δ●');
      assert.equal(stateFile(fake).shared, true);
    });
  });

  it('creates a private thread when asked to, in an organization-mode checkout (S8.4)', async () => {
    await withFake(async (fake, sessions) => {
      mkdirSync(path.join(fake.root, '.delta'));
      writeFileSync(
        path.join(fake.root, '.delta', 'settings.json'),
        JSON.stringify({threads: {mode: 'organization'}}),
      );
      const {session} = privateSession(fake, sessions);
      await waitFor(() => session.status().mode === 'organization', 'mode');
      const result = await session.share({kind: 'private'});
      assert.equal(result.ok, true, result.message);
      const threadId = fake.threadOf('session-1') ?? '';
      assert.equal(fake.state().threads[threadId]?.visibility, 'private');
    });
  });
});

describe('sharing privately', () => {
  it('waits for the link after sharing privately (S8.4)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({linkDelayMs: 1200});
      const {session, host} = privateSession(fake, sessions);
      // The link exists once the thread has uploaded, after its first append.
      simpleRun(session, host, 'a', 'b');
      const result = await session.share({kind: 'private'});
      assert.equal(result.ok, true, result.message);
      assert.match(result.url ?? '', /delta\.dev\/join/);
    });
  });

  it('keeps a private choice across a reopen and a new generation (S6.7, S8.4)', async () => {
    await withFake(async (fake, sessions) => {
      repoSettings(fake, {mode: 'organization'});
      const first = privateSession(fake, sessions);
      await waitFor(
        () => first.session.status().mode === 'organization',
        'mode',
      );
      const shared = await first.session.share({kind: 'private'});
      assert.equal(shared.ok, true, shared.message);
      simpleRun(first.session, first.host, 'secret', 'work');
      await waitFor(() => first.session.status().queued === 0, 'drained');
      await first.session.shutdown();
      fake.script({gapAt: 6});
      const second = privateSession(fake, sessions);
      simpleRun(second.session, second.host, 'more', 'work');
      await waitFor(
        () =>
          second.session.status().generation === 1 &&
          second.session.status().queued === 0,
        'new generation drained',
        10_000,
      );
      const threadId = fake.threadOf('session-1.g1') ?? '';
      assert.ok(threadId);
      assert.equal(fake.state().threads[threadId]?.visibility, 'private');
    });
  });

  it('shares a session that moves to a new thread while the mode is decided (S6.7, S8.4)', async () => {
    await withFake(async (fake, sessions) => {
      let decide = () => {};
      const decided = new Promise<void>((resolve) => {
        decide = resolve;
      });
      const {session, host} = newSession(fake, {
        detectCheckout: async () => {
          await decided;
          return NO_CHECKOUT;
        },
      });
      sessions.push(session);
      simpleRun(session, host, 'kept', 'local');
      const running = session.share({kind: 'private'});
      // Nothing is connected yet, so the new thread starts at once.
      inside(session).startGenerationNow('a test moved it');
      decide();
      const result = await running;
      assert.equal(result.ok, true, result.message);
      assert.equal(session.status().generation, 1);
      assert.equal(stateFile(fake).shared, true);
      assert.ok(fake.threadOf('session-1.g1'));
      await waitFor(() => session.status().queued === 0, 'drained');
      const records = fake.producer('session-1.g1')?.records ?? [];
      assert.ok(records.some((r) => JSON.stringify(r.update).includes('kept')));
    });
  });

  it('a thread created private is not unshared, and the link is given (S8.4)', async () => {
    await withFake(async (fake, sessions) => {
      fake.script({uploadDelayMs: 1500});
      const {session, host} = newSession(fake, {checkout: NO_CHECKOUT});
      sessions.push(session);
      await waitFor(() => session.status().mode === 'manual', 'mode');
      simpleRun(session, host, 'kept', 'local');
      const result = await session.share({kind: 'private'});
      assert.equal(result.ok, true, result.message);
      assert.equal(result.message, 'Syncing privately.');
      assert.match(result.url ?? '', /delta\.dev\/join/);
      assert.ok(!fake.calls().some((c) => c.includes('unshare')));
      await waitFor(() => session.status().queued === 0, 'drained');
    });
  });
});

describe('sharing while the session moves to a new thread', () => {
  const targets: {
    target: Parameters<DeltaSession['share']>[0];
    command: string;
    says: RegExp;
  }[] = [
    {
      target: {kind: 'organization'},
      command: 'threadShare',
      says: /\/delta status says who can see the new thread/,
    },
    {
      target: {kind: 'emails', emails: ['a@example.com']},
      command: 'threadInvite',
      says: /Run \/delta share again to invite a@example\.com to the new thread/,
    },
  ];
  for (const {target, command, says} of targets) {
    it(`says so when sharing with ${target.kind} (S6.7, S8.9, S12.2)`, () =>
      withFake(async (fake, sessions) => {
        const {session, host} = privateSession(fake, sessions);
        simpleRun(session, host, 'hello', 'hi');
        const threadId = () => session.status().threadId ?? '';
        await waitFor(
          () =>
            session.status().queued === 0 &&
            !!fake.state().threads[threadId()]?.url,
          'the first upload',
        );
        const old = {
          threadId: threadId(),
          url: fake.state().threads[threadId()]?.url,
        };
        let release = () => {};
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        let holding = false;
        const cli = inside(session).cli;
        const real = cli[command].bind(cli);
        // Delta's answer about the old thread is held back.
        cli[command] = async (...args: unknown[]) => {
          holding = true;
          const answer = await real(...args);
          await released;
          return answer;
        };
        const running = session.share(target);
        await waitFor(() => holding, 'the old thread asked about');
        inside(session).restartInNewGeneration('a test moved it');
        await waitFor(() => {
          const status = session.status();
          return (
            status.generation === 1 &&
            status.connection === 'connected' &&
            !!status.threadId
          );
        }, 'the new thread');
        release();
        const result = await running;
        assert.notEqual(session.status().threadId, old.threadId);
        assert.notEqual(session.status().url, old.url);
        assert.equal(result.ok, false);
        assert.equal(result.url, undefined);
        assert.match(result.message, /continued in a new thread/);
        assert.match(result.message, says);
      }));
  }
});

describe('sharing while Delta cannot be reached', () => {
  it('says what failed when a share can’t reach Delta (S12.4)', () =>
    withFake(async (fake, sessions) => {
      const {session} = privateSession(fake, sessions);
      await connected(session);
      fake.script({offline: true});
      const targets: Parameters<typeof session.share>[0][] = [
        {kind: 'organization'},
        {kind: 'emails', emails: ['a@example.invalid']},
      ];
      for (const target of targets) {
        const result = await session.share(target);
        assert.equal(result.ok, false);
        assert.match(
          result.message,
          target.kind === 'organization'
            ? /^Delta could not share the thread with your organization \(.+\)\. Run \/delta share again/
            : /^Delta could not send the invitation \(.+\)\. Run \/delta share again/,
        );
        assert.match(result.message, /\/delta status says who can see/);
      }
    }));
});
