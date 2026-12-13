// The diagnostic log itself (SPEC.md S12.5-S12.7, S13.6, S13.7): what it
// never holds, that keeping it never holds up or changes the session, its
// size, its deletion with the session's other files, the setting and the
// `/delta status` line. Whole sessions read through their log are in
// `diagnostics-session.test.ts`.

import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, describe, it} from 'node:test';
import {createEventBus} from '@earendil-works/pi-coding-agent';
import {defaultConfig, loadConfig} from '../config.ts';
import {
  CHANNEL,
  DiagnosticLog,
  type Entry,
  type EventSink,
} from '../diagnostics.ts';
import {detectCheckout} from '../git.ts';
import {removeStaleJournals} from '../housekeeping.ts';
import type {DeltaSession} from '../session.ts';
import {runDeltaCommand, type SlashUI} from '../slash.ts';
import {SessionStore} from '../store.ts';
import {
  entries,
  label,
  listing,
  logFiles,
  logText,
  recordingBus,
} from './diagnostics-helpers.ts';
import {
  allSent,
  type FakeDelta,
  footer,
  inside,
  mounted,
  privateSession,
  records,
  simpleRun,
  text,
  waitFor,
  withFake,
} from './helpers.ts';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'pi-delta-diagnostics-'));
after(() => rmSync(tmp, {recursive: true, force: true}));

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

const WORD = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/**
 * The string values of `entry` that are neither its time, a command's name,
 * nor one word of the shape a code or ID passes as.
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
            : WORD.test(value);
      if (!fine) out.push(`${key}: ${value}`);
    } else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) walk(k, v);
    }
  };
  for (const [k, v] of Object.entries(entry)) walk(k, v);
  return out;
}

/** A Git checkout whose folder, branch and remote's address hold `MARK`. */
function markedCheckout(fake: FakeDelta): string {
  const dir = path.join(fake.root, `${MARK}-checkout`);
  mkdirSync(dir);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], {stdio: 'ignore'});
  git('init', '-q', '-b', `${MARK}-branch`);
  git('remote', 'add', 'origin', `https://${MARK}.example/${MARK}-remote.git`);
  writeFileSync(path.join(dir, `${MARK}-file.txt`), `${MARK} content\n`);
  return realpathSync(dir);
}

/** A stand-in for pi's command UI, keeping what it was shown. */
function textUI() {
  const shown: string[] = [];
  const ui: SlashUI = {
    hasUI: true,
    select: async () => undefined,
    confirm: async () => false,
    show(message) {
      shown.push(message);
    },
  };
  return {ui, shown};
}

/** What `/delta status` shows for `session`. */
async function statusText(session: DeltaSession): Promise<string> {
  const {ui, shown} = textUI();
  await runDeltaCommand('status', session, ui);
  return shown.join('\n');
}

/** Lets a `setImmediate` queued now run. */
const nextTurn = () => new Promise((r) => setImmediate(r));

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

      // Each marked thing reached the session, Delta or the checkout.
      const sent = text(records(fake));
      for (const what of ['prompt', 'thinking', 'answer', 'result', 'args']) {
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
      const log = entries(fake);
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
      assert.ok(log.some((e) => e.type === 'mode' && e.from === 'default'));
      assert.equal(
        execFileSync('git', ['-C', dir, 'branch', '--show-current'], {
          encoding: 'utf8',
        }).trim(),
        `${MARK}-branch`,
      );

      // None of it reached an entry, on the disk or on the bus.
      const log2 = entries(fake, 'session-2');
      assert.ok(
        log2.some((e) => e.process === 'mount' && e.type === 'process'),
      );
      for (const [name, file] of [
        ['session-1', logFiles(fake).file],
        ['session-2', logFiles(fake, 'session-2').file],
      ] as const) {
        assert.doesNotMatch(logText(file), /zqxmark/i, name);
      }
      assert.doesNotMatch(text(bus.got), /zqxmark/i);
      assert.doesNotMatch(text(bus2.got), /zqxmark/i);
      assert.deepEqual(bus.got, log);
      assert.deepEqual(bus2.got, log2);
      for (const e of [...log, ...log2]) assert.deepEqual(freeText(e), []);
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

  it('notes no state when only the counts change (S12.5)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = await mounted(fake, sessions);
      host.idle = true;
      session.onAgentSettled({aborted: false});
      await allSent(session);
      await nextTurn();
      const s = inside(session);
      const seen: string[] = [];
      const state = s.log.state.bind(s.log);
      s.log.state = (view: unknown) => {
        seen.push(`${s.store.queued}/${s.store.ackedThrough}`);
        state(view);
      };
      const before = entries(fake).filter((e) => e.type === 'state').length;
      simpleRun(session, host, 'one', 'two');
      simpleRun(session, host, 'three', 'four');
      await allSent(session);
      await nextTurn();
      assert.ok(new Set(seen).size > 1, `counts while noted: ${seen}`);
      const log = entries(fake);
      assert.equal(
        log.filter((e) => e.type === 'state').length,
        before,
        listing(log),
      );
      assert.ok(
        log.some((e) => e.type === 'command'),
        'the log is kept',
      );
    }));
});

describe('keeping the diagnostic log', () => {
  it('neither writes nor gives an entry to the bus until the event has returned (S13.6)', () =>
    withFake(async (fake, sessions) => {
      let inEvent = '';
      const during: string[] = [];
      const bus: EventSink = {
        emit(_channel, data) {
          if (inEvent) during.push(`${inEvent}: ${label(data as Entry)}`);
        },
      };
      const {session, host} = await mounted(fake, sessions, {events: bus});
      const {file} = logFiles(fake);
      const size = () => (existsSync(file) ? statSync(file).size : 0);
      const event = <T>(name: string, run: () => T): T => {
        const before = size();
        inEvent = name;
        try {
          return run();
        } finally {
          inEvent = '';
          assert.equal(size(), before, `${name} wrote to the log`);
        }
      };
      event('message_end', () =>
        session.onMessageEnd({role: 'user', content: 'p'}),
      );
      await event('tool_call', () =>
        session.onToolCall({toolCallId: 'c1', toolName: 'bash'}),
      );
      event('tool_execution_start', () =>
        session.onToolStart({toolCallId: 'c1', toolName: 'bash', args: {}}),
      );
      event('tool_execution_end', () =>
        session.onToolEnd({
          toolCallId: 'c1',
          toolName: 'bash',
          result: {content: [{type: 'text', text: 'r'}]},
          isError: false,
        }),
      );
      host.idle = true;
      event('agent_end', () => session.onAgentSettled({aborted: false}));
      await allSent(session);
      event('/delta pause', () => session.pause());
      await waitFor(() => session.status().paused, 'paused');
      event('/delta resume', () => session.resume());
      await allSent(session);
      await event('session_shutdown', () => session.shutdown());
      assert.deepEqual(during, []);
      const log = entries(fake);
      for (const wanted of ['command:thread capture start:ok', 'exit:end']) {
        assert.ok(
          log.map(label).includes(wanted),
          `${wanted}\n${listing(log)}`,
        );
      }
      assert.ok(log.some((e) => e.type === 'state' && e.paused));
    }));

  it('changes nothing else when it can’t be written, and /delta status says why (S13.6)', async () => {
    const run = async (blocked: boolean) => {
      let seen: Record<string, unknown> = {};
      await withFake(async (fake, sessions) => {
        if (blocked) mkdirSync(logFiles(fake).file, {recursive: true});
        const bus = recordingBus();
        const {session, host} = privateSession(fake, sessions, {events: bus});
        simpleRun(session, host, 'one', 'two');
        await allSent(session);
        await nextTurn();
        const status = await statusText(session);
        simpleRun(session, host, 'three', 'four');
        await allSent(session);
        const shown = footer(host);
        await session.shutdown();
        seen = {
          sent: records(fake).map((r) => [r.sequence, r.update.sessionUpdate]),
          notes: host.notes,
          stderr: host.stderr,
          shown,
          status,
          types: bus.got.map((e) => e.type),
          written: blocked ? undefined : entries(fake).map((e) => e.type),
        };
      });
      return seen as {
        sent: unknown[];
        notes: unknown[];
        stderr: string[];
        shown: string | undefined;
        status: string;
        types: unknown[];
        written: unknown[] | undefined;
      };
    };
    const fine = await run(false);
    const blocked = await run(true);
    assert.deepEqual(blocked.sent, fine.sent);
    assert.deepEqual(blocked.notes, fine.notes);
    assert.deepEqual(blocked.stderr, fine.stderr);
    assert.equal(blocked.shown, fine.shown);
    assert.ok(blocked.types.includes('command'), 'given to the bus');
    assert.ok(blocked.types.includes('exit'), 'given to the bus to the end');
    assert.deepEqual(fine.types, fine.written);
    assert.match(
      blocked.status,
      /\nDiagnostic log: can't be written \(EISDIR\), so nothing more is added to \S+session-1\.diagnostics\.jsonl$/,
    );
    assert.match(
      fine.status,
      /\nDiagnostic log: \S+session-1\.diagnostics\.jsonl$/,
    );
  });

  it('changes nothing when a subscriber throws, or when emitting throws (S13.6, S13.5)', async () => {
    // pi's own bus, where one subscriber throws on every entry and another
    // keeps them.
    const errors: unknown[] = [];
    const consoleError = console.error;
    console.error = (...args: unknown[]) => errors.push(args);
    try {
      await withFake(async (fake, sessions) => {
        const bus = createEventBus();
        const got: Entry[] = [];
        bus.on(CHANNEL, () => {
          throw new Error('a subscriber failed');
        });
        bus.on(CHANNEL, (data) => {
          got.push(data as Entry);
        });
        const {session, host} = privateSession(fake, sessions, {events: bus});
        simpleRun(session, host, 'one', 'two');
        await allSent(session);
        await session.shutdown();
        await nextTurn();
        assert.deepEqual(host.notes, []);
        assert.deepEqual(host.stderr, []);
        assert.equal(session.log.status()?.state, undefined, 'closed');
        assert.deepEqual(got, entries(fake));
        assert.equal(errors.length, got.length, 'each one threw');
      });
    } finally {
      console.error = consoleError;
    }

    // pi's `events` once its session has been replaced: `emit` throws.
    await withFake(async (fake, sessions) => {
      let calls = 0;
      const stale: EventSink = {
        emit() {
          calls++;
          throw new Error('This extension instance is stale');
        },
      };
      const {session, host} = privateSession(fake, sessions, {events: stale});
      simpleRun(session, host, 'one', 'two');
      await allSent(session);
      await session.shutdown();
      assert.equal(calls, 1, 'tried once');
      assert.deepEqual(host.notes, []);
      assert.ok(records(fake).length > 0);
      assert.ok(entries(fake).some((e) => label(e) === 'exit:end'));
    });
  });

  it('leaves nothing waiting once the session has shut down (S13.6)', () =>
    withFake(async (fake, sessions) => {
      const listeners = process.listenerCount('exit');
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'one', 'two');
      await allSent(session);
      assert.equal(process.listenerCount('exit') > listeners, true);
      // Shutdown begins while entries wait to be written.
      session.log.caught('a test', new Error('x'));
      await session.shutdown();
      assert.equal(process.listenerCount('exit'), listeners);
      const {file} = logFiles(fake);
      const written = logText(file);
      assert.ok(written.includes('"where":"a-test"'));
      assert.ok(entries(fake).at(-1)?.step === 'end', 'the last is exit’s');
      session.log.caught('after shutdown', new Error('x'));
      assert.equal(inside(session).log.logFile.immediate, undefined);
      await nextTurn();
      assert.equal(logText(file), written);
    }));
});

describe('the size of a diagnostic log', () => {
  it('begins a new file at its limit and keeps only the one before (S13.7)', async () => {
    const dir = path.join(tmp, 'rotate');
    const store = new SessionStore(dir, 'rot');
    store.load();
    const bus = recordingBus();
    const partBytes = 4096;
    const log = DiagnosticLog.for({
      config: {...defaultConfig(tmp), stateDir: dir},
      sessionId: 'rot',
      events: bus,
      partBytes,
    });
    log.start(store, false);
    for (let i = 0; i < 40; i++) {
      for (let j = 0; j < 5; j++) log.caught(`step ${i}`, new Error('x'));
      await nextTurn();
    }
    log.close();
    const names = readdirSync(dir).filter((n) => n.includes('diagnostics'));
    assert.deepEqual(names.sort(), [
      'rot.diagnostics.1.jsonl',
      'rot.diagnostics.jsonl',
    ]);
    const current = path.join(dir, 'rot.diagnostics.jsonl');
    const previous = path.join(dir, 'rot.diagnostics.1.jsonl');
    for (const f of [current, previous]) {
      assert.ok(statSync(f).size <= partBytes, `${f}: ${statSync(f).size}`);
    }
    const parse = (f: string) =>
      logText(f)
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Entry);
    const now = parse(current);
    const before = parse(previous);
    assert.deepEqual(now[0] && {type: now[0].type, rotated: now[0].rotated}, {
      type: 'log',
      rotated: true,
    });
    const numbers = [...before, ...now].map((e) => e.n as number);
    assert.deepEqual(
      numbers,
      numbers.map((_, i) => (numbers[0] as number) + i),
      'one run of numbers',
    );
    assert.ok((numbers[0] as number) > 1, 'the first entries are gone');
    assert.equal(now.at(-1)?.where, 'step-39', 'the newest are kept');
    assert.equal(bus.got.at(-1)?.n, numbers.at(-1));
  });

  it('keeps at most a thousand entries waiting, and says how many it left out (S13.7)', async () => {
    const dir = path.join(tmp, 'burst');
    const store = new SessionStore(dir, 'burst');
    store.load();
    const log = DiagnosticLog.for({
      config: {...defaultConfig(tmp), stateDir: dir},
      sessionId: 'burst',
    });
    log.start(store, false);
    for (let i = 0; i < 1500; i++) log.caught('burst', new Error('x'));
    await nextTurn();
    log.close();
    const written = logText(path.join(dir, 'burst.diagnostics.jsonl'))
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Entry);
    assert.equal(written.length, 1001);
    assert.equal(written.at(-1)?.type, 'log');
    assert.equal(written.at(-1)?.dropped, 501);
  });

  it('is deleted with the session’s other files, and never taken for a journal (S13.7)', () => {
    const dir = path.join(tmp, 'stale');
    mkdirSync(dir, {recursive: true});
    const old = Date.now() / 1000 - 40 * 24 * 3600;
    const files = (id: string) => [
      `${id}.json`,
      `${id}.journal.jsonl`,
      `${id}.diagnostics.jsonl`,
      `${id}.diagnostics.1.jsonl`,
    ];
    // An old session, and a recent one whose name ends as a log's does.
    for (const name of files('old')) {
      writeFileSync(path.join(dir, name), '{}\n');
      utimesSync(path.join(dir, name), old, old);
    }
    for (const name of files('old.diagnostics')) {
      writeFileSync(path.join(dir, name), '{}\n');
    }
    // A recent session whose log alone is old, and an old session whose log
    // alone is recent: each is kept whole.
    for (const id of ['log-old', 'log-new']) {
      for (const name of files(id)) {
        writeFileSync(path.join(dir, name), '{}\n');
        if ((id === 'log-old') === name.includes('diagnostics')) {
          utimesSync(path.join(dir, name), old, old);
        }
      }
    }
    const DAY = 24 * 3600 * 1000;
    assert.deepEqual(removeStaleJournals(dir, 'me', Date.now(), 30 * DAY), [
      'old',
    ]);
    assert.deepEqual(
      readdirSync(dir).sort(),
      [
        ...files('old.diagnostics'),
        ...files('log-old'),
        ...files('log-new'),
      ].sort(),
    );
  });
});

describe('the diagnostic log’s setting and /delta status', () => {
  it('says where the log is, that it is off, or why it can’t be written (S12.5)', () =>
    withFake(async (fake, sessions) => {
      const {session} = privateSession(fake, sessions);
      const {file} = logFiles(fake);
      assert.ok(
        (await statusText(session)).endsWith(`\nDiagnostic log: ${file}`),
      );

      const off = privateSession(fake, sessions, {
        sessionId: 'off',
        config: {diagnosticLog: false},
      });
      assert.ok(
        (await statusText(off.session)).endsWith(
          '\nDiagnostic log: off (diagnosticLog is false in delta.json)',
        ),
      );

      mkdirSync(logFiles(fake, 'blocked').file);
      const blocked = privateSession(fake, sessions, {sessionId: 'blocked'});
      await nextTurn();
      assert.ok(
        (await statusText(blocked.session)).endsWith(
          `\nDiagnostic log: can't be written (EISDIR), so nothing more is added to ${logFiles(fake, 'blocked').file}`,
        ),
      );

      // Another pi process holds the session: it says nothing of a log.
      const elsewhere = privateSession(fake, sessions, {pid: 4_000_000});
      assert.equal(elsewhere.session.status().ownedElsewhere, true);
      assert.doesNotMatch(await statusText(elsewhere.session), /Diagnostic/);
    }));

  it('diagnosticLog: false keeps no log and gives nothing to the bus; a bad value warns (S12.5, S3.6)', async () => {
    const dir = path.join(tmp, 'setting');
    mkdirSync(dir);
    assert.equal(loadConfig({agentDir: dir}).config.diagnosticLog, true);
    writeFileSync(
      path.join(dir, 'delta.json'),
      JSON.stringify({diagnosticLog: false}),
    );
    assert.equal(loadConfig({agentDir: dir}).config.diagnosticLog, false);
    writeFileSync(
      path.join(dir, 'delta.json'),
      JSON.stringify({diagnosticLog: 'no'}),
    );
    const loaded = loadConfig({agentDir: dir});
    assert.equal(loaded.config.diagnosticLog, true);
    assert.match(loaded.warnings[0] ?? '', /diagnosticLog/);

    await withFake(async (fake, sessions) => {
      const bus = recordingBus();
      const {session, host} = privateSession(fake, sessions, {
        config: {diagnosticLog: false},
        events: bus,
      });
      simpleRun(session, host, 'one', 'two');
      await allSent(session);
      await session.shutdown();
      assert.ok(records(fake).length > 0, 'it synced');
      assert.equal(bus.all, 0);
      assert.deepEqual(
        readdirSync(fake.stateDir).filter((n) => n.includes('diagnostics')),
        [],
      );
    });
  });
});
