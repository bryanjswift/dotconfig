# Delta diagnostic events

[Section 11 of the specification](SPEC.md#11-status-and-diagnostics) sets
the privacy rules and the strength of the delivery promise. This is the subset
of the [telemetry listener's](../delta-telemetry/src/index.ts) version 1 vocabulary
that applies to each release. An event describes something that happened.
No event means no observation, not proof of success.

Each `delta:diagnostics` entry is an object with `v: 1`, a `type` listed
below and `session` (the pi session ID, at most 128 characters).
The local log also needs the time and order of events. Use the same session
ID from `start` through `exit` with `step: "end"`; the listener uses these
boundaries to distinguish a restart from a reconnection and to finish
collecting during shutdown.

Counts and durations are finite non-negative numbers. Durations are in
milliseconds. Omit unavailable values rather than inventing a zero. Use
fixed categories, not excerpts from commands, errors or conversation. The
listener defines the recognized values and mapping to metrics.

## First release

- **`start`**: Session log begins. `recovered` is true if a previously open
  turn was found. `queued` counts records awaiting acknowledgement.
- **`mode`**: Opt-in evaluated. `mode` and `from` explain the choice locally;
  telemetry counts the entry only.
- **`state`**: Status changes. `conn` is the connection state, `error` a
  boolean, `errorCode` the code when known. `queued` is a snapshot, not a live
  gauge.
- **`command`**: One-shot command finishes. `command` names the operation only
  (e.g. `thread capture start`), `ms` its duration, `ok` its success. On
  failure include `code` and `retryable` when known.
- **`process`**: `process` is `append`, `watch` or `mount`. `event` is
  `start`, `stop`, `error` or `exit`. Errors can include `code` and
  `retryable`. Exits give `ms`, `asked` (stop requested), `exitCode` or
  `signal` and any error `code`.
- **`refused`**: One record was refused as `fenced`. This does not by itself
  prove a takeover or describe every permanent rejection.
- **`caught`**: The extension caught a failure. `where` identifies the
  operation and `code` the error, never a stack trace.
- **`exit`**: `step: "begin"` gives `queued`. Completed steps give `step` and
  `ms`. `flush` includes `left` and `owed` (whether thread creation was still
  owed); `end` includes `totalMs` and `queued`.
- **`retry`**: A retry is scheduled. `what` is `connect`, `watch`, `send`,
  `mount` or `mount_restart`. `ms` is the planned delay, not time actually
  spent waiting.
- **`takeover`**: `by: "other"` when another agent takes pi's turn;
  `by: "self"` when a local run may have taken over a running turn.
- **`generation`**: The session moves to a new thread. `reason` distinguishes
  `journal_lost`, `state_lost` and `sequence_gap`.
- **`orphans`**: Earlier process records found. `of` is `own` or `others`;
  `found` counts candidates. Report known counts as `exited`, `notDelta`,
  `unknown` or `running`. This is observation, not cleanup.
- **`log`**: `dropped` counts diagnostic entries omitted, not lost
  conversation records.

## Later release

- **`pause`**: `event` is `asked`, `takes_effect`, `sending_stopped` or
  `resumed`.
- **`rerecord`**: `records` counts the records being recorded again in a new
  turn.
- **`turn_wait`**: `event` is `set` or `end`. An ending `reason` is `idle`,
  `own_run` or `new_thread`.
