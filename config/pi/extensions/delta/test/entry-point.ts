// Driving the extension through its entry point (`index.ts`) as pi does: a
// stub `pi` that records what the extension asks of it, a stub `ctx` for
// each session, and an agent directory whose `delta.json` runs the stand-in
// for `delta`. pi's own events are fired by calling the registered handlers.

import {execFileSync} from 'node:child_process';
import {mkdirSync, realpathSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import extension from '../index.ts';
import type {FakeDelta} from './helpers.ts';

type Handler = (event: unknown, ctx: unknown) => unknown;

/** One loaded copy of the extension, and what it asked of pi. */
export interface Loaded {
  /** The `pi` the extension was given. */
  pi: ExtensionAPI;
  handlers: Map<string, Handler>;
  commands: Map<string, {handler: (args: string, ctx: unknown) => unknown}>;
  /** Each `pi.sendMessage`, with its options. */
  sent: {message: {customType?: string; content?: unknown}; options: unknown}[];
  /** Each `pi.sendUserMessage`, which would start a run. */
  userMessages: unknown[];
  /** Fires pi event `name` at this copy's handler, if it has one. */
  fire(name: string, event: Record<string, unknown>, ctx: Ctx): Promise<void>;
}

/**
 * Loads the extension as pi does at startup and after `/reload`, `/new`,
 * `/resume` and `/fork`: the factory runs again with a new `pi`.
 */
export function load(): Loaded {
  const handlers = new Map<string, Handler>();
  const loaded: Omit<Loaded, 'pi'> = {
    handlers,
    commands: new Map(),
    sent: [],
    userMessages: [],
    async fire(name, event, ctx) {
      await handlers.get(name)?.({type: name, ...event}, ctx);
    },
  };
  const pi = {
    on(name: string, handler: Handler) {
      handlers.set(name, handler);
      return () => {};
    },
    registerCommand(
      name: string,
      command: {handler: (args: string, ctx: unknown) => unknown},
    ) {
      loaded.commands.set(name, command);
    },
    registerMessageRenderer() {},
    getSessionName: () => undefined,
    getCommands: () => [],
    sendMessage(message: Loaded['sent'][number]['message'], options: unknown) {
      loaded.sent.push({message, options});
    },
    sendUserMessage(content: unknown) {
      loaded.userMessages.push(content);
    },
    events: {emit() {}, on: () => () => {}},
  };
  const api = pi as unknown as ExtensionAPI;
  extension(api);
  return {...loaded, pi: api};
}

export interface Ctx {
  cwd: string;
  hasUI: boolean;
  /** What the extension showed with `ctx.ui.notify`. */
  notes: string[];
  idle: boolean;
  isIdle(): boolean;
  abort(): void;
  ui: {
    notify(message: string): void;
    setStatus(key: string, text: string | undefined): void;
  };
  sessionManager: {
    getSessionId(): string;
    getSessionFile(): string;
  };
}

/** pi's context for session `sessionId`, open in `cwd`. */
export function context(fake: FakeDelta, sessionId: string, cwd: string): Ctx {
  const ctx: Ctx = {
    cwd,
    hasUI: true,
    notes: [],
    idle: true,
    isIdle: () => ctx.idle,
    abort() {},
    ui: {
      notify(message) {
        ctx.notes.push(message);
      },
      setStatus() {},
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () =>
        path.join(fake.root, 'sessions', `${sessionId}.jsonl`),
    },
  };
  return ctx;
}

/**
 * Runs `fn` with pi's agent directory at `<fake.root>/agent`, whose
 * `delta.json` runs the stand-in, keeps the state with it, makes every
 * checkout private and records no subagents, plus `settings`. `PI_DELTA` is
 * set to 1, so that the environment the tests run in can't turn it off.
 */
export async function withAgentDir(
  fake: FakeDelta,
  settings: Record<string, unknown>,
  fn: (agentDir: string) => Promise<void>,
): Promise<void> {
  const agentDir = path.join(fake.root, 'agent');
  mkdirSync(agentDir, {recursive: true});
  writeFileSync(
    path.join(agentDir, 'delta.json'),
    JSON.stringify({
      defaultMode: 'private',
      deltaBinary: fake.binary,
      stateDir: fake.stateDir,
      recordSubagents: false,
      ...settings,
    }),
  );
  const was = {
    dir: process.env.PI_CODING_AGENT_DIR,
    on: process.env.PI_DELTA,
  };
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_DELTA = '1';
  try {
    await fn(agentDir);
  } finally {
    restore('PI_CODING_AGENT_DIR', was.dir);
    restore('PI_DELTA', was.on);
  }
}

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/**
 * A new Git checkout at `dir` with a remote named origin, which is never
 * reached, so that a session there syncs and mounts it. Its real path.
 */
export function gitCheckout(dir: string): string {
  mkdirSync(dir, {recursive: true});
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], {stdio: 'ignore'});
  git('init', '-q');
  git('remote', 'add', 'origin', 'https://example.com/team/repo.git');
  return realpathSync(dir);
}

/** One run of the agent in pi: a prompt, an answer, settled. */
export async function run(
  loaded: Loaded,
  ctx: Ctx,
  prompt: string,
  answer: string,
): Promise<void> {
  ctx.idle = false;
  await loaded.fire('agent_start', {}, ctx);
  await loaded.fire(
    'message_end',
    {message: {role: 'user', content: prompt}},
    ctx,
  );
  await loaded.fire(
    'message_end',
    {
      message: {
        role: 'assistant',
        content: [{type: 'text', text: answer}],
        stopReason: 'stop',
      },
    },
    ctx,
  );
  ctx.idle = true;
  await loaded.fire('agent_settled', {aborted: false}, ctx);
}

/**
 * Runs `/delta status` until what it last showed matches `pattern`, for at
 * most as long as `waitFor` waits.
 */
export async function statusShows(
  loaded: Loaded,
  ctx: Ctx,
  pattern: RegExp,
): Promise<void> {
  const start = Date.now();
  for (;;) {
    await loaded.commands.get('delta')?.handler('status', ctx);
    if (pattern.test(ctx.notes.at(-1) ?? '')) return;
    if (Date.now() - start > 8000) {
      throw new Error(`timed out waiting for /delta status to show ${pattern}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}
