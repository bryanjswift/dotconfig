// The diagnostic log itself (SPEC.md S12.5, S12.7, S13.6, S13.7): when its
// state entry is written, that keeping it never holds up or changes the
// session, its size, its deletion with the session's other files, the
// setting and the `/delta status` line. What it never holds is in
// `diagnostics-content.test.ts`, whole sessions read through their log in
// `diagnostics-session.test.ts`.

import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
import {DiagnosticLog, type Entry, type EventSink} from '../diagnostics.ts';
import {removeStaleJournals} from '../housekeeping.ts';
import type {DeltaSession} from '../session.ts';
import {runDeltaCommand, type SlashUI} from '../slash.ts';
import {SessionStore} from '../store.ts';
import {
  CHANNEL,
  entries,
  label,
  listing,
  logFiles,
  logText,
  recordingBus,
} from './diagnostics-helpers.ts';
import {
  allSent,
  footer,
  inside,
  mounted,
  privateSession,
  records,
  simpleRun,
  waitFor,
  withFake,
} from './helpers.ts';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'pi-delta-diagnostics-'));
after(() => rmSync(tmp, {recursive: true, force: true}));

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

describe('the state entry', () => {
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

  it('notes who can see the thread when /delta share or unshare changes it (S12.5)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'one', 'two');
      await allSent(session);
      assert.equal((await session.share({kind: 'organization'})).ok, true);
      assert.equal((await session.unshare()).ok, true);
      await session.shutdown();
      const audiences = entries(fake)
        .filter((e) => e.type === 'state')
        .map((e) => e.audience)
        .filter((a, i, all) => a !== all[i - 1]);
      assert.deepEqual(audiences, ['private', 'organization', 'private']);
    }));

  it('notes a new error, and a new thread, even when both are written alike (S12.5)', () => {
    const dir = path.join(tmp, 'alike');
    const store = new SessionStore(dir, 'alike');
    store.load();
    const log = DiagnosticLog.for({
      config: {...defaultConfig(tmp), stateDir: dir},
      sessionId: 'alike',
    });
    log.start(store, false);
    const view = (message: string, code: string) => ({
      shown: 'error' as const,
      conn: 'error' as const,
      pausing: false,
      files: 'off' as const,
      error: {message, code},
    });
    log.state(view('first failure', 'same_code'));
    log.state(view('second failure', 'same_code'));
    log.state(view('second failure', 'same_code'));
    log.state(view('third failure', 'a b'));
    log.state(view('third failure', 'c d'));
    store.state.threadId = 'thread one';
    log.state(view('third failure', 'c d'));
    store.state.threadId = 'thread two';
    log.state(view('third failure', 'c d'));
    log.close();
    const states = logText(path.join(dir, 'alike.diagnostics.jsonl'))
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Entry)
      .filter((e) => e.type === 'state');
    assert.deepEqual(
      states.map((e) => [e.errorCode, e.thread ?? '']),
      [
        ['same_code', ''],
        ['same_code', ''],
        ['other', ''],
        ['other', ''],
        ['other', 'other'],
        ['other', 'other'],
      ],
    );
    assert.doesNotMatch(
      logText(path.join(dir, 'alike.diagnostics.jsonl')),
      /failure|thread one/,
    );
  });

  it('notes a change in the thread’s visibility as Delta reports it, and in the shown error’s fix, without writing the fix (S12.5)', () => {
    const dir = path.join(tmp, 'shown');
    const store = new SessionStore(dir, 'shown');
    store.load();
    const log = DiagnosticLog.for({
      config: {...defaultConfig(tmp), stateDir: dir},
      sessionId: 'shown',
    });
    log.start(store, false);
    const view = (fix: string) => ({
      shown: 'error' as const,
      conn: 'error' as const,
      pausing: false,
      files: 'off' as const,
      error: {message: 'failed', code: 'same_code', fix},
    });
    store.state.visibility = 'private';
    log.state(view('first remedy'));
    log.state(view('first remedy'));
    store.state.visibility = 'organization';
    log.state(view('first remedy'));
    log.state(view('second remedy'));
    store.state.url = 'https://delta.example/thread';
    log.state(view('second remedy'));
    store.state.visibility = 'anyone with the link';
    log.state(view('second remedy'));
    store.state.visibility = 'anyone invited';
    log.state(view('second remedy'));
    log.close();
    const text = logText(path.join(dir, 'shown.diagnostics.jsonl'));
    const states = text
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Entry)
      .filter((e) => e.type === 'state');
    assert.deepEqual(
      states.map((e) => e.visibility),
      [
        'private',
        'organization',
        'organization',
        'organization',
        'other',
        'other',
      ],
    );
    assert.doesNotMatch(text, /remedy|delta\.example|failed|anyone/);
  });
});

describe('keeping the diagnostic log', () => {
  it('neither writes nor gives an entry to the bus before an event’s code has returned (S13.6)', () =>
    withFake(async (fake, sessions) => {
      // Each event below is called with `inEvent` set to its name, and
      // `inEvent` is cleared once its synchronous part has returned (for a
      // handler that returns a promise, when it returns that promise). It
      // can't see a write made after that but before the promise settles:
      // S13.6 allows that, from Node's event loop.
      let inEvent = '';
      const during: string[] = [];
      const queuedIn = new Set<string>();
      const bus: EventSink = {
        emit(_channel, data) {
          if (inEvent) during.push(`${inEvent}: ${label(data as Entry)}`);
        },
      };
      const {session, host} = await mounted(fake, sessions, {events: bus});
      const logFile = inside(session).log.logFile;
      const add = logFile.add.bind(logFile);
      logFile.add = (entry: Entry) => {
        if (inEvent) queuedIn.add(inEvent);
        add(entry);
      };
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
      event('an error caught', () =>
        session.onMessageEnd({
          role: 'user',
          get content(): never {
            throw new Error('unreadable');
          },
        } as never),
      );
      assert.deepEqual(during, []);
      // The events that noted an entry in their synchronous part, each of
      // which the probe watched.
      assert.deepEqual([...queuedIn].sort(), [
        '/delta pause',
        '/delta resume',
        'an error caught',
      ]);
      await session.shutdown();
      const log = entries(fake);
      assert.ok(log.some((e) => e.type === 'state' && e.paused));
      assert.ok(log.some((e) => e.type === 'caught'));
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
      const {session, host} = privateSession(fake, sessions);
      const logFile = inside(session).log.logFile;
      const listening = () =>
        process.listeners('exit').includes(logFile.onExit);
      assert.equal(listening(), true);
      simpleRun(session, host, 'one', 'two');
      await allSent(session);
      // Shutdown begins while entries wait to be written.
      session.log.caught('a test', new Error('x'));
      await session.shutdown();
      assert.equal(listening(), false);
      const {file} = logFiles(fake);
      const written = logText(file);
      assert.ok(written.includes('"where":"a-test"'));
      assert.ok(entries(fake).at(-1)?.step === 'end', 'the last is exit’s');
      session.log.caught('after shutdown', new Error('x'));
      assert.equal(logFile.immediate, undefined);
      await nextTurn();
      assert.equal(logText(file), written);
    }));

  it('writes an entry noted once the process is exiting at once (S13.6)', () =>
    withFake(async (fake, sessions) => {
      const {session, host} = privateSession(fake, sessions);
      simpleRun(session, host, 'one', 'two');
      await allSent(session);
      // As Node calls it when the process exits, before handlers added
      // later, which can still note entries.
      inside(session).log.logFile.onExit();
      session.log.caught('while exiting', new Error('x'));
      assert.match(logText(logFiles(fake).file), /"where":"while-exiting"/);
      await session.shutdown();
    }));

  it('loses only an entry that can’t be written, and returns a command’s result whatever it holds (S13.6, S13.5)', async () => {
    const dir = path.join(tmp, 'unwritable');
    const store = new SessionStore(dir, 'unwritable');
    store.load();
    const bus = recordingBus();
    const log = DiagnosticLog.for({
      config: {...defaultConfig(tmp), stateDir: dir},
      sessionId: 'unwritable',
      events: bus,
    });
    log.start(store, false);
    // A wait that can't be serialised makes the first exit entry so.
    const steps = log.exit(10n as unknown as number);
    log.caught('after it', new Error('x'));
    const result = {
      ok: false,
      get error(): never {
        throw new Error('unreadable');
      },
    };
    const cli = log.wrapCli({
      contract: async () => result,
    } as unknown as Parameters<typeof log.wrapCli>[0]);
    assert.equal(await cli.contract(), result);
    await nextTurn();
    steps.step('end');
    const written = logText(path.join(dir, 'unwritable.diagnostics.jsonl'))
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Entry);
    assert.deepEqual(
      written.map((e) => e.where ?? e.step ?? e.type),
      ['start', 'after-it', 'end'],
    );
    assert.deepEqual(bus.got, written);
    assert.equal(
      process.listeners('exit').some((l) => l.name === 'onExit'),
      false,
    );
  });

  it('reads nothing of an error caught while the log isn’t being kept (S12.5, S13.5)', () => {
    const read: string[] = [];
    const err = new Error('x');
    for (const key of ['name', 'message', 'stack', 'code']) {
      Object.defineProperty(err, key, {
        get() {
          read.push(key);
          return 'read';
        },
      });
    }
    const config = (name: string, diagnosticLog: boolean) => ({
      ...defaultConfig(tmp),
      stateDir: path.join(tmp, name),
      diagnosticLog,
    });
    const off = DiagnosticLog.for({
      config: config('caught-off', false),
      sessionId: 'off',
    });
    const notStarted = DiagnosticLog.for({
      config: config('caught-early', true),
      sessionId: 'early',
    });
    const store = new SessionStore(path.join(tmp, 'caught-closed'), 'closed');
    store.load();
    const closed = DiagnosticLog.for({
      config: config('caught-closed', true),
      sessionId: 'closed',
    });
    closed.start(store, false);
    closed.close();
    for (const log of [off, notStarted, closed]) log.caught('somewhere', err);
    assert.deepEqual(read, []);
  });

  it('runs a command whose arguments throw when the log reads them (S13.6, S13.5)', async () => {
    const dir = path.join(tmp, 'arguments');
    const store = new SessionStore(dir, 'arguments');
    store.load();
    const log = DiagnosticLog.for({
      config: {...defaultConfig(tmp), stateDir: dir},
      sessionId: 'arguments',
    });
    log.start(store, false);
    const ran: string[] = [];
    const cli = log.wrapCli({
      threadCreate: async () => {
        ran.push('create');
        return {ok: true, value: 'created'};
      },
      threadInvite: async () => {
        ran.push('invite');
        return {ok: true, value: 'invited'};
      },
    } as unknown as Parameters<typeof log.wrapCli>[0]);
    const unreadable = () => {
      throw new Error('unreadable');
    };
    const options = new Proxy({}, {has: unreadable, get: unreadable});
    const emails = new Proxy([], {get: unreadable});
    const created = await cli.threadCreate(options as never);
    const invited = await cli.threadInvite('thread-1', emails);
    assert.deepEqual(ran, ['create', 'invite']);
    assert.deepEqual(
      [created, invited],
      [
        {ok: true, value: 'created'},
        {ok: true, value: 'invited'},
      ],
    );
    log.close();
  });

  it('gives each subscriber, and the file, an entry no subscriber can change (S12.7)', () =>
    withFake(async (fake, sessions) => {
      const bus = createEventBus();
      const got: Entry[] = [];
      let refused = 0;
      bus.on(CHANNEL, (data) => {
        const entry = data as {type: string; receipts?: {recorded: number}};
        try {
          entry.type = 'changed';
        } catch {
          refused++;
        }
        if (!entry.receipts) return;
        try {
          entry.receipts.recorded = -1;
        } catch {
          refused++;
        }
      });
      bus.on(CHANNEL, (data) => {
        got.push(structuredClone(data) as Entry);
      });
      const {session, host} = privateSession(fake, sessions, {events: bus});
      simpleRun(session, host, 'one', 'two');
      await allSent(session);
      await session.shutdown();
      await nextTurn();
      const log = entries(fake);
      assert.deepEqual(got, log);
      const exit = log.find(
        (e) => e.process === 'append' && e.event === 'exit',
      );
      assert.ok((exit?.receipts as {recorded: number} | undefined)?.recorded);
      assert.equal(refused, log.length + 1, 'every change refused');
    }));
});

describe('the size of a diagnostic log', () => {
  it('never lets a file pass its limit, whatever the size of a batch, and keeps only the one before (S13.7)', async () => {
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
    const current = path.join(dir, 'rot.diagnostics.jsonl');
    const previous = path.join(dir, 'rot.diagnostics.1.jsonl');
    const sizes = () =>
      [current, previous].map((f) => (existsSync(f) ? statSync(f).size : 0));
    // Small batches until the file is nearly full, then one larger than
    // the room left, then one larger than two whole parts.
    let i = 0;
    while (sizes()[0] < partBytes - 600) {
      log.caught(`small ${i++}`, new Error('x'));
      await nextTurn();
    }
    for (let j = 0; j < 6; j++) log.caught(`room ${j}`, new Error('x'));
    await nextTurn();
    const afterRoom = sizes();
    for (let j = 0; j < 60; j++) log.caught(`large ${j}`, new Error('x'));
    await nextTurn();
    log.close();
    assert.deepEqual(
      readdirSync(dir)
        .filter((n) => n.includes('diagnostics'))
        .sort(),
      ['rot.diagnostics.1.jsonl', 'rot.diagnostics.jsonl'],
    );
    for (const size of [...afterRoom, ...sizes()]) {
      assert.ok(size <= partBytes, `${size}`);
    }
    assert.ok(sizes()[0] + sizes()[1] <= 2 * partBytes);
    const parse = (f: string) =>
      logText(f)
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Entry);
    const now = parse(current);
    const before = parse(previous);
    for (const part of [now, before]) {
      assert.deepEqual([part[0]?.type, part[0]?.rotated], ['log', true]);
    }
    const numbers = [...before, ...now].map((e) => e.n as number);
    assert.deepEqual(
      numbers,
      numbers.map((_, k) => (numbers[0] as number) + k),
      'one run of numbers',
    );
    assert.ok((numbers[0] as number) > 1, 'the first entries are gone');
    assert.equal(
      [...before, ...now].some((e) => e.type === 'start'),
      false,
      'the start entry is gone',
    );
    assert.equal(now.at(-1)?.where, 'large-59', 'the newest are kept');
    assert.equal(bus.got.at(-1)?.n, numbers.at(-1));
    assert.equal(bus.got.length, numbers.at(-1), 'each given to the bus');
  });

  it('keeps the first thousand entries waiting, and says how many it left out (S13.7)', async () => {
    const dir = path.join(tmp, 'burst');
    const store = new SessionStore(dir, 'burst');
    store.load();
    const log = DiagnosticLog.for({
      config: {...defaultConfig(tmp), stateDir: dir},
      sessionId: 'burst',
    });
    log.start(store, false);
    for (let i = 0; i < 1500; i++) log.caught(`burst ${i}`, new Error('x'));
    await nextTurn();
    log.close();
    const written = logText(path.join(dir, 'burst.diagnostics.jsonl'))
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Entry);
    // The start entry, then the first 999 of the burst.
    assert.equal(written[0]?.type, 'start');
    assert.deepEqual(
      written.slice(1, -1).map((e) => e.where),
      Array.from({length: 999}, (_, i) => `burst-${i}`),
    );
    assert.deepEqual(
      [written.at(-1)?.type, written.at(-1)?.dropped],
      ['log', 501],
    );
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
