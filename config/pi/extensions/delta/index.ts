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
// `SPEC.md` beside this file says what the extension does and doesn't do:
// when it is active, what decides whether a session syncs, what is and isn't
// recorded, and its limits. The Delta section of `config/pi/README.md` lists
// the commands, the footer's symbols and the settings. `AGENTS.md` says how
// to work on this folder.
//
// This file is wiring only: pi events in, calls to the controller in
// `session.ts` out, plus the command (`slash.ts`), the transcript block
// for others' activity (`render.ts`) and the subagents' recorder
// (`subagents.ts`). Turned off (`"enabled": false` in `delta.json`, or
// PI_DELTA=0), it registers no handlers or commands and starts nothing.
// Otherwise everything starts at `session_start` and stops at
// `session_shutdown`, except the stand-in of `subagent-standby.ts`: with
// `recordSubagents` on, it registers as pi loads the extension, so that a
// subagent started before this extension's `session_start` (one the
// subagents package resumes from its own) is recorded too.
//
// Subagents started by `dispatch` (`@nicknisi/pi-subagents`, loaded by
// `extensions/subagents.ts`) don't load this file. `subagents.ts` here adds a
// factory to that package's registry of extensions for children, found or
// made on `globalThis` without importing the package.
//
// Only two event handlers wait on `delta`: `tool_call`, for a tool that can
// write files (`capture.ts`), and `session_shutdown`, for queued records to
// be acknowledged. `SPEC.md` section 13 gives the bounds. Nothing in this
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
import {
  type SubagentStandby,
  startSubagentStandby,
} from './subagent-standby.ts';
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
  let recordSubagents = false;
  try {
    const {config} = loadConfig({agentDir, env: process.env});
    enabled = config.enabled;
    recordSubagents = config.recordSubagents;
  } catch {
    enabled = false;
  }
  if (!enabled) return;

  /** Until this load's session starts (S11.14). Never throws. */
  let standby: SubagentStandby | undefined = recordSubagents
    ? startSubagentStandby()
    : undefined;

  let session: DeltaSession | undefined;
  let subagents: SubagentRecorder | undefined;
  /** Why there is no session, for `/delta`. */
  let inactive = 'it has not started.';
  const reported = new Set<string>();

  registerActivityRenderer(pi);
  registerDeltaCommand(pi, () => session ?? {inactive});

  pi.on('session_start', (_event, ctx) => {
    const early = standby;
    standby = undefined;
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
        // Never throws: what stops it shows in `/delta status`.
        subagents = startSubagentRecorder({
          parent: session,
          config,
          sessionId,
          sessionFile,
          cwd: ctx.cwd,
          notify: (message) => host.notify(message, 'warning'),
          commands: () => pi.getCommands(),
        });
      }
    } catch (err) {
      session = undefined;
      inactive = `it failed to start: ${err}`;
      console.error(`Delta extension failed to start: ${err}`);
    } finally {
      // In the same synchronous step as the recorder's start, with no
      // `await` between: the recorder has put its key in the map, and the
      // stand-in now takes its own out and hands over what it held. A
      // subagent copying the map in between would load both and be
      // recorded twice, and the pause a held subagent started under is the
      // session's as it starts. Without a recorder, it lets go of it all.
      early?.handOver(subagents);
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
    // The session shut down without having started.
    standby?.release();
    standby = undefined;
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
