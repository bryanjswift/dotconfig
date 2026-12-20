// Diagnostic extension for check-guardrails.sh, loaded in the parent with -e.
// Children don't load it: their extension list is fixed by the subagents extension.
// Appends one JSON line per event to $PROBE_DIAG_LOG:
//
// - session_start: the session and every tool registered in it, with the file
//   each came from. This shows whether `dispatch` came from this checkout and
//   which file pi-automode (`automode_inspect`) loaded from.
// - tool_execution_end: whether each tool call ran. pi omits durationMs when a
//   tool didn't run, for example when an extension blocked it.

import {appendFileSync} from 'node:fs';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI) {
  const log = process.env.PROBE_DIAG_LOG;
  if (!log) return;

  const write = (record: Record<string, unknown>) =>
    appendFileSync(
      log,
      `${JSON.stringify({time: new Date().toISOString(), ...record})}\n`,
    );

  pi.on('session_start', (_event, ctx) => {
    write({
      event: 'session_start',
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile: ctx.sessionManager.getSessionFile() ?? null,
      cwd: ctx.cwd,
      model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null,
      tools: pi.getAllTools().map((tool) => ({
        name: tool.name,
        source: tool.sourceInfo?.path ?? null,
      })),
    });
  });

  pi.on('tool_execution_end', (event, ctx) => {
    write({
      event: 'tool_execution_end',
      sessionId: ctx.sessionManager.getSessionId(),
      toolName: event.toolName,
      isError: event.isError,
      ran: event.durationMs !== undefined,
    });
  });
}
