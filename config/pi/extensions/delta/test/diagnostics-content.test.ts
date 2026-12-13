// What the diagnostic log never holds (SPEC.md S12.6, S12.7): anything said
// in the session or of its checkout, and an error's text, whether the error
// comes from Delta or from inside the extension; and where its codes stop
// being kept out.

import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, readFileSync, realpathSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import {DiagnosticLog, type Entry} from '../diagnostics.ts';
import {detectCheckout} from '../git.ts';
import type {DeltaSession} from '../session.ts';
import {SessionStore} from '../store.ts';
import {
  entries,
  listing,
  logFiles,
  logText,
  recordingBus,
} from './diagnostics-helpers.ts';
import {
  allSent,
  call,
  type FakeDelta,
  mounted,
  privateSession,
  records,
  simpleRun,
  testConfig,
  text,
  waitFor,
  withFake,
} from './helpers.ts';

/** The extension's own folder. */
const here = path.dirname(import.meta.dirname);

/** Put wherever the session's content, or its checkout's, can be. */
const MARK = 'zqxmark';

/** The `delta` commands an entry can name. */
const COMMANDS = new Set([
  'thread contract',
  'auth status',
  'org current',
  'thread create',
  'thread status',
  'thread share',
  'thread unshare',
  'thread invite',
  'worktree list',
  'worktree create',
  'worktree attach',
  'worktree detach',
  'thread capture start',
  'thread capture stop',
]);

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const CODE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** The fields written in the shape of an error's code. */
const CODE_FIELDS = new Set(['code', 'errorCode', 'name', 'visibility']);

/** Fields with a shape of their own; the rest are IDs. */
const SHAPES: Record<string, RegExp> = {
  audience: /^(?:private|organization|other)$/,
  signal: /^(?:SIG[A-Z0-9]{1,16}|other)$/,
  how: /^(?:end_input|SIG[A-Z0-9]{1,16}|other)$/,
  where: /^(?:[a-z0-9-]{1,64}|other)$/,
};

/**
 * The string values of `entry` that are neither its time, a command's name,
 * a place in this folder's files, nor of the shape their field allows.
 */
function freeText(entry: Entry): string[] {
  const out: string[] = [];
  const walk = (key: string, value: unknown) => {
    if (typeof value === 'string') {
      const fine =
        key === 'time'
          ? !Number.isNaN(Date.parse(value))
          : key === 'command'
            ? COMMANDS.has(value)
            : key === 'at'
              ? /^[a-z0-9-]+\.ts:\d{1,6}$/.test(value)
              : CODE_FIELDS.has(key)
                ? CODE.test(value)
                : (SHAPES[key] ?? ID).test(value);
      if (!fine) out.push(`${key}: ${value}`);
    } else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) walk(k, v);
    }
  };
  for (const [k, v] of Object.entries(entry)) walk(k, v);
  return out;
}

/**
 * A Git checkout whose folder, branch, remote and remote's address hold
 * `MARK`, with a file that does.
 */
function markedCheckout(fake: FakeDelta): string {
  const dir = path.join(fake.root, `${MARK}-checkout`);
  mkdirSync(dir);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], {stdio: 'ignore'});
  git('init', '-q', '-b', `${MARK}-branch`);
  git('remote', 'add', `${MARK}-remote`, `https://${MARK}.example/x.git`);
  writeFileSync(path.join(dir, `${MARK}-file.txt`), `${MARK} content\n`);
  return realpathSync(dir);
}

/** pi gives the session a message whose content can't be read. */
function unreadable(session: DeltaSession, error: () => unknown): void {
  session.onMessageEnd({
    role: 'user',
    get content(): never {
      throw error();
    },
  } as never);
}

describe('what the diagnostic log holds', () => {
  it('holds nothing said in the session, nothing of the checkout, and no error’s text (S12.6, S12.7)', () =>
    withFake(async (fake, sessions) => {
      const dir = markedCheckout(fake);
      const checkout = {root: dir, hasRemote: true, mountable: true};
      fake.script({
        reject: [
          {
            // The title set by the rename, which is recorded again later.
            sequence: 3,
            error: {
              code: 'invalid_record',
              message: `${MARK} rejected record`,
              retryable: false,
            },
          },
        ],
        capture: {
          startError: {
            code: 'internal',
            message: `${MARK} capture failed`,
            retryable: false,
          },
        },
      });
      const bus = recordingBus();
      const tool = `${MARK}_tool`;
      // The checkout is examined as pi's would be: its folder, and the names
      // of its remotes. Nothing reads its branch or its remote's address.
      const {session, host} = await mounted(fake, sessions, {
        checkout,
        detectCheckout,
        cwd: dir,
        sessionName: `${MARK} session name`,
        events: bus,
      });
      session.onSessionName(`${MARK} renamed`);
      session.onMessageEnd({role: 'user', content: `${MARK} prompt`});
      await session.onToolCall({toolCallId: 'c1', toolName: tool});
      session.onToolStart({
        toolCallId: 'c1',
        toolName: tool,
        args: {path: path.join(dir, `${MARK}-file.txt`), note: `${MARK} args`},
      });
      session.onToolEnd({
        toolCallId: 'c1',
        toolName: tool,
        result: {content: [{type: 'text', text: `${MARK} result`}]},
        isError: false,
      });
      session.onMessageEnd({
        role: 'assistant',
        stopReason: 'stop',
        content: [
          {type: 'thinking', thinking: `${MARK} thinking`},
          {type: 'text', text: `${MARK} answer`},
        ],
      });
      host.idle = true;
      session.onAgentSettled({aborted: false});
      await allSent(session);
      const thread = session.status().threadId as string;
      fake.putItem(thread, {
        id: 'r1',
        kind: 'user_message',
        author: {user_id: 'u2', name: `${MARK} teammate`, actor_id: 'a2'},
        open: false,
        content: {text: `${MARK} from a teammate`},
      });
      fake.event(thread, {
        type: 'turn',
        state: 'idle',
        turn_id: null,
        user: null,
      });
      await waitFor(() => host.contexts.length > 0, 'the teammate in context');
      const invited = await session.share({
        kind: 'emails',
        emails: [`${MARK}@example.com`],
      });
      assert.equal(invited.ok, true);
      await session.shutdown();

      // A second session whose file sync fails with the marker in Delta's
      // message.
      fake.script({
        mountError: {
          code: 'worktree_conflict',
          message: `${MARK} mount failed in ${dir}`,
          retryable: false,
        },
      });
      const bus2 = recordingBus();
      const second = privateSession(fake, sessions, {
        sessionId: 'session-2',
        checkout,
        detectCheckout,
        cwd: dir,
        events: bus2,
      });
      simpleRun(second.session, second.host, 'two', 'three');
      await waitFor(
        () => second.session.status().mount.state === 'failed',
        'the mount failed',
      );
      assert.match(second.session.status().mount.reason ?? '', /zqxmark/);
      await second.session.shutdown();

      // Each marked thing reached the extension, Delta or the user.
      const sent = text(records(fake));
      for (const what of [
        'prompt',
        'thinking',
        'answer',
        'result',
        'args',
        'session name',
      ]) {
        assert.ok(sent.includes(`${MARK} ${what}`), what);
      }
      assert.ok(sent.includes(tool), 'the tool’s name');
      assert.match(text(fake.state().threads[thread]), /zqxmark renamed/);
      assert.deepEqual(fake.state().threads[thread]?.invited, [
        `${MARK}@example.com`,
      ]);
      assert.match(text(host.contexts), /zqxmark from a teammate/);
      assert.match(
        logText(path.join(fake.stateDir, 'session-1.rejected.jsonl')),
        /zqxmark rejected record/,
      );
      assert.ok(
        fake.calls().some((c) => c.includes(dir)),
        'the checkout’s folder given to `delta`',
      );
      const log = entries(fake);
      const mode = log.find((e) => e.type === 'mode');
      // Only reading the marked remote's name tells the extension that the
      // checkout has one.
      assert.deepEqual([mode?.from, mode?.mountable], ['default', true]);
      assert.ok(
        log.some(
          (e) => e.command === 'thread capture start' && e.code === 'internal',
        ),
        listing(log),
      );
      assert.ok(
        log.some((e) => e.process === 'append' && e.code === 'invalid_record'),
        listing(log),
      );
      assert.ok(log.some((e) => e.command === 'thread invite'));

      // None of it reached an entry, on the disk or on the bus, on any
      // channel.
      const log2 = entries(fake, 'session-2');
      assert.ok(log2.some((e) => e.process === 'mount'));
      for (const [name, file] of [
        ['session-1', logFiles(fake).file],
        ['session-2', logFiles(fake, 'session-2').file],
      ] as const) {
        assert.doesNotMatch(logText(file), /zqxmark/i, name);
      }
      assert.doesNotMatch(text(bus.everything), /zqxmark/i);
      assert.doesNotMatch(text(bus2.everything), /zqxmark/i);
      assert.deepEqual(bus.got, log);
      assert.deepEqual(bus2.got, log2);
      for (const e of [...log, ...log2]) assert.deepEqual(freeText(e), []);
    }));

  it('holds no text, name or code of an error thrown inside the extension (S12.6)', () =>
    withFake(async (fake, sessions) => {
      const bus = recordingBus();
      const {session, host} = privateSession(fake, sessions, {events: bus});
      simpleRun(session, host, 'one', 'two');
      await allSent(session);
      // Thrown while the extension reads a message: its message has
      // several lines, one shaped as a frame of this folder naming a marked
      // file, one naming a real file; its name and code are marked.
      const forged = [
        `${MARK} first line`,
        `    at ${MARK} (${path.join(here, `${MARK}.ts`)}:1:1)`,
        `    at forged (${path.join(here, 'session.ts')}:4242:1)`,
      ].join('\n');
      unreadable(session, () =>
        Object.assign(new Error(forged), {
          name: `${MARK}-name`,
          code: `${MARK}.code`,
        }),
      );
      // Its stack replaced by one whose first frame is forged.
      unreadable(session, () => {
        const err = new Error('x');
        err.stack = [
          'Error: x',
          `    at a (${path.join(here, `${MARK}.ts`)}:1:1)`,
          `    at b (${path.join(here, 'session.ts')}:77:1)`,
        ].join('\n');
        return err;
      });
      await waitFor(
        () => entries(fake).filter((e) => e.type === 'caught').length === 2,
        'both noted',
      );
      assert.ok(
        host.notes.some((n) => n.message.includes(`${MARK} first line`)),
        'the error reached the user',
      );
      await session.shutdown();
      const [first, second] = entries(fake).filter((e) => e.type === 'caught');
      assert.deepEqual(
        [first?.where, first?.name, first?.code],
        ['delta-extension-error', 'other', 'other'],
      );
      // The frame where the extension read the message, not one from the
      // message.
      assert.match(String(first?.at), /^[a-z0-9-]+\.ts:\d+$/);
      assert.notEqual(first?.at, 'session.ts:4242');
      // Of a forged stack, only the name of a file of this folder and a
      // line number can be written.
      assert.equal(second?.at, 'session.ts:77');
      assert.doesNotMatch(logText(logFiles(fake).file), /zqxmark/i);
      assert.doesNotMatch(text(bus.everything), /zqxmark/i);
    }));

  it('notes an error whose stack can’t be read without its place, and throws nothing (S12.6, S13.5)', () =>
    withFake(async (fake, sessions) => {
      const errors = () => [
        Object.defineProperty(new Error('a'), 'stack', {value: 42}),
        Object.defineProperty(new Error('b'), 'stack', {
          get() {
            throw new Error('no stack');
          },
        }),
      ];
      const off = privateSession(fake, sessions, {
        sessionId: 'off',
        config: {diagnosticLog: false},
      });
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'one', 'two');
      await allSent(session);
      for (const s of [session, off.session]) {
        for (const err of errors()) {
          assert.doesNotThrow(() => unreadable(s, () => err));
          assert.doesNotThrow(() => s.log.caught('direct', err));
        }
      }
      await session.shutdown();
      const caught = entries(fake).filter((e) => e.type === 'caught');
      assert.equal(caught.length, 4, listing(entries(fake)));
      for (const e of caught) {
        assert.equal('at' in e, false, text(e));
        assert.equal(e.name, 'Error');
      }
    }));

  it('writes an error code as Delta gave it only when it has a code’s shape (S12.6)', () =>
    withFake(async (fake, sessions) => {
      const error = (code: string) => ({
        capture: {startError: {code, message: 'm', retryable: false}},
      });
      // A word that isn't a code's shape, then one that is: that the second
      // is written as it is is the boundary S12.6 states.
      fake.script(error(`${MARK}-code`));
      const {session} = await mounted(fake, sessions);
      await session.onToolCall(call('c1'));
      fake.script(error(`${MARK}_code`));
      await session.onToolCall(call('c2'));
      await session.shutdown();
      const codes = entries(fake)
        .filter((e) => e.command === 'thread capture start')
        .map((e) => e.code);
      assert.deepEqual(codes, ['other', `${MARK}_code`]);
      assert.doesNotMatch(logText(logFiles(fake).file), /zqxmark-code/);
    }));

  it('writes a code that isn’t one word as other, and the entry otherwise whole (S12.6)', () =>
    withFake(async (fake, sessions) => {
      const code = 'not one word';
      fake.script({
        reject: [
          {sequence: 1, error: {code, message: 'refused', retryable: false}},
        ],
      });
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'one', 'two');
      await waitFor(() => session.status().error !== undefined, 'the error');
      assert.equal(session.status().error?.code, code);
      await session.shutdown();
      const log = entries(fake);
      const state = log.findLast((e) => e.type === 'state' && e.error);
      assert.ok(state, listing(log));
      assert.equal(state.errorCode, 'other');
      for (const field of [
        'shown',
        'conn',
        'paused',
        'pausing',
        'files',
        'thread',
        'generation',
        'waitingForTurn',
        'queued',
        'acked',
        'handed',
      ]) {
        assert.ok(field in state, field);
      }
      const refused = log.find((e) => e.process === 'append' && e.code);
      assert.equal(refused?.code, 'other');
      assert.equal(refused?.event, 'error');
      assert.equal(refused?.retryable, false);
      assert.equal(typeof refused?.childPid, 'number');
    }));

  it('writes of a damaged or edited saved state only what has its field’s shape (S12.6)', () =>
    withFake(async (fake, sessions) => {
      const damaged = {
        audience: `${MARK}@example.com`,
        paused: `${MARK}-paused`,
        orphans: `${MARK}-orphans`,
      };
      // A session opened on a saved state file holding them.
      mkdirSync(fake.stateDir, {recursive: true});
      writeFileSync(
        path.join(fake.stateDir, 'session-1.json'),
        JSON.stringify({version: 1, sessionId: 'session-1', ...damaged}),
      );
      const bus = recordingBus();
      const {session, host} = privateSession(fake, sessions, {events: bus});
      simpleRun(session, host, 'one', 'two');
      await allSent(session);
      await session.shutdown();
      const log = entries(fake);
      const start = log.find((e) => e.type === 'start');
      const first = log.find((e) => e.type === 'state');
      assert.deepEqual(
        [start?.paused, start?.orphans, first?.audience, first?.paused],
        [false, 0, 'other', false],
        listing(log),
      );
      // The same, as the log finds them however the store came by them.
      const dir = path.join(fake.root, 'edited');
      const store = new SessionStore(dir, 'edited');
      store.load();
      Object.assign(store.state, damaged, {
        generation: `${MARK}-generation`,
        sentThrough: `${MARK}-sent`,
      });
      const direct = DiagnosticLog.for({
        config: testConfig(fake, {stateDir: dir}),
        sessionId: 'edited',
        events: bus,
      });
      direct.start(store, false);
      direct.state({
        shown: 'idle',
        conn: 'idle',
        pausing: false,
        files: 'off',
        error: undefined,
      });
      direct.close();
      const file = path.join(dir, 'edited.diagnostics.jsonl');
      const own = readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Entry);
      const [s, t] = [own[0], own[1]];
      assert.deepEqual(
        [s?.type, s?.paused, s?.orphans, s?.handed],
        ['start', false, 0, undefined],
      );
      assert.deepEqual(
        [t?.type, t?.audience, t?.paused, t?.generation, t?.handed],
        ['state', 'other', false, undefined, undefined],
      );
      for (const text of [
        logText(logFiles(fake).file),
        readFileSync(file, 'utf8'),
      ]) {
        assert.doesNotMatch(text, new RegExp(MARK));
      }
      for (const {data} of bus.everything) {
        assert.doesNotMatch(JSON.stringify(data), new RegExp(MARK));
      }
      for (const e of [...log, ...own]) assert.deepEqual(freeText(e), []);
    }));
});
