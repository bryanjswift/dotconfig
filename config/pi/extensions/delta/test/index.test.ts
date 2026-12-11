// The entry file's wiring, with a stub `pi` and `ctx`. The agent directory
// points at a temp folder, so the real ~/.pi/agent/delta.json never matters.

import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, describe, it} from 'node:test';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';

const agentDir = mkdtempSync(path.join(os.tmpdir(), 'pi-delta-index-'));
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => rmSync(agentDir, {recursive: true, force: true}));

const {default: extension} = await import('../index.ts');
const {registryKey} = await import('../subagents.ts');

type Handler = (event: unknown, ctx: unknown) => unknown;

type Command = {handler: (args: string, ctx: unknown) => Promise<void>};

/** `slashCommands` is what pi has registered, as `getCommands` reports it. */
function stubPi(slashCommands: {name: string; source: string}[] = []) {
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, Command>();
  const renderers = new Map<string, unknown>();
  const pi = {
    on(name: string, handler: Handler) {
      handlers.set(name, handler);
      return () => {};
    },
    registerCommand(name: string, command: Command) {
      commands.set(name, command);
    },
    registerMessageRenderer(type: string, renderer: unknown) {
      renderers.set(type, renderer);
    },
    getSessionName: () => undefined,
    getCommands: () => slashCommands,
    sendMessage() {},
  };
  return {pi: pi as unknown as ExtensionAPI, handlers, commands, renderers};
}

function stubCtx(sessionFile: string | undefined) {
  const notes: string[] = [];
  const statuses: [string, string | undefined][] = [];
  return {
    notes,
    statuses,
    cwd: agentDir, // not a Git checkout: manual mode, nothing spawned
    hasUI: true,
    isIdle: () => true,
    abort() {},
    ui: {
      notify(message: string) {
        notes.push(message);
      },
      setStatus(key: string, text: string | undefined) {
        statuses.push([key, text]);
      },
    },
    sessionManager: {
      getSessionId: () => 'sess-index',
      getSessionFile: () => sessionFile,
    },
  };
}

describe('index', () => {
  it('registers nothing when disabled (S3.1)', () => {
    process.env.PI_DELTA = '0';
    const {pi, handlers, commands, renderers} = stubPi();
    extension(pi);
    assert.equal(handlers.size + commands.size + renderers.size, 0);
  });

  it('stays inert for an ephemeral session, and /delta says why (S3.3)', async () => {
    process.env.PI_DELTA = '1';
    const {pi, handlers, commands, renderers} = stubPi();
    extension(pi);
    assert.ok(renderers.has('delta-activity'));
    const ctx = stubCtx(undefined);
    await handlers.get('session_start')?.({type: 'session_start'}, ctx);
    await handlers.get('agent_start')?.({type: 'agent_start'}, ctx);
    await commands.get('delta')?.handler('status', ctx);
    assert.match(ctx.notes.join('\n'), /not active.*no session file/);
    await handlers.get('session_shutdown')?.({type: 'session_shutdown'}, {});
    assert.equal(existsSync(path.join(agentDir, 'delta')), false);
  });

  it('shows a footer status, answers /delta, and clears the footer (S12.1)', async () => {
    process.env.PI_DELTA = '1';
    const {pi, handlers, commands} = stubPi();
    extension(pi);
    const ctx = stubCtx('/tmp/sess-footer.jsonl');
    ctx.sessionManager.getSessionId = () => 'sess-footer';
    await handlers.get('session_start')?.({type: 'session_start'}, ctx);
    await commands.get('delta')?.handler('', ctx);
    assert.match(ctx.notes.join('\n'), /Mode: manual/);
    assert.deepEqual(ctx.statuses.at(-1), ['delta', 'Δ○']);
    await handlers.get('session_shutdown')?.({type: 'session_shutdown'}, ctx);
    assert.deepEqual(ctx.statuses.at(-1), ['delta', undefined]);
  });

  /**
   * Starts a session in a process where nothing has made pi-shared's map of
   * child extensions, and runs `check` after `/delta status`.
   */
  async function withoutRegistry(
    sessionId: string,
    slashCommands: {name: string; source: string}[],
    check: (status: string, registry: () => unknown) => Promise<void> | void,
  ): Promise<void> {
    const g = globalThis as Record<symbol, unknown>;
    const symbol = Symbol.for('@nicknisi/pi-shared/child-extensions');
    const saved = g[symbol];
    delete g[symbol];
    process.env.PI_DELTA = '1';
    const {pi, handlers, commands} = stubPi(slashCommands);
    const ctx = stubCtx(`/tmp/${sessionId}.jsonl`);
    ctx.sessionManager.getSessionId = () => sessionId;
    const shutdown = async () => {
      await handlers.get('session_shutdown')?.({type: 'session_shutdown'}, ctx);
    };
    try {
      extension(pi);
      await handlers.get('session_start')?.({type: 'session_start'}, ctx);
      await commands.get('delta')?.handler('status', ctx);
      await check(ctx.notes.join('\n'), () => g[symbol]);
      await shutdown();
      assert.equal((g[symbol] as Map<string, unknown>)?.size ?? 0, 0);
    } finally {
      await shutdown();
      if (saved === undefined) delete g[symbol];
      else g[symbol] = saved;
    }
  }

  it('records subagents when the subagents package is loaded and nothing has made its registry yet (S11.1, S12.2)', () =>
    withoutRegistry(
      'sess-package',
      [
        {name: 'fleet', source: 'extension'},
        {name: 'patches', source: 'extension'},
      ],
      (status, registry) => {
        assert.match(
          status,
          /Subagents: 0 threads recorded in this session, 0 recording now/,
        );
        assert.deepEqual(
          [...(registry() as Map<string, unknown>).keys()],
          [registryKey('sess-package')],
        );
      },
    ));

  it('says the subagents package is not loaded when pi has none of its commands (S12.2)', () =>
    withoutRegistry(
      'sess-no-package',
      // Prompt templates by the same names aren't the package.
      [
        {name: 'delta', source: 'extension'},
        {name: 'fleet', source: 'prompt'},
        {name: 'patches', source: 'prompt'},
      ],
      (status, registry) => {
        assert.match(
          status,
          /Subagents: not recorded \(the subagents package is not loaded\)/,
        );
        assert.equal(registry(), undefined, 'no registry created');
      },
    ));

  it('journals a session when enabled (S6.1)', async () => {
    process.env.PI_DELTA = '1';
    const {pi, handlers} = stubPi();
    extension(pi);
    const ctx = stubCtx('/tmp/sess-index.jsonl');
    await handlers.get('session_start')?.({type: 'session_start'}, ctx);
    await handlers.get('agent_start')?.({type: 'agent_start'}, ctx);
    await handlers.get('message_end')?.(
      {type: 'message_end', message: {role: 'user', content: 'hello'}},
      ctx,
    );
    await handlers.get('agent_settled')?.(
      {type: 'agent_settled', aborted: false},
      ctx,
    );
    await handlers.get('session_shutdown')?.({type: 'session_shutdown'}, ctx);
    const journal = readFileSync(
      path.join(agentDir, 'delta', 'sess-index.journal.jsonl'),
      'utf8',
    );
    assert.equal(journal.trim().split('\n').length, 4);
    delete process.env.PI_DELTA;
  });
});
