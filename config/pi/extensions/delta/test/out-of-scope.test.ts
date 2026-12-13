// What the extension deliberately doesn't do (SPEC.md section 14), shown
// where it can be: what pi gives it that it leaves out of the thread, and
// what it never asks of Delta or writes in the checkout.

import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import {loadConfig} from '../config.ts';
import type {DeltaRecord, PiMessage} from '../records.ts';
import type {DeltaSession} from '../session.ts';
import {parseDeltaArgs} from '../slash.ts';
import {context, gitCheckout, load, run, withAgentDir} from './entry-point.ts';
import {
  alive,
  allSent,
  answer,
  type FakeDelta,
  isIdle,
  journalLines,
  newSession,
  privateSession,
  records,
  repoSettings,
  shown,
  simpleRun,
  text,
  waitFor,
  withFake,
} from './helpers.ts';
import {moveToNewThread} from './new-thread.ts';

/** Runs the stand-in as `delta` with `args`, whatever it answers. */
function runFake(fake: FakeDelta, args: string[]): void {
  try {
    execFileSync(fake.binary, args, {stdio: 'ignore'});
  } catch {
    // The stand-in refuses commands it doesn't know, after logging them.
  }
}

/**
 * The records after the user message `first` and before the user message
 * `last`; it fails if either isn't there, or if `last` doesn't come after
 * `first`.
 */
function between(list: DeltaRecord[], first: string, last: string) {
  const at = (said: string) => {
    const i = list.findIndex(
      (r) =>
        r.update.sessionUpdate === 'user_message' &&
        text(r.update).includes(said),
    );
    assert.ok(i >= 0, `${said} is not recorded: ${text(list)}`);
    return i;
  };
  const from = at(first);
  const to = at(last);
  assert.ok(from < to, `${last} is not after ${first}: ${text(list)}`);
  return list.slice(from + 1, to);
}

/**
 * Waits until the pause has taken effect and its work is done: the session
 * says it is paused and not waiting for a run, shows its connection as
 * paused, which it does once the pause's teardown has returned, and no
 * `thread append` runs.
 */
const pausedNow = (fake: FakeDelta, session: DeltaSession) =>
  waitFor(
    () =>
      session.status().paused &&
      !session.status().pausePending &&
      session.status().connection === 'paused' &&
      !fake.state().pids.append.some(alive),
    'the pause in effect',
  );

/** Waits until the session's checkout is mounted. */
const mountedNow = (session: ReturnType<typeof privateSession>['session']) =>
  waitFor(() => session.status().mount.state === 'mounted', 'the mount');

describe('what pi gives the extension that it leaves out', () => {
  it('records no shell command, summary or other extension’s message (S14.1)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      host.idle = false;
      session.onAgentStart();
      session.onMessageEnd({role: 'user', content: 'before them'});
      // As pi's message types have them.
      const theirs = [
        {
          role: 'bashExecution',
          command: 'echo shell-14-1',
          output: 'shell-output-14-1',
          exitCode: 0,
          cancelled: false,
          truncated: false,
          timestamp: 1,
        },
        {
          role: 'compactionSummary',
          summary: 'compaction-14-1',
          tokensBefore: 10,
          timestamp: 1,
        },
        {
          role: 'branchSummary',
          summary: 'branch-14-1',
          fromId: null,
          timestamp: 1,
        },
        {
          role: 'custom',
          customType: 'another-extension',
          content: 'custom-14-1',
          display: true,
          timestamp: 1,
        },
      ];
      for (const message of theirs) session.onMessageEnd(message as PiMessage);
      session.onMessageEnd({role: 'user', content: 'after them'});
      session.onMessageEnd(answer('an answer'));
      host.idle = true;
      session.onAgentSettled({aborted: false});
      await allSent(session);
      const sent = `${text(records(fake))}\n${text(journalLines(fake))}`;
      // The control: the prompts on either side of them are recorded, and
      // nothing is recorded between the two.
      assert.deepEqual(between(records(fake), 'before them', 'after them'), []);
      assert.deepEqual(
        between(journalLines(fake), 'before them', 'after them'),
        [],
      );
      for (const planted of [
        'shell-14-1',
        'shell-output-14-1',
        'compaction-14-1',
        'branch-14-1',
        'custom-14-1',
      ]) {
        assert.ok(!sent.includes(planted), `${planted} was recorded`);
      }
    }));

  it('doesn’t record a call another tool makes separately (S14.2)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      host.idle = false;
      session.onAgentStart();
      session.onMessageEnd({role: 'user', content: 'do the task'});
      session.onMessageEnd({
        role: 'assistant',
        stopReason: 'toolUse',
        content: [{type: 'toolCall', id: 'outer', name: 'task', arguments: {}}],
      });
      const outer = {toolCallId: 'outer', toolName: 'task'};
      const inner = {
        toolCallId: 'outer/1',
        toolName: 'bash',
        parentToolCallId: 'outer',
      };
      session.onToolStart({...outer, args: {}});
      session.onToolStart({...inner, args: {command: 'nested-14-2'}});
      session.onToolEnd({
        ...inner,
        result: {content: [{type: 'text', text: 'nested-output-14-2'}]},
        isError: false,
      });
      session.onToolEnd({
        ...outer,
        result: {content: [{type: 'text', text: 'outer-output-14-2'}]},
        isError: false,
      });
      session.onMessageEnd({
        role: 'toolResult',
        content: [{type: 'text', text: 'outer-output-14-2'}],
      });
      session.onMessageEnd(answer('the task is done'));
      host.idle = true;
      session.onAgentSettled({aborted: false});
      await allSent(session);
      // The control: the outer call is recorded, and shown completed, with
      // its output; it is the only call in either.
      const called = records(fake)
        .filter((r) => r.update.sessionUpdate === 'tool_call_update')
        .map((r) => (r.update as {toolCallId?: string}).toolCallId);
      assert.ok(called.length > 0, text(records(fake)));
      assert.deepEqual([...new Set(called)], ['outer']);
      assert.match(text(records(fake)), /outer-output-14-2/);
      const calls = fake.shown().filter((i) => i.kind === 'tool_call');
      assert.deepEqual(
        calls.map((i) => [i.id, i.status, i.output]),
        [['outer', 'completed', 'outer-output-14-2']],
      );
      for (const planted of ['outer/1', 'nested-14-2', 'nested-output-14-2']) {
        assert.ok(!text(records(fake)).includes(planted), planted);
      }
    }));
});

describe('what the extension never asks of Delta or writes', () => {
  it('makes a thread of its own, never joining one another session made (S14.3)', () =>
    withFake(async (fake, sessions) => {
      // Another session in the same checkout, with its own thread.
      const other = privateSession(fake, sessions, {
        sessionId: 'their-session',
      });
      simpleRun(other.session, other.host, 'theirs', 'their answer');
      await allSent(other.session);
      await mountedNow(other.session);
      const theirs = other.session.status().threadId as string;
      await other.session.shutdown();
      const asked = fake.calls().length;

      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'mine', 'my answer');
      await waitFor(() => !!session.status().threadId, 'a thread');
      const mine = session.status().threadId as string;
      assert.notEqual(mine, theirs);
      await allSent(session);
      await mountedNow(session);
      // The control: the session's commands name the thread it uses.
      const calls = fake.calls().slice(asked);
      assert.ok(
        calls.some((c) => c.includes(mine)),
        text(calls),
      );
      assert.ok(!calls.some((c) => c.includes(theirs)), text(calls));
      assert.ok(shown(fake).includes('my answer'));
      assert.ok(!shown(fake).includes('their answer'));
      // And `/delta` has no command that names a thread.
      for (const args of [`join ${theirs}`, `attach ${theirs}`]) {
        assert.equal(parseDeltaArgs(args).name, 'usage', args);
      }
    }));

  it('never writes .delta/settings.json or runs delta integration (S14.5)', () =>
    withFake(async (fake, sessions) => {
      // The repository's setting decides the mode: the session syncs only
      // because of it, so this is the file the extension reads.
      repoSettings(fake, {mode: 'private'});
      const file = path.join(fake.root, '.delta', 'settings.json');
      const before = {text: readFileSync(file, 'utf8'), at: statSync(file)};
      const {session, host} = privateSession(fake, sessions, {
        config: {defaultMode: 'manual'},
      });
      await waitFor(() => session.status().mode === 'private', 'the mode');
      simpleRun(session, host, 'a prompt', 'an answer');
      await allSent(session);
      await mountedNow(session);
      assert.equal((await session.share({kind: 'organization'})).ok, true);
      const people = {kind: 'emails' as const, emails: ['a@example.com']};
      assert.equal((await session.share(people)).ok, true);
      assert.equal((await session.unshare()).ok, true);
      await session.shutdown();
      assert.equal(readFileSync(file, 'utf8'), before.text);
      assert.equal(statSync(file).mtimeMs, before.at.mtimeMs);
      assert.deepEqual(readdirSync(path.dirname(file)), ['settings.json']);

      // A checkout without the file, which syncs once shared by command.
      const bare = path.join(fake.root, 'bare');
      mkdirSync(bare);
      const second = newSession(fake, {
        sessionId: 'session-2',
        checkout: {root: bare, hasRemote: true, mountable: true},
        config: {defaultMode: 'manual'},
      });
      sessions.push(second.session);
      await waitFor(() => second.session.status().mode === 'manual', 'manual');
      assert.equal(
        (await second.session.share({kind: 'organization'})).ok,
        true,
      );
      simpleRun(second.session, second.host, 'shared', 'synced');
      await allSent(second.session);
      await mountedNow(second.session);
      await second.session.shutdown();
      assert.equal(existsSync(path.join(bare, '.delta')), false);

      const integration = (c: string[]) => c.includes('integration');
      assert.deepEqual(fake.calls().filter(integration), []);
      // The control: the stand-in's log does show such a command.
      runFake(fake, ['--json', 'integration', 'install']);
      assert.equal(fake.calls().filter(integration).length, 1);
    }));

  it('sends what was said while paused once resumed, with no way to drop it (S14.6)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'before the pause', 'sent');
      await allSent(session);
      assert.equal(session.pause().ok, true);
      await pausedNow(fake, session);
      const sent = records(fake).length;
      const last = Math.max(...records(fake).map((r) => r.sequence));
      simpleRun(session, host, 'said while paused', 'answered while paused');
      // The session reports the run as waiting and held back: it counts its
      // records as unsent, and its journal marks each of them held.
      const run = journalLines(fake).filter((r) => r.sequence > last);
      assert.match(text(run), /said while paused/);
      assert.match(text(run), /answered while paused/);
      assert.ok(
        run.every((r) => r.held === true),
        text(run),
      );
      assert.equal(session.status().queued, run.length);
      // The control: the pause holds it back.
      assert.equal(records(fake).length, sent, text(records(fake)));
      assert.ok(!shown(fake).includes('said while paused'));
      assert.ok(!shown(fake).includes('answered while paused'));
      assert.equal(session.resume().ok, true);
      await allSent(session);
      assert.ok(shown(fake).includes('said while paused'), text(shown(fake)));
      assert.ok(shown(fake).includes('answered while paused'));

      // Neither `/delta` nor `delta.json` offers a way to drop it.
      assert.equal(parseDeltaArgs('resume').name, 'resume');
      for (const word of ['drop', 'discard', 'clear', 'forget']) {
        assert.equal(parseDeltaArgs(word).name, 'usage', word);
      }
      const agentDir = path.join(fake.root, 'agent');
      mkdirSync(agentDir);
      for (const policy of ['drop', 'discard']) {
        const file = path.join(agentDir, `${policy}.json`);
        writeFileSync(file, JSON.stringify({pausePolicy: policy}));
        const {config, warnings} = loadConfig({agentDir, file});
        assert.equal(config.pausePolicy, 'queue', policy);
        assert.equal(warnings.length, 1, text(warnings));
      }
    }));

  it('never deletes or archives a thread (S14.8)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'first', 'in the first thread');
      await allSent(session);
      const first = session.status().threadId as string;
      assert.equal((await session.share({kind: 'organization'})).ok, true);
      assert.equal((await session.unshare()).ok, true);
      // Continuing in a new thread (S6.7) leaves the first one behind.
      const second = await moveToNewThread(session);
      simpleRun(session, host, 'second', 'in the second thread');
      await allSent(session);
      assert.equal(session.pause().ok, true);
      await pausedNow(fake, session);
      assert.equal(session.resume().ok, true);
      await allSent(session);
      await session.shutdown();
      // The next pi to open the session.
      const again = privateSession(fake, sessions);
      simpleRun(again.session, again.host, 'third', 'reopened');
      await allSent(again.session);
      await again.session.shutdown();

      const ending = (c: string[]) =>
        c.some((a) => /^(delete|archive|remove|rm|destroy|trash)$/i.test(a));
      assert.deepEqual(fake.calls().filter(ending), []);
      assert.notEqual(first, second);
      assert.ok(fake.state().threads[first], first);
      assert.ok(fake.state().threads[second], second);
      // The control: the stand-in's log does show such a command.
      runFake(fake, ['--json', 'thread', 'delete', first]);
      assert.equal(fake.calls().filter(ending).length, 1);
    }));
});

describe('what came before the extension', () => {
  it('sends nothing said in the session before the extension was loaded in it (S14.4)', () =>
    withFake((fake) =>
      withAgentDir(fake, {}, async () => {
        const root = gitCheckout(path.join(fake.root, 'checkout'));
        const ctx = context(fake, 'sess-144', root);
        // The session as pi has it, in its file and its session manager:
        // said before the extension is loaded.
        const earlier = [
          {role: 'user', content: 'asked-before-14-4'},
          {
            role: 'assistant',
            stopReason: 'stop',
            content: [{type: 'text', text: 'answered-before-14-4'}],
          },
        ];
        const entries = earlier.map((message, i) => ({
          type: 'message',
          id: `e${i}`,
          parentId: i === 0 ? null : `e${i - 1}`,
          message,
        }));
        const file = ctx.sessionManager.getSessionFile();
        mkdirSync(path.dirname(file), {recursive: true});
        writeFileSync(
          file,
          [{type: 'session', id: 'sess-144', cwd: root}, ...entries]
            .map((e) => `${JSON.stringify(e)}\n`)
            .join(''),
        );
        Object.assign(ctx.sessionManager, {
          getEntries: () => entries,
          getBranch: () => entries,
        });
        const loaded = load();
        try {
          await loaded.fire('session_start', {reason: 'startup'}, ctx);
          await run(loaded, ctx, 'asked-after-14-4', 'answered-after-14-4');
          await waitFor(
            () => isIdle(fake.producer('sess-144')?.records.at(-1)),
            'the run recorded',
          );
        } finally {
          await loaded.fire('session_shutdown', {reason: 'quit'}, ctx);
        }
        const sent = text(fake.producer('sess-144')?.records);
        // The control: what was said once it was loaded is sent.
        assert.match(sent, /asked-after-14-4/);
        assert.match(sent, /answered-after-14-4/);
        assert.doesNotMatch(sent, /before-14-4/);
      }),
    ));
});
