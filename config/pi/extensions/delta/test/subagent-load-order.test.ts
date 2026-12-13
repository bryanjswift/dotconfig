// A subagent that loads its extensions before this extension has started on
// its session, as a run the subagents package resumes from its own
// `session_start` can when pi loads that package first (SPEC.md S11.14 and
// L15.21): the stand-in `subagent-standby.ts` registers as pi loads the
// extension. Against the fake `delta`, with the fake subagent of
// `subagent-harness.ts`; the entry file with a stub `pi`, in an agent
// directory of its own.

import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, describe, it} from 'node:test';
import type {
  ExtensionAPI,
  ExtensionFactory,
} from '@earendil-works/pi-coding-agent';
import {startSubagentStandby} from '../subagent-standby.ts';
import {CHILD_EVENTS, registryKey} from '../subagents.ts';
import {
  captureCalls,
  type FakeDelta,
  sleep,
  waitFor,
  withFake,
} from './helpers.ts';
import {
  childDone,
  childRecords,
  kinds,
  parentReady,
  recordedTexts,
  root,
  Subagent,
  shutdown,
  startParent,
  stateFiles,
} from './subagent-harness.ts';

const agentDir = mkdtempSync(path.join(os.tmpdir(), 'pi-delta-order-'));
process.env.PI_CODING_AGENT_DIR = agentDir;
// Sessions here that aren't given a fake are `manual` and run nothing; were
// that to change, they still wouldn't run a real `delta`.
writeFileSync(
  path.join(agentDir, 'delta.json'),
  JSON.stringify({deltaBinary: path.join(agentDir, 'no-delta')}),
);
after(() => rmSync(agentDir, {recursive: true, force: true}));

const {default: extension} = await import('../index.ts');

type Registry = Map<string, ExtensionFactory>;
type Handler = (event: unknown, ctx: unknown) => unknown;

const SYMBOL = Symbol.for('@nicknisi/pi-shared/child-extensions');
const shared = globalThis as Record<symbol, unknown>;
const LOADING = /^dotconfig-delta:loading:/;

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

/** This extension's keys in the map, sorted. */
function ours(): string[] {
  const value = shared[SYMBOL];
  if (!(value instanceof Map)) return [];
  return [...value.keys()]
    .filter((k) => k.startsWith('dotconfig-delta'))
    .sort();
}

/** The entry file loaded with a stub `pi`, as pi loads it. */
function load(): {
  emit(type: string, ctx: unknown): unknown;
} {
  const handlers = new Map<string, Handler>();
  extension({
    on(name: string, handler: Handler) {
      handlers.set(name, handler);
      return () => {};
    },
    registerCommand() {},
    registerMessageRenderer() {},
    getSessionName: () => undefined,
    sendMessage() {},
  } as unknown as ExtensionAPI);
  return {emit: (type, ctx) => handlers.get(type)?.({type}, ctx)};
}

/** A session's `ctx` for the entry file. */
function sessionCtx(
  cwd: string,
  sessionId: string,
  sessionFile: string | undefined,
) {
  return {
    cwd,
    hasUI: true,
    isIdle: () => true,
    abort() {},
    ui: {notify() {}, setStatus() {}},
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => sessionFile,
    },
  };
}

/**
 * Runs `fn` with a Git checkout that has a remote, and `delta.json` in an
 * agent directory of the fake's own that makes it sync privately through
 * the fake: what pi loads, the entry file then finds there.
 */
function withSyncing(
  fn: (fake: FakeDelta, repo: string) => Promise<void>,
  settings: Record<string, unknown> = {},
): Promise<void> {
  return withGlobalRegistry(undefined, () =>
    withFake(async (fake) => {
      const repo = path.join(fake.root, 'repo');
      mkdirSync(repo);
      execFileSync('git', ['init', '--quiet', repo]);
      execFileSync('git', [
        '-C',
        repo,
        'remote',
        'add',
        'origin',
        'https://example.invalid/repo.git',
      ]);
      writeFileSync(
        path.join(fake.root, 'delta.json'),
        JSON.stringify({
          defaultMode: 'private',
          deltaBinary: fake.binary,
          stateDir: fake.stateDir,
          ...settings,
        }),
      );
      process.env.PI_CODING_AGENT_DIR = fake.root;
      process.env.PI_DELTA = '1';
      try {
        await fn(fake, realpathSync(repo));
      } finally {
        process.env.PI_CODING_AGENT_DIR = agentDir;
        delete process.env.PI_DELTA;
        delete process.env.PI_SUBAGENTS_DIR;
      }
    }),
  );
}

/** Runs `fn` with the entry file on, in a session that is `manual`. */
async function withManual(fn: () => Promise<void>): Promise<void> {
  process.env.PI_DELTA = '1';
  try {
    await fn();
  } finally {
    delete process.env.PI_DELTA;
  }
}

/** Every file in the state directory that names the subagent. */
function filesOf(fake: FakeDelta, sessionId: string): string[] {
  try {
    return readdirSync(fake.stateDir, {recursive: true})
      .map(String)
      .filter((name) => name.includes(sessionId));
  } catch {
    return [];
  }
}

/**
 * Waits until the subagent's run has reached Delta and its controller has
 * shut down: `childDone` alone can find no controller yet, before the
 * session knows its mode.
 */
async function recorded(
  fake: FakeDelta,
  parent: Parameters<typeof childDone>[0],
  sessionId: string,
): Promise<void> {
  await waitFor(
    () => kinds(childRecords(fake, sessionId)).includes('idle'),
    'the subagent’s run recorded',
  );
  await childDone(parent);
}

/** The timers and handles that keep the process alive, counted by kind. */
function resources(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const kind of process.getActiveResourcesInfo()) {
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return counts;
}

describe('the stand-in registered as pi loads the extension', () => {
  it('sets no timer while it holds a subagent’s events, and leaves none after it gives up (L15.21)', async () => {
    const registry: Registry = new Map();
    const before = resources();
    const standby = startSubagentStandby({registry, holdMs: 20});
    assert.ok(standby);
    const child = new Subagent('child-held', '/tmp').load(registry);
    child.start('A task');
    assert.deepEqual(resources(), before, 'holding added nothing');
    await sleep(40);
    child.answer('An answer'); // the minute (here 20 ms) has passed
    assert.equal(standby.registered, false, 'it gave up');
    assert.deepEqual(resources(), before, 'nothing of it is left');
  });

  it('listens to every event the recorder’s factory listens to (S11.14)', () =>
    withFake(async (fake, sessions) => {
      const names = (factory: ExtensionFactory) => {
        const heard: string[] = [];
        factory({
          on: (name: string) => {
            heard.push(name);
            return () => {};
          },
        } as unknown as ExtensionAPI);
        return heard.sort();
      };
      const registry: Registry = new Map();
      const standby = startSubagentStandby({registry});
      assert.ok(standby);
      const parent = startParent(fake, sessions, {registry});
      try {
        const recorders = names(parent.recorder.factory);
        assert.deepEqual(recorders, [...CHILD_EVENTS].sort());
        assert.deepEqual(names(standby.factory), recorders);
      } finally {
        standby.release();
        await shutdown(parent);
      }
    }));
});

describe('a subagent that loads its extensions before the session has started here', () => {
  it('is recorded under the session’s thread, as a run pi resumes can be, whatever the order pi loads extensions in (S11.14, S11.1)', () =>
    withSyncing(async (fake, repo) => {
      const sessionFile = path.join(fake.root, 'session-early.jsonl');
      const ctx = sessionCtx(repo, 'session-early', sessionFile);
      const pi = load();
      try {
        const child = new Subagent('child-early', repo, sessionFile).load(
          sharedRegistry(),
        );
        child.run('A task', 'Done');
        pi.emit('session_start', ctx);
        await waitFor(
          () => recordedTexts(fake, 'child-early').length === 2,
          'the subagent recorded',
        );
        assert.deepEqual(recordedTexts(fake, 'child-early'), [
          'A task',
          'Done',
        ]);
        const parentThread = fake.threadOf('session-early');
        assert.ok(parentThread, 'the session has a thread');
        const childThread = fake.threadOf('child-early') as string;
        assert.equal(fake.state().threads[childThread]?.parent, parentThread);
      } finally {
        await pi.emit('session_shutdown', ctx);
      }
      assert.deepEqual(ours(), [], 'nothing is left registered');
    }));

  it('is handed over in the same step as the session starts, so a subagent copying the map then loads one factory of ours (S11.14)', () =>
    withGlobalRegistry(undefined, () =>
      withManual(async () => {
        const ctx = sessionCtx(agentDir, 'order-sync', '/tmp/order-sync.jsonl');
        const pi = load();
        assert.equal(ours().filter((k) => LOADING.test(k)).length, 1);
        try {
          void pi.emit('session_start', ctx);
          assert.deepEqual(ours(), [registryKey('order-sync')]);
        } finally {
          await pi.emit('session_shutdown', ctx);
        }
        assert.deepEqual(ours(), []);
      }),
    ));

  it('reaches Delta in the order it said things, before and after the session started, once each (S11.14)', () =>
    withFake(async (fake, sessions) => {
      const registry: Registry = new Map();
      const standby = startSubagentStandby({registry});
      assert.ok(standby);
      const child = new Subagent('child-1', root(fake)).load(registry);
      child.start('A task');
      const parent = startParent(fake, sessions, {registry});
      standby.handOver(parent.recorder);
      try {
        child.answer('Done');
        child.settle();
        await recorded(fake, parent, 'child-1');
        assert.deepEqual(recordedTexts(fake, 'child-1'), ['A task', 'Done']);
        assert.deepEqual(
          kinds(childRecords(fake, 'child-1')).filter(
            (k) => k !== 'session_info_update',
          ),
          ['running', 'user_message', 'agent_message', 'idle'],
        );
      } finally {
        await shutdown(parent);
      }
    }));

  it('is judged by its session as it was when it first did something, not as the session started (S11.14, S11.2)', () =>
    withFake(async (fake, sessions) => {
      const registry: Registry = new Map();
      const standby = startSubagentStandby({registry});
      assert.ok(standby);
      const child = new Subagent('child-new', root(fake)).load(registry);
      child.start('A task');
      // pi adds the prompt to the subagent's session: it now has a message,
      // as a resumed run that wasn't recorded would.
      child.entries.push({type: 'message'});
      const parent = startParent(fake, sessions, {registry});
      standby.handOver(parent.recorder);
      try {
        child.answer('Done');
        child.settle();
        await recorded(fake, parent, 'child-new');
        assert.deepEqual(recordedTexts(fake, 'child-new'), ['A task', 'Done']);
      } finally {
        await shutdown(parent);
      }
    }));

  it('continues the thread of a run that was recorded (S11.14, S11.5)', () =>
    withFake(async (fake, sessions) => {
      const first = startParent(fake, sessions);
      await parentReady(first);
      new Subagent('child-1', first.root)
        .load(first.registry)
        .run('A task', 'Interrupted');
      await childDone(first);
      await shutdown(first);
      const thread = fake.threadOf('child-1');
      assert.ok(thread);

      const registry: Registry = new Map();
      const standby = startSubagentStandby({registry});
      assert.ok(standby);
      const resumed = new Subagent('child-1', first.root).load(registry);
      resumed.entries = [{type: 'message'}];
      resumed.run('Continue', 'Done');
      const parent = startParent(fake, sessions, {registry});
      standby.handOver(parent.recorder);
      try {
        await waitFor(
          () => recordedTexts(fake, 'child-1').includes('Done'),
          'the resumed run recorded',
        );
        assert.equal(fake.threadOf('child-1'), thread);
        assert.deepEqual(recordedTexts(fake, 'child-1'), [
          'A task',
          'Interrupted',
          'Continue',
          'Done',
        ]);
      } finally {
        await shutdown(parent);
      }
    }));

  it('doesn’t make a tool call wait, and its call is recorded but not attributed (S11.14, L15.18, S11.7)', () =>
    withFake(async (fake, sessions) => {
      const registry: Registry = new Map();
      const standby = startSubagentStandby({registry});
      assert.ok(standby);
      const child = new Subagent('child-1', root(fake)).load(registry);
      child.start('A task');
      const wait = child.callTool('t-1', 'bash', {command: 'true'});
      assert.equal(wait, undefined, 'pi isn’t asked to wait');
      child.toolEnd('t-1', 'bash', 'ok');
      child.answer('Done');
      child.settle();
      const parent = startParent(fake, sessions, {registry});
      standby.handOver(parent.recorder);
      try {
        await recorded(fake, parent, 'child-1');
        assert.ok(kinds(childRecords(fake, 'child-1')).includes('tool'));
        assert.deepEqual(
          captureCalls(fake).filter((c) => c.includes('t-1')),
          [],
          'the call wasn’t captured',
        );
      } finally {
        await shutdown(parent);
      }
    }));

  it('isn’t recorded when it is another session’s, while the session’s own beside it is (S11.14, S11.1)', () =>
    withFake(async (fake, sessions) => {
      const registry: Registry = new Map();
      const standby = startSubagentStandby({registry});
      assert.ok(standby);
      const own = new Subagent('child-own', root(fake)).load(registry);
      const other = new Subagent(
        'child-other',
        root(fake),
        '/tmp/another-session.jsonl',
      ).load(registry);
      own.run('Ours', 'Done');
      other.run('Not ours', 'Done');
      const parent = startParent(fake, sessions, {registry});
      standby.handOver(parent.recorder);
      try {
        await recorded(fake, parent, 'child-own');
        assert.deepEqual(recordedTexts(fake, 'child-own'), ['Ours', 'Done']);
        assert.equal(fake.producer('child-other'), undefined);
        assert.deepEqual(stateFiles(fake, 'child-other'), []);
      } finally {
        await shutdown(parent);
      }
    }));
});

describe('a session that turns out not to record subagents', () => {
  it('keeps no file and runs no delta command for a subagent that loaded early, and leaves nothing registered: a subagent’s own session (S11.14)', () =>
    withSyncing(async (fake, repo) => {
      const subagentsDir = path.join(fake.root, 'pi-subagents');
      process.env.PI_SUBAGENTS_DIR = subagentsDir;
      const sessionFile = path.join(subagentsDir, 'sessions', 'opened.jsonl');
      const ctx = sessionCtx(repo, 'opened', sessionFile);
      const pi = load();
      try {
        const child = new Subagent('child-dormant', repo, sessionFile).load(
          sharedRegistry(),
        );
        child.start('A task');
        assert.equal(
          child.callTool('t-1', 'write', {path: 'x'}),
          undefined,
          'no tool call waits',
        );
        pi.emit('session_start', ctx);
        assert.deepEqual(ours(), [], 'nothing is registered');
        child.toolEnd('t-1', 'write', 'ok');
        child.answer('Done');
        child.settle();
        await sleep(200);
        assert.deepEqual(filesOf(fake, 'child-dormant'), []);
        assert.deepEqual(fake.calls(), [], 'no delta command');
      } finally {
        await pi.emit('session_shutdown', ctx);
      }
      assert.deepEqual(filesOf(fake, 'child-dormant'), []);
      assert.deepEqual(fake.calls(), []);
    }));

  it('keeps nothing of a subagent that loaded early, and leaves nothing registered: no session file (S11.14)', () =>
    withSyncing(async (fake, repo) => {
      const ctx = sessionCtx(repo, 'ephemeral', undefined);
      const pi = load();
      try {
        const child = new Subagent(
          'child-ephemeral',
          repo,
          path.join(fake.root, 'elsewhere.jsonl'),
        ).load(sharedRegistry());
        child.run('A task', 'Done');
        pi.emit('session_start', ctx);
        assert.deepEqual(ours(), []);
        await sleep(100);
        assert.deepEqual(filesOf(fake, 'child-ephemeral'), []);
        assert.deepEqual(fake.calls(), []);
      } finally {
        await pi.emit('session_shutdown', ctx);
      }
    }));

  it('registers nothing as pi loads the extension when recordSubagents is off in delta.json (S11.14, S11.1)', () =>
    withSyncing(
      async () => {
        load();
        assert.equal(shared[SYMBOL], undefined, 'no map was made');
      },
      {recordSubagents: false},
    ));
});

describe('what the stand-in registers', () => {
  it('is under a key of each load’s own, so two sessions loading in one process don’t displace each other (S11.14, S11.1)', () =>
    withGlobalRegistry(undefined, () =>
      withManual(async () => {
        const a = load();
        const b = load();
        const loading = ours();
        assert.equal(loading.length, 2);
        assert.ok(loading.every((k) => LOADING.test(k)));
        const ctxA = sessionCtx(agentDir, 'order-a', '/tmp/order-a.jsonl');
        const ctxB = sessionCtx(agentDir, 'order-b', '/tmp/order-b.jsonl');
        try {
          a.emit('session_start', ctxA);
          const left = ours().filter((k) => LOADING.test(k));
          assert.equal(left.length, 1, 'only its own key was swapped');
          assert.ok(loading.includes(left[0] as string));
          assert.ok(ours().includes(registryKey('order-a')));
          b.emit('session_start', ctxB);
          assert.deepEqual(ours(), [
            registryKey('order-a'),
            registryKey('order-b'),
          ]);
        } finally {
          await a.emit('session_shutdown', ctxA);
          assert.deepEqual(ours(), [registryKey('order-b')]);
          await b.emit('session_shutdown', ctxB);
        }
        assert.deepEqual(ours(), []);
      }),
    ));

  it('is removed when the session shuts down without having started (S11.14)', () =>
    withGlobalRegistry(undefined, () =>
      withManual(async () => {
        const pi = load();
        assert.equal(ours().length, 1);
        await pi.emit('session_shutdown', {});
        assert.deepEqual(ours(), []);
      }),
    ));

  it('is put in a map made where null stands, as pi-shared does (S11.12, S11.14)', () =>
    withGlobalRegistry(null, () =>
      withManual(async () => {
        const pi = load();
        assert.ok(shared[SYMBOL] instanceof Map, 'a map is there');
        assert.equal(ours().length, 1);
        await pi.emit('session_shutdown', {});
        assert.deepEqual(ours(), []);
      }),
    ));

  it('is nothing where something that isn’t a map stands, which is left as it is and reported once, as the session starts (S11.12, S11.14)', async () => {
    const calls: unknown[][] = [];
    const foreign = {
      set: (...args: unknown[]) => calls.push(args),
      get: () => undefined,
      delete: () => false,
    };
    const errors: string[] = [];
    const saved = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    };
    try {
      await withGlobalRegistry(foreign, () =>
        withManual(async () => {
          const pi = load();
          assert.deepEqual(errors, [], 'nothing reported as pi loads it');
          const ctx = sessionCtx(agentDir, 'order-foreign', '/tmp/o-f.jsonl');
          try {
            pi.emit('session_start', ctx);
          } finally {
            await pi.emit('session_shutdown', ctx);
          }
          assert.equal(shared[SYMBOL], foreign, 'the same value is there');
        }),
      );
    } finally {
      console.error = saved;
    }
    assert.deepEqual(calls, [], 'nothing was written to it');
    assert.equal(errors.length, 1);
    assert.match(errors[0] as string, /type Object, not a Map/);
  });
});

describe('a stand-in whose session doesn’t start within its limit', () => {
  it('gives up: drops what it held and leaves the map, and the session that starts afterwards records later subagents and says once that an earlier one wasn’t (L15.21, S11.6)', () =>
    withFake(async (fake, sessions) => {
      const registry: Registry = new Map();
      const standby = startSubagentStandby({registry, holdMs: 50});
      assert.ok(standby);
      const early = new Subagent('child-early', root(fake)).load(registry);
      early.start('An early task');
      await sleep(80);
      assert.ok(standby.registered, 'it sets no timer: nothing came yet');
      early.answer('A late answer');
      assert.equal(standby.registered, false, 'it gave up at the next event');
      assert.deepEqual([...registry.keys()], []);
      const parent = startParent(fake, sessions, {registry});
      standby.handOver(parent.recorder);
      try {
        await parentReady(parent);
        early.settle();
        const later = new Subagent('child-later', parent.root).load(registry);
        later.run('A later task', 'Done');
        await childDone(parent);
        assert.deepEqual(recordedTexts(fake, 'child-later'), [
          'A later task',
          'Done',
        ]);
        assert.equal(fake.producer('child-early'), undefined);
        assert.deepEqual(stateFiles(fake, 'child-early'), []);
        assert.equal(parent.notes.length, 1);
        assert.match(
          parent.notes[0] as string,
          /a subagent that started before recording began in this session isn't recorded/,
        );
      } finally {
        await shutdown(parent);
      }
    }));

  it('says nothing when what it gave up on was another session’s subagent (L15.21, S11.6)', () =>
    withFake(async (fake, sessions) => {
      const registry: Registry = new Map();
      const standby = startSubagentStandby({registry, holdMs: 20});
      assert.ok(standby);
      const other = new Subagent(
        'child-other',
        root(fake),
        '/tmp/another-session.jsonl',
      ).load(registry);
      other.start('Not ours');
      await sleep(40);
      const parent = startParent(fake, sessions, {registry});
      standby.handOver(parent.recorder);
      try {
        assert.equal(standby.registered, false, 'it gave up at the hand-over');
        await parentReady(parent);
        assert.deepEqual(parent.notes, []);
      } finally {
        await shutdown(parent);
      }
    }));
});
