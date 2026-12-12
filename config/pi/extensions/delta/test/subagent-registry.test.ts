// The map the subagents package loads extensions from: that subagents are
// recorded whether or not anything made it first and whether or not the
// package seems to be loaded, and what `/delta status` says meanwhile
// (SPEC.md sections 11 and 12.2). Against the fake `delta`, with the fake
// subagent of `subagent-harness.ts`; the entry file with a stub `pi`, in an
// agent directory of its own.

import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, describe, it} from 'node:test';
import type {
  ExtensionAPI,
  ExtensionFactory,
} from '@earendil-works/pi-coding-agent';
import type {DeltaSession} from '../session.ts';
import {formatStatus} from '../slash.ts';
import {
  registryKey,
  type SubagentRecorderOptions,
  startSubagentRecorder,
} from '../subagents.ts';
import {
  FAST_TIMING,
  type FakeDelta,
  newSession,
  REPO_CHECKOUT,
  simpleRun,
  sleep,
  testConfig,
  waitFor,
  withFake,
} from './helpers.ts';
import {
  childDone,
  childThreads,
  PARENT_FILE,
  type Parent,
  parentReady,
  recordedTexts,
  root,
  Subagent,
  shutdown,
  startParent,
} from './subagent-harness.ts';

const agentDir = mkdtempSync(path.join(os.tmpdir(), 'pi-delta-registry-'));
process.env.PI_CODING_AGENT_DIR = agentDir;
// These sessions are `manual` and run nothing; were that to change, they
// still wouldn't run a real `delta`.
writeFileSync(
  path.join(agentDir, 'delta.json'),
  JSON.stringify({deltaBinary: path.join(agentDir, 'no-delta')}),
);
after(() => rmSync(agentDir, {recursive: true, force: true}));

const {default: extension} = await import('../index.ts');

type Registry = Map<string, ExtensionFactory>;
type Commands = NonNullable<SubagentRecorderOptions['commands']>;

const SYMBOL = Symbol.for('@nicknisi/pi-shared/child-extensions');
const shared = globalThis as Record<symbol, unknown>;

const packageCommands: Commands = () => [
  {name: 'fleet', source: 'extension'},
  {name: 'patches', source: 'extension'},
];
const noCommands: Commands = () => [];
const unreadable: Commands = () => {
  throw new Error('commands can’t be read');
};

/**
 * Runs `fn` as in a process where what is under `pi-shared`'s symbol is
 * `existing`, or nothing is, and puts back what was there.
 */
async function withGlobalRegistry(
  existing: unknown,
  fn: () => Promise<void>,
): Promise<void> {
  const saved = shared[SYMBOL];
  if (existing !== undefined) shared[SYMBOL] = existing;
  else delete shared[SYMBOL];
  try {
    await fn();
  } finally {
    if (saved === undefined) delete shared[SYMBOL];
    else shared[SYMBOL] = saved;
  }
}

/** The map as `pi-shared` gets it: made only if there is none. */
function sharedRegistry(): Registry {
  shared[SYMBOL] ??= new Map();
  return shared[SYMBOL] as Registry;
}

/** A syncing session whose recorder looks the map up itself. */
function startLookingUp(
  fake: FakeDelta,
  sessions: DeltaSession[],
  commands: Commands,
  pid?: number,
): Parent {
  const checkout = root(fake);
  const {session, host} = newSession(fake, {
    sessionFile: PARENT_FILE,
    checkout: REPO_CHECKOUT(checkout),
    pid,
  });
  sessions.push(session);
  const notes: string[] = [];
  const stderr: string[] = [];
  const recorder = startSubagentRecorder({
    parent: session,
    config: testConfig(fake),
    sessionId: 'session-1',
    sessionFile: PARENT_FILE,
    cwd: checkout,
    notify: (m) => notes.push(m),
    stderr: (l) => stderr.push(l),
    childOptions: {timing: FAST_TIMING, pid},
    pid,
    commands,
  });
  assert.ok(recorder, 'the recorder started');
  const registry = sharedRegistry();
  return {session, host, recorder, registry, notes, stderr, root: checkout};
}

function subagentsLine(status: string): string | undefined {
  return status.split('\n').find((l) => l.startsWith('Subagents:'));
}

const COUNTS_NONE =
  'Subagents: 0 threads recorded in this session, 0 recording now';
const COUNTS_ONE =
  'Subagents: 1 thread recorded in this session, 0 recording now';
const NOT_FOUND = 'Subagents: none seen yet (no subagents package found)';

describe('a subagent started after the session', () => {
  const cases: [string, Registry | undefined, Commands][] = [
    [
      'is recorded when nothing had made the registry and pi has the package’s commands (S11.1)',
      undefined,
      packageCommands,
    ],
    [
      'is recorded when nothing had made the registry and pi has none of the package’s commands (S11.1)',
      undefined,
      noCommands,
    ],
    [
      'is recorded when nothing had made the registry and reading pi’s commands throws (S11.1)',
      undefined,
      unreadable,
    ],
    [
      'is recorded when the registry existed and reading pi’s commands throws (S11.1)',
      new Map(),
      unreadable,
    ],
  ];
  for (const [title, existing, commands] of cases) {
    it(title, () =>
      withGlobalRegistry(existing, () =>
        withFake(async (fake, sessions) => {
          const parent = startLookingUp(fake, sessions, commands);
          try {
            const parentThread = await parentReady(parent);
            const child = new Subagent('child-1', parent.root).load(
              sharedRegistry(),
            );
            child.run('A task', 'Done');
            await childDone(parent);
            assert.equal(childThreads(fake, parentThread).length, 1);
            assert.deepEqual(recordedTexts(fake, 'child-1'), [
              'A task',
              'Done',
            ]);
          } finally {
            await parent.recorder.shutdown();
          }
        }),
      ),
    );
  }
});

describe('a session where no subagents package is found', () => {
  it('says so until it has seen a subagent, then counts its threads (S12.2)', () =>
    withGlobalRegistry(undefined, () =>
      withFake(async (fake, sessions) => {
        const parent = startLookingUp(fake, sessions, noCommands);
        const line = () => subagentsLine(formatStatus(parent.session.status()));
        try {
          await parentReady(parent);
          assert.equal(line(), NOT_FOUND);
          const child = new Subagent('child-1', parent.root).load(
            sharedRegistry(),
          );
          child.run('A task', 'Done');
          await childDone(parent);
          assert.equal(line(), COUNTS_ONE);
        } finally {
          await parent.recorder.shutdown();
        }
      }),
    ));

  it('sends what a subagent left unsent, and counts it (S11.8, S12.2)', () =>
    withGlobalRegistry(undefined, () =>
      withFake(async (fake, sessions) => {
        const earlier = startParent(fake, sessions, {pid: 3_999_970});
        try {
          await parentReady(earlier);
          // Delta stops answering appends for a while.
          fake.script({receiptDelayMs: 5000});
          new Subagent('child-1', earlier.root)
            .load(earlier.registry)
            .run('Offline task', 'Answer that waits');
          await sleep(200);
        } finally {
          await shutdown(earlier);
        }
        assert.match(earlier.stderr.join('\n'), /not sent/);
        fake.killLiveChildren();
        fake.script({});

        const parent = startLookingUp(fake, sessions, noCommands, 3_999_971);
        try {
          // Counted from the start: there is something to send.
          assert.equal(parent.recorder.status().state, 'on');
          await waitFor(
            () => fake.producer('child-1')?.turn?.status === 'finished',
            'the subagent’s records sent',
          );
          await childDone(parent);
          assert.equal(
            subagentsLine(formatStatus(parent.session.status())),
            COUNTS_ONE,
          );
        } finally {
          await parent.recorder.shutdown();
        }
      }),
    ));

  it('leaves nothing behind when no subagent ever runs (S11.6, S13.3)', () =>
    withGlobalRegistry(undefined, () =>
      withFake(async (fake, sessions) => {
        const {session} = newSession(fake, {sessionFile: PARENT_FILE});
        sessions.push(session);
        const listeners = process.listenerCount('exit');
        const said: string[] = [];
        const recorder = startSubagentRecorder({
          parent: session,
          config: testConfig(fake),
          sessionId: 'session-1',
          sessionFile: PARENT_FILE,
          cwd: fake.root,
          notify: (m) => said.push(m),
          stderr: (l) => said.push(l),
          commands: noCommands,
        });
        let registry: Registry | undefined;
        try {
          assert.ok(recorder, 'the recorder started');
          registry = sharedRegistry();
          assert.deepEqual([...registry.keys()], [registryKey('session-1')]);
        } finally {
          await recorder?.shutdown();
        }
        assert.equal(registry.size, 0, 'no factory left');
        assert.equal(
          process.listenerCount('exit'),
          listeners,
          'no exit listener left',
        );
        assert.deepEqual(fake.calls(), [], 'no delta command');
        assert.deepEqual(said, []);
      }),
    ));
});

describe('a session whose recording of subagents never starts', () => {
  it('says only that they are not recorded, with the package loaded (S12.2)', () =>
    withGlobalRegistry(undefined, () =>
      withFake(async (fake, sessions) => {
        const notDirectory = path.join(fake.root, 'not-a-directory');
        writeFileSync(notDirectory, '');
        const config = {stateDir: path.join(notDirectory, 'state')};
        const {session} = newSession(fake, {sessionFile: PARENT_FILE, config});
        sessions.push(session);
        const recorder = startSubagentRecorder({
          parent: session,
          config: testConfig(fake, config),
          sessionId: 'session-1',
          sessionFile: PARENT_FILE,
          cwd: fake.root,
          notify: () => {},
          commands: packageCommands,
        });
        assert.equal(recorder, undefined);
        assert.equal(shared[SYMBOL], undefined, 'no registry was made');
        assert.equal(
          subagentsLine(formatStatus(session.status())),
          'Subagents: not recorded in this session',
        );
      }),
    ));
});

describe('a session whose recorder of subagents throws as it starts', () => {
  /** A registry whose `set` throws, as one that something foreign made may. */
  class Refusing extends Map<string, ExtensionFactory> {
    override set(): this {
      throw new Error('registry is read-only');
    }
  }

  it('says why subagents are not recorded and what to do, and keeps syncing (S11.11, S12.2, S12.4)', () =>
    withFake(async (fake, sessions) => {
      const checkout = root(fake);
      const {session, host} = newSession(fake, {
        sessionFile: PARENT_FILE,
        checkout: REPO_CHECKOUT(checkout),
      });
      sessions.push(session);
      const stderr: string[] = [];
      const listeners = process.listenerCount('exit');
      let recorder: ReturnType<typeof startSubagentRecorder>;
      assert.doesNotThrow(() => {
        recorder = startSubagentRecorder({
          parent: session,
          config: testConfig(fake),
          sessionId: 'session-1',
          sessionFile: PARENT_FILE,
          cwd: checkout,
          notify: () => {},
          stderr: (l) => stderr.push(l),
          registry: new Refusing(),
          commands: packageCommands,
        });
      }, 'starting the recorder');
      assert.equal(recorder, undefined);
      assert.equal(
        subagentsLine(formatStatus(session.status())),
        'Subagents: not recorded in this session: recording subagents failed to start (Error: registry is read-only). Start pi again, and if it keeps failing set recordSubagents to false in delta.json',
      );
      assert.deepEqual(stderr, [
        'Delta: recording subagents failed to start (Error: registry is read-only)',
      ]);
      assert.equal(process.listenerCount('exit'), listeners);
      // The session itself records as it does without subagents.
      simpleRun(session, host, 'A prompt', 'An answer');
      await waitFor(
        () =>
          session.status().connection === 'connected' &&
          session.status().queued === 0,
        'the session connected and sent its records',
      );
      assert.ok(session.status().threadId, 'the session has a thread');
      assert.equal(session.status().error, undefined);
    }));

  it('says so even when what was thrown has no text (S11.11)', () =>
    withFake(async (fake, sessions) => {
      /** A registry whose `set` throws a value that can't be made a string. */
      class Throwing extends Map<string, ExtensionFactory> {
        override set(): this {
          throw Object.create(null);
        }
      }
      const {session} = newSession(fake, {sessionFile: PARENT_FILE});
      sessions.push(session);
      const stderr: string[] = [];
      let recorder: ReturnType<typeof startSubagentRecorder>;
      assert.doesNotThrow(() => {
        recorder = startSubagentRecorder({
          parent: session,
          config: testConfig(fake),
          sessionId: 'session-1',
          sessionFile: PARENT_FILE,
          cwd: fake.root,
          notify: () => {},
          stderr: (l) => stderr.push(l),
          registry: new Throwing(),
          commands: packageCommands,
        });
      }, 'starting the recorder');
      assert.equal(recorder, undefined);
      assert.equal(
        subagentsLine(formatStatus(session.status())),
        'Subagents: not recorded in this session: recording subagents failed to start (an error that has no text). Start pi again, and if it keeps failing set recordSubagents to false in delta.json',
      );
      assert.deepEqual(stderr, [
        'Delta: recording subagents failed to start (an error that has no text)',
      ]);
    }));
});

describe('a session where what stands in the registry’s place is not a map', () => {
  /** An object that looks enough like a map to be written to. */
  const calls: unknown[][] = [];
  const mapLike = {
    set: (...args: unknown[]) => calls.push(args),
    get: () => undefined,
    delete: () => false,
  };
  const cases: [string, () => unknown, string][] = [
    ['a plain object', () => ({}), 'Object'],
    ['a Set', () => new Set(['x']), 'Set'],
    ['a string', () => 'registry', 'string'],
    ['an object with the methods of a map', () => mapLike, 'Object'],
  ];
  for (const [what, make, type] of cases) {
    it(`leaves ${what} as it is, records nothing, and says what to do (S11.12, S12.2, S12.4)`, () => {
      calls.length = 0;
      const foreign = make();
      const before = foreign instanceof Set ? [...foreign] : undefined;
      return withGlobalRegistry(foreign, () =>
        withFake(async (fake, sessions) => {
          const {session} = newSession(fake, {sessionFile: PARENT_FILE});
          sessions.push(session);
          const stderr: string[] = [];
          const listeners = process.listenerCount('exit');
          const recorder = startSubagentRecorder({
            parent: session,
            config: testConfig(fake),
            sessionId: 'session-1',
            sessionFile: PARENT_FILE,
            cwd: fake.root,
            notify: () => {},
            stderr: (l) => stderr.push(l),
            commands: packageCommands,
          });
          // A recorder that started all the same would leave its listener.
          await recorder?.shutdown();
          assert.equal(recorder, undefined);
          assert.equal(shared[SYMBOL], foreign, 'the same value is there');
          assert.deepEqual(calls, [], 'nothing was written to it');
          if (foreign instanceof Set) assert.deepEqual([...foreign], before);
          const reason = `another extension stored a value of type ${type}, not a Map, under Symbol.for('@nicknisi/pi-shared/child-extensions'), where the subagents package keeps the extensions its subagents load; it was left as it is`;
          assert.equal(
            subagentsLine(formatStatus(session.status())),
            `Subagents: not recorded in this session: ${reason}. Update or remove the extension that stored it, then start pi again`,
          );
          assert.deepEqual(stderr, [`Delta: ${reason}`]);
          assert.equal(process.listenerCount('exit'), listeners);
        }),
      );
    });
  }

  it('says so through the entry file, and leaves the value as it is (S11.12, S12.2)', async () => {
    const foreign = {made: 'by another extension'};
    let held: unknown;
    const result = await startedWith(
      'registry-8',
      foreign,
      packageCommands,
      () => {
        held = shared[SYMBOL];
      },
    );
    assert.match(
      result.line ?? '',
      /^Subagents: not recorded in this session: .*type Object, not a Map, under Symbol\.for\('@nicknisi\/pi-shared\/child-extensions'\).*\. Update or remove the extension/,
    );
    assert.equal(held, foreign);
    assert.equal(result.during, undefined, 'no map was made');
    assert.deepEqual(foreign, {made: 'by another extension'});
  });

  it('makes the registry where null stands, as pi-shared does (S11.1)', () =>
    withGlobalRegistry(null, () =>
      withFake(async (fake, sessions) => {
        const {session} = newSession(fake, {sessionFile: PARENT_FILE});
        sessions.push(session);
        const recorder = startSubagentRecorder({
          parent: session,
          config: testConfig(fake),
          sessionId: 'session-1',
          sessionFile: PARENT_FILE,
          cwd: fake.root,
          notify: () => {},
          commands: packageCommands,
        });
        try {
          assert.ok(recorder, 'the recorder started');
          assert.ok(shared[SYMBOL] instanceof Map, 'a map is there');
          assert.deepEqual(
            [...(shared[SYMBOL] as Registry).keys()],
            [registryKey('session-1')],
          );
          assert.equal(session.status().subagents.state, 'on');
        } finally {
          await recorder?.shutdown();
        }
      }),
    ));
});

/** The keys of what is under the symbol, if it is a map. */
function keysOf(value: unknown): string[] | undefined {
  return value instanceof Map ? [...value.keys()] : undefined;
}

/**
 * Loads the entry file with a stub `pi` whose `getCommands` is `getCommands`
 * (undefined: it has none), starts a session, runs `/delta status` and shuts
 * the session down. Gives the status's line about subagents, and the keys in
 * the map while the session ran and afterwards.
 */
async function startedWith(
  sessionId: string,
  existing: unknown,
  getCommands: Commands | undefined,
  /** Called while the session runs, after `/delta status`. */
  inspect?: () => void,
): Promise<{
  line: string | undefined;
  during: string[] | undefined;
  after: string[] | undefined;
}> {
  type Handler = (event: unknown, ctx: unknown) => unknown;
  const handlers = new Map<string, Handler>();
  let command: ((args: string, ctx: unknown) => Promise<void>) | undefined;
  const pi = {
    on(name: string, handler: Handler) {
      handlers.set(name, handler);
      return () => {};
    },
    registerCommand(_name: string, c: {handler: typeof command}) {
      command = c.handler;
    },
    registerMessageRenderer() {},
    getSessionName: () => undefined,
    sendMessage() {},
    ...(getCommands ? {getCommands} : {}),
  };
  const notes: string[] = [];
  const ctx = {
    cwd: agentDir, // not a Git checkout: manual mode, nothing spawned
    hasUI: true,
    isIdle: () => true,
    abort() {},
    ui: {notify: (m: string) => notes.push(m), setStatus() {}},
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => `/tmp/${sessionId}.jsonl`,
    },
  };
  let during: string[] | undefined;
  let afterwards: string[] | undefined;
  await withGlobalRegistry(existing, async () => {
    process.env.PI_DELTA = '1';
    extension(pi as unknown as ExtensionAPI);
    try {
      await handlers.get('session_start')?.({type: 'session_start'}, ctx);
      await command?.('status', ctx);
      inspect?.();
      during = keysOf(shared[SYMBOL]);
    } finally {
      await handlers.get('session_shutdown')?.({type: 'session_shutdown'}, ctx);
      afterwards = keysOf(shared[SYMBOL]);
      delete process.env.PI_DELTA;
    }
  });
  return {
    line: subagentsLine(notes.join('\n')),
    during,
    after: afterwards,
  };
}

/** A map another extension made and put its own factory in. */
const othersRegistry = (): Registry => new Map([['other', () => {}]]);

describe('/delta status as a session starts', () => {
  it('counts subagent threads when pi has the package’s commands and nothing had made the registry (S12.2)', async () => {
    const key = registryKey('registry-1');
    assert.deepEqual(
      await startedWith('registry-1', undefined, packageCommands),
      {line: COUNTS_NONE, during: [key], after: []},
    );
  });

  it('counts subagent threads when pi has the package’s commands and another extension had made the registry (S12.2)', async () => {
    const key = registryKey('registry-2');
    assert.deepEqual(
      await startedWith('registry-2', othersRegistry(), packageCommands),
      {line: COUNTS_NONE, during: ['other', key], after: ['other']},
    );
  });

  it('says no subagents package was found when pi has none of its commands, and registers all the same (S11.1, S12.2)', async () => {
    const key = registryKey('registry-3');
    // Prompt templates by the same names aren't the package.
    const templates: Commands = () => [
      {name: 'delta', source: 'extension'},
      {name: 'fleet', source: 'prompt'},
      {name: 'patches', source: 'prompt'},
    ];
    assert.deepEqual(await startedWith('registry-3', undefined, templates), {
      line: NOT_FOUND,
      during: [key],
      after: [],
    });
  });

  for (const name of ['fleet', 'patches']) {
    const sessionId = `registry-only-${name}`;
    it(`says no subagents package was found when pi has only its ${name} command, and registers all the same (S11.1, S12.2)`, async () => {
      const only: Commands = () => [{name, source: 'extension'}];
      assert.deepEqual(await startedWith(sessionId, undefined, only), {
        line: NOT_FOUND,
        during: [registryKey(sessionId)],
        after: [],
      });
    });
  }

  it('says no subagents package was found when another extension had made the registry and pi has none of its commands (S12.2)', async () => {
    const key = registryKey('registry-4');
    assert.deepEqual(
      await startedWith('registry-4', othersRegistry(), noCommands),
      {line: NOT_FOUND, during: ['other', key], after: ['other']},
    );
  });

  it('counts subagent threads, claiming nothing about the package, when reading pi’s commands throws (S12.2)', async () => {
    const key = registryKey('registry-5');
    assert.deepEqual(await startedWith('registry-5', undefined, unreadable), {
      line: COUNTS_NONE,
      during: [key],
      after: [],
    });
  });

  it('counts subagent threads, claiming nothing about the package, when pi can’t list commands (S12.2)', async () => {
    const key = registryKey('registry-6');
    assert.deepEqual(await startedWith('registry-6', undefined, undefined), {
      line: COUNTS_NONE,
      during: [key],
      after: [],
    });
  });
});
