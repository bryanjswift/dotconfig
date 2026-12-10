// Records each pi session into a Delta (https://delta.dev) thread, so
// teammates can read it and continue it.
//
// pi has no Delta integration of its own, so this one shells out to the
// `delta` command-line tool, which must be installed and signed in. It sends
// the conversation to the thread; mounts the session's Git checkout so file
// changes sync both ways; tells Delta when each tool call runs, so that
// `delta blame` can name the call that changed a line; adds other
// participants' activity to the agent's context without starting a turn; and
// aborts pi's turn when someone else takes the turn over. The `/delta`
// command shows status and shares, unshares, pauses and resumes.
//
// On unless turned off: `"enabled": false` in `<agentDir>/delta.json`, or
// PI_DELTA=0 in the environment (PI_DELTA=1 turns it on again). Turned off,
// this registers no handlers or commands and starts nothing. On, it still
// does nothing for ephemeral (`--no-session`) sessions, for a session
// another live pi process is already syncing, or for a subagent's session
// opened on its own (see `subagents.ts`). Where `delta` isn't installed
// it sends nothing and gives no notice; `/delta status` says why.
//
// Each session has a mode, from the checkout's `.delta/settings.json` (read,
// never written):
//
// - manual: nothing is sent until `/delta share`
// - private: the session syncs, and only you can see it
// - organization: the session syncs, and your organization can see it
//
// Without that file, or when it names no mode, the mode is manual, so a
// repository syncs only once its file opts in (`defaultMode` in `delta.json`
// changes that for every checkout). Outside a Git checkout with a remote
// it is manual, whatever either file says, and so it is when the file is
// invalid. The setting is for new sessions: a session that has a
// thread keeps syncing unless paused, however the thread came about (an
// earlier setting, or `/delta share` in a manual repository), and status
// and a one-time notice say so; `/delta pause` stops it. What is said while
// paused stays on this computer, across restarts, until `/delta resume`.
//
// The footer shows `Δ` and one symbol: `●` connected, `◐` connected but the
// checkout's files aren't syncing (a notice gives the reason once), `◉`
// connected with the thread visible to the organization, `◌`
// connecting, `○` not connected, `‖` paused, `!` a problem. A number after
// it counts the records waiting to be sent. The `footer` setting can spell
// the state out in words instead.
//
// State is per session in `<agentDir>/delta/` (the `stateDir` setting): the
// thread's identity, a journal of records written before they are sent, a
// lock, and any records Delta rejected. Journals of sessions that never got a
// thread are deleted after `journalRetentionDays` (30) without changes,
// except a subagent's that still holds records to send.
//
// Not recorded in this version (see `records.ts`):
//
// - your `!` and `!!` shell commands and their output
// - compaction and branch summaries
// - other extensions' custom messages
// - tool calls while they stream, text after a tool call in the same
//   message, and what a reply adds after it passes 65,536 characters: these
//   are recorded when their message ends (until then the thread shows what
//   streamed before; other replies and thinking stream, see `session.ts`)
// - tool calls made from inside another tool
// - edits a `worktree: true` subagent makes, until its patch is applied
//
// Subagents started by `dispatch` (`@nicknisi/pi-subagents`, loaded by
// `extensions/subagents.ts`) don't load this file. `subagents.ts` here adds a
// factory to that package's registry of extensions for children, found on
// `globalThis` without importing it, and records each subagent of a session
// that syncs as a child thread of the session's thread, decided once when
// the subagent starts. `"recordSubagents": false` turns it off.
//
// This file is wiring only: pi events in, calls to the controller in
// `session.ts` out, plus the command (`slash.ts`), the transcript block
// for others' activity (`render.ts`) and the subagents' recorder
// (`subagents.ts`). Everything starts at `session_start`
// and stops at `session_shutdown`. Only two event handlers wait on `delta`.
// `tool_call` waits for `thread capture start` before a tool that can write
// files, for at most a second, and only while the checkout is mounted
// (`capture.ts`; `"attributeEdits": false` turns it off); in a subagent
// whose thread is still being set up, it waits for that setup and the
// capture together for at most five seconds. `session_shutdown`
// waits up to `shutdownFlushMs` (15 s) for queued records to be
// acknowledged, so the end of a short session isn't lost, and prints one line
// to stderr about any it couldn't send. It leaves no timer or child behind,
// so `pi -p` exits as soon as it returns. What Delta refuses of a turn it
// ended while pi was gone, or may have refused without pi hearing back, is
// recorded again as a new turn. `config.ts`
// documents the settings, and `session.ts` the behaviour. Nothing in this
// folder imports from the rest of `extensions/`, so it can be lifted into
// its own package.

import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
} from '@earendil-works/pi-coding-agent';
import {loadConfig, subagentSessionsDir} from './config.ts';
import {CONTEXT_MESSAGE_TYPE, type ContextBatch} from './inbox.ts';
import type {PiMessage} from './records.ts';
import {registerActivityRenderer} from './render.ts';
import {type DeltaSession, type Host, startDeltaSession} from './session.ts';
import {registerDeltaCommand} from './slash.ts';
import {type SubagentRecorder, startSubagentRecorder} from './subagents.ts';

/** `details` of the custom message that carries other participants' activity. */
export interface DeltaActivityDetails {
  batchId: string;
  entries: {
    author: string;
    kind: string;
    text: string;
    continued: boolean;
    edited?: boolean;
  }[];
}

function makeHost(pi: ExtensionAPI, ctx: ExtensionContext): Host {
  return {
    notify(message, level) {
      if (ctx.hasUI) ctx.ui.notify(message, level);
      else console.error(message);
    },
    setStatus(text) {
      ctx.ui.setStatus('delta', text);
    },
    isIdle: () => ctx.isIdle(),
    abort: () => ctx.abort(),
    sendContext(batch: ContextBatch, delivery) {
      pi.sendMessage<DeltaActivityDetails>(
        {
          customType: CONTEXT_MESSAGE_TYPE,
          content: batch.content,
          display: true,
          details: {
            batchId: batch.batchId,
            entries: batch.entries.map((e) => ({
              author: e.author,
              kind: e.kind,
              text: e.text,
              continued: e.continued,
              edited: e.edited,
            })),
          },
        },
        // Never triggerTurn: remote activity must not start a run.
        delivery === 'steer' ? {deliverAs: 'steer'} : undefined,
      );
    },
  };
}

export default function delta(pi: ExtensionAPI): void {
  const agentDir = getAgentDir();
  let enabled = false;
  try {
    enabled = loadConfig({agentDir, env: process.env}).config.enabled;
  } catch {
    enabled = false;
  }
  if (!enabled) return;

  let session: DeltaSession | undefined;
  let subagents: SubagentRecorder | undefined;
  /** Why there is no session, for `/delta`. */
  let inactive = 'it has not started.';
  const reported = new Set<string>();

  registerActivityRenderer(pi);
  registerDeltaCommand(pi, () => session ?? {inactive});

  pi.on('session_start', (_event, ctx) => {
    try {
      const {config, warnings} = loadConfig({agentDir, env: process.env});
      if (!config.enabled) {
        inactive = 'it has been turned off in delta.json.';
        return;
      }
      const fresh = warnings.filter((w) => !reported.has(w));
      for (const w of fresh) reported.add(w);
      const host = makeHost(pi, ctx);
      const sessionId = ctx.sessionManager.getSessionId();
      const sessionFile = ctx.sessionManager.getSessionFile();
      session = startDeltaSession({
        config,
        warnings: fresh,
        sessionId,
        sessionFile,
        cwd: ctx.cwd,
        host,
        sessionName: pi.getSessionName(),
        subagentSessionsDir: subagentSessionsDir(process.env),
      });
      if (!session) {
        inactive =
          'there is no session file (--no-session), so nothing can be attached to a Delta thread.';
      } else if (config.recordSubagents && sessionFile) {
        try {
          subagents = startSubagentRecorder({
            parent: session,
            config,
            sessionId,
            sessionFile,
            cwd: ctx.cwd,
            notify: (message) => host.notify(message, 'warning'),
          });
        } catch (err) {
          console.error(`Delta: recording subagents failed to start: ${err}`);
        }
      }
    } catch (err) {
      session = undefined;
      inactive = `it failed to start: ${err}`;
      console.error(`Delta extension failed to start: ${err}`);
    }
  });

  pi.on('agent_start', () => {
    session?.onAgentStart();
  });
  pi.on('message_start', (event) => {
    session?.onMessageStart(event.message as PiMessage);
  });
  pi.on('message_update', (event) => {
    session?.onMessageUpdate(event.message as PiMessage);
  });
  pi.on('message_end', (event) => {
    session?.onMessageEnd(event.message as PiMessage & {details?: unknown});
  });
  pi.on('tool_execution_start', (event) => {
    session?.onToolStart(event);
  });
  pi.on('tool_execution_end', (event) => {
    session?.onToolEnd(event);
  });
  // pi waits for this before running the tool. It must return no result and
  // never throw: either could block the tool.
  pi.on('tool_call', (event) => session?.onToolCall(event));
  pi.on('agent_settled', (event) => {
    session?.onAgentSettled(event);
  });
  pi.on('session_info_changed', (event) => {
    session?.onSessionName(event.name);
  });
  pi.on('session_shutdown', async () => {
    const s = session;
    const r = subagents;
    session = undefined;
    subagents = undefined;
    inactive = 'it has shut down.';
    // Before the subagents package aborts its runs: each subagent's turn is
    // closed and flushed alongside this session's records.
    await Promise.all([s?.shutdown(), r?.shutdown()]);
  });
}
