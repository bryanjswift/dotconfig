# Delta extension for pi

This is a specification, not a description of a shipped extension. It starts
from the [first specification](https://github.com/bryanjswift/dotconfig/blob/d0aa7f74601e95d564f56831ceaf7458624c0ad2/config/pi/extensions/delta/SPEC.md).
The [archive](reference/README.md) preserves evidence from the first build,
not additional requirements. Its IDs belong to that earlier specification.

## 1. Purpose

Delta keeps an agent's conversation and its checkout's files in a _thread_
that teammates can read and continue. The extension makes a pi session appear
in Delta as such a thread by running the `delta` command-line tool.

The first release is for one person working alone. Starting from an edited
line, the user should be able to follow Agent Blame to the pi tool call and
read the conversation that explains the change.

- **Session**: one pi conversation, identified by its pi session ID.
- **Thread**: the conversation and files in Delta. A session has at most one
  current thread.
- **Record**: one item sent to the thread, such as a prompt, a reply, a tool
  call or its result, or the start or end of a turn.
- **Turn**: one run of the agent, from prompt to idle. Delta allows one
  running turn per thread.
- **Recording**: keeping records locally for delivery to Delta, even offline.
- **Syncing**: sending records and synchronizing files with Delta.
- **Checkout**: the Git working tree the session runs in.

## 2. Priorities

When requirements conflict, the earlier one wins.

- **P1. Nothing leaves the computer unasked.** Conversation and files are
  uploaded only where the user or the repository has chosen that.
- **P2. Nothing wider than private happens without an explicit, confirmed
  choice** in an interactive session. The first release never widens access.
- **P3. The user is never told something untrue** about what was sent, who
  can see it or who was invited. When the extension can't know, it says so.
- **P4. pi keeps working.** Failure of Delta, the network or the extension
  must not stop, block or crash pi or change what the agent does. See S7.2
  for a deliberate takeover and S12.1 for the only permitted waits.
- **P5. The thread matches the session.** Each recordable message and tool
  call belongs in the thread once, in order. Section 6 says what happens
  when Delta cannot accept a record.

## How to read and change this specification

Each requirement in sections 3–12 carries one of these labels:

- **Must** means the first release requires this behaviour. A shortfall is
  a defect. List it against its ID in section 15 until fixed.
- **Should** means the extension tries. Falling short is not a defect or a
  reason to open an issue unless the owner asks. P3 still applies.
- **Later release** marks planned behaviour, not a first-release obligation.
  Its absence is not a defect.

Only the repository owner approves changes to requirements, their strength
or release, priorities, limits or exclusions. Propose such a change in a
**separate change request** and stop for the owner's decision. Explain why,
what the user gains and loses, the costs to build, maintain and use it,
which requirements it affects, and the alternatives, including no change.
Do not bundle the decision with implementation. Defect entries can accompany
code changes; remove the entry with the fix. Keep IDs stable. Never reuse a
retired ID.

## 3. Activation and session identity

- **S3.1 — Must.** Load by default. `enabled: false` in
  `~/.pi/agent/delta.json` disables the extension. `PI_DELTA=0` or `PI_DELTA=1`
  overrides that file.
- **S3.2 — Must.** When disabled, the extension adds no command, shows nothing,
  writes nothing and runs nothing.
- **S3.3 — Must.** Loading the extension does not authorize recording or
  syncing.
- **S3.4 — Must.** Never record or sync a session without a session file.
  `/delta status` explains why.
- **S3.5 — Must.** Only one pi process records and syncs a given session at a
  time. A second process reports the existing owner instead.
- **S3.6 — Must.** If `delta` is missing, pi continues without repeated
  warnings. An opted-in session keeps recording locally.
- **S3.7 — Must.** If `delta` is missing, the footer shows it isn't connected
  and `/delta status` explains why.
- **S3.8 — Must.** Warn once about malformed user settings and use defaults for
  invalid values.
- **S3.9 — Must.** Evaluate each session in which the extension runs
  independently. A fork, clone or other session with a parent gets no special
  treatment. Never inherit a thread, queued records or permission to sync from
  the parent. Resuming the same session is not a fork.

## 4. Repository opt-in

- **S4.1 — Must.** Read `.delta/settings.json` at the checkout root; never
  create or change it.
- **S4.2 — Must.** `threads.mode` of `private` or `organization` opts in.
  `manual` or no mode means no recording or syncing. No repository opt-in is
  implied by enabling the extension.
- **S4.3 — Must.** Create **private** threads in either opt-in mode, respecting
  the selected `threads.organization` when given.
- **S4.4 — Must.** For `organization` mode, explain the private visibility in
  `/delta status`.
- **S4.5 — Must.** Without a Git checkout with a remote, do not record or sync.
- **S4.6 — Must.** If repository settings are invalid, warn the user and do not
  record or sync.
- **S4.7 — Must.** Apply current settings on each open, including resume. An
  existing thread is not permission to continue syncing.
- **S4.8 — Must.** If opt-in has gone away, keep previously authorized unsent
  records locally and send them only after opt-in returns.
- **S4.9 — Must.** Show the retained record count in `/delta status` even when
  the repository no longer opts in.

## 5. Conversation and files

- **S5.1 — Must.** Record prompts, completed thinking and replies, tool calls
  with their inputs and results with their outputs, including images, in order.
- **S5.2 — Must.** Bound each call's output by `toolOutputLimit` bytes. Mark
  truncation and indicate when pi omitted details.
- **S5.3 — Should.** When pi provides `nestedCalls`, list the nested calls'
  names, arguments and statuses in the outer call's result, within the same
  limit (S5.2). See S10.2 and S13.2.
- **S5.4 — Must.** No backfill. Do not journal or later upload conversation
  from before recording began or from a period without opt-in. This includes
  history copied into a new session. Previously queued records are distinct
  from this history (S4.8).
- **S5.5 — Later release.** Show thinking and replies as they stream.
- **S5.6 — Later release.** The finished message replaces the partial one,
  including any removed text.
- **S5.7 — Must.** Sync the current checkout in both directions, including
  tracked, uncommitted and untracked files, excluding Git-ignored files. Edits
  made in Delta change local files. Opting in exposes current contents, even
  when the conversation that produced them is excluded by S5.4.
- **S5.8 — Must.** If file sync fails, continue recording the conversation
  and show that files aren't syncing.
- **S5.9 — Must.** Retry transient file sync failures.
- **S5.10 — Must.** Collect no other data for the thread, such as pi settings,
  credentials, environment variables or files outside the checkout. This does
  not redact secrets already present in recorded content or synced files.

## 6. Delivery and recovery

- **S6.1 — Must.** Journal each authorized record locally before sending it.
- **S6.2 — Must.** Keep unacknowledged records across restarts. Handing data to
  `delta` is not acknowledgement.
- **S6.3 — Must.** Preserve order when reconnecting.
- **S6.4 — Must.** Retry transient failures with increasing waits, including
  when idle.
- **S6.5 — Must.** Once a failure requires the user (such as signing in), stop
  automatic retries, including queued ones, and say what action is needed.
- **S6.6 — Must.** After a crash, preserve acknowledged history and resend
  unacknowledged records on reopening an opted-in session without showing
  anything twice.
- **S6.7 — Must.** If Delta ended the turn while pi was down and refuses the
  remaining output, omit it and tell the user once. Distinguish a known gap
  from an uncertain one (L14.1). The local pi session is not rewritten.
- **S6.8 — Must.** At exit, wait at most `shutdownFlushMs` for
  acknowledgements. Wait briefly within that allowance if the thread's state is
  still unknown; don't wait when delivery is impossible.
- **S6.9 — Must.** At exit, report unsent records and retain them for the
  next eligible open.
- **S6.10 — Later release.** Record refused output again in a new turn.
- **S6.11 — Later release.** Backlogged work, including a completed run held by
  a pause, waits rather than interrupting another participant's turn.
- **S6.12 — Must.** If local and remote state cannot be reconciled, continue in
  a new private thread, preserve unsent records and tell the user.
- **S6.13 — Must.** After a move, do not report the old thread's audience, link
  or upload state as the new one's.
- **S6.14 — Must.** If the journal becomes unwritable, stop syncing until the
  session is reopened. Make the failure prominent and keep pi usable.
  Durability across power loss or a full disk is not promised.
- **S6.15 — Must.** If Delta permanently rejects an individual record, skip it,
  disclose the omission and continue. A failure affecting the whole thread is
  not a reason to discard records one by one.

## 7. Turn ownership and other people

- **S7.1 — Must.** Keep other participants' activity out of pi's context in the
  first release.
- **S7.2 — Must.** When Delta reports that another agent has taken over pi's
  active turn, stop the run, notify the user and retain the local history. This
  can happen even when one person continues the thread elsewhere.
- **S7.3 — Later release.** Show other participants' activity.
- **S7.4 — Later release.** Optionally add other participants' activity to
  context once, between runs.
- **S7.5 — Later release.** Never start or steer a run from another
  participant's activity.
- **S7.6 — Later release.** Never echo pi's own records back as another
  participant's activity.

## 8. Visibility and sharing

- **S8.1 — Must.** The first release has no commands to share, invite or
  unshare.
- **S8.2 — Must.** Continue syncing if someone shares the thread outside pi.
- **S8.3 — Must.** Show the current thread's link and the audience Delta
  reports. Distinguish a last-known audience from a fresh confirmation. See
  L14.5 and L14.6.
- **S8.4 — Later release.** Let the user share a thread from pi.
- **S8.5 — Later release.** Let the user invite people from pi and report
  the outcome of each invitation.
- **S8.6 — Later release.** Explain the audience and contents before widening
  access, with confirmation defaulting to no in an interactive session.
- **S8.7 — Later release.** Let the user unshare a thread from pi without
  stopping sync or revoking invitations.
- **S8.8 — Later release.** Never claim privacy without confirmation.

## 9. Pause and resume

- **S9.1 — Later release.** `/delta pause` stops sending and file sync for this
  session after the current run ends.
- **S9.2 — Later release.** Retain records made while paused across
  restarts.
- **S9.3 — Later release.** `/delta resume` sends the held records and retries
  the connection. Pause delays delivery; it does not discard content or revoke
  repository opt-in.

## 10. Edit attribution

- **S10.1 — Should.** With `attributeEdits` enabled in `delta.json`, Agent
  Blame should link an edit to the tool call in the session's thread.
- **S10.2 — Must.** Attribute at the level of calls visible in the thread. For
  example, edits inside a `codemode` script belong to the outer `codemode`
  call, not to separate calls for each operation in `Promise.all`.
- **S10.3 — Must.** A tool that might edit files waits at most one second for
  attribution to start, then runs regardless.
- **S10.4 — Must.** Never delay read-only tools (`read`, `grep`, `find`, `ls`)
  or wait when attribution is disabled or files aren't syncing.
- **S10.5 — Must.** After repeated failures, disable attribution for the
  session with one notice. Report its actual state in `/delta status`.
- **S10.6 — Must.** Tell Delta when a call ends.
- **S10.7 — Must.** On reopening an opted-in session, tell Delta about calls
  interrupted before their end was reported.

## 11. Status and diagnostics

- **S11.1 — Must.** Keep the footer compact: `Δ` and a symbol, or words instead
  of the symbol with `footer: "words"`.
- **S11.2 — Must.** In the footer, distinguish syncing, syncing without files,
  connecting, disconnected and action needed. Make organization visibility
  conspicuous.
- **S11.3 — Must.** `/delta status` explains the effective mode and why,
  recording and connection state, link and audience, file sync, attribution,
  queued count, diagnostic log availability and any error or action needed.
- **S11.4 — Must.** Notify once per cause, not on each retry.
- **S11.5 — Must.** Say what failed and what the user can do, without claiming
  success or progress on a guess.
- **S11.6 — Should.** Keep a bounded local diagnostic log of events in order.
  It is separate from the conversation journal and process record.
- **S11.7 — Must.** The log and event bus carry only operational metadata: IDs,
  counts, times, durations, flags, fixed categories and error codes. Never
  include conversation, tool inputs or outputs, paths, command arguments,
  repository details, addresses, secrets or free-form error text.
- **S11.8 — Must.** This extension never exports the log.
- **S11.9 — Should.** Publish log entries on `delta:diagnostics` using the
  [event contract](DIAGNOSTICS.md). The separate telemetry extension handles
  metrics export.

## 12. Not getting in the way

- **S12.1 — Must.** pi does not wait on Delta except for the bounded waits in
  S6.8 and S10.3.
- **S12.2 — Must.** A session that isn't syncing has no delivery wait at exit.
- **S12.3 — Must.** Stop the session's own `delta` processes at normal
  shutdown.
- **S12.4 — Must.** For each long-running process, retain a per-session record
  of its PID, kind, start time and owning pi PID so leftovers can be identified
  even without diagnostics.
- **S12.5 — Must.** Do not automatically stop processes left by a killed pi.
- **S12.6 — Should.** Note suspected leftover processes in the diagnostic log
  when a session opens.
- **S12.7 — Must.** On reload or session switch, stop the old session's
  processes. Only the current eligible session's set remains for that pi
  instance.
- **S12.8 — Must.** Contain extension errors.
- **S12.9 — Must.** Failure to log or publish an event must not disrupt pi,
  recording or syncing.

## 13. Out of scope

- **S13.1** No separate recording of `!` or `!!` shell commands, compaction or
  branch summaries, or other extensions' custom messages.
- **S13.2** No separate recording of calls made inside a tool.
- **S13.3** No joining existing threads.
- **S13.4** No importing pre-recording history.
- **S13.5** No writing repository settings.
- **S13.6** No registering with `delta integration`.
- **S13.7** No discard-on-resume.
- **S13.8** No thread deletion or archival.
- **S13.9** No linking threads based on session ancestry.
- **S13.10** No wrapper scripts as `deltaBinary`.
- **S13.11** No automatic orphan cleanup.

## 14. Known limits

- **L14.1** Delta can answer `duplicate` whether it stored or refused the first
  attempt. A duplicate alone cannot prove delivery.
- **L14.2** A call can appear cancelled without its result if the turn ended
  before the result arrived.
- **L14.3** Delta can credit every overlapping capture for an edit.
- **L14.4** Delta can still credit a call whose end it hasn't learned about
  yet. Attribution is not proof that a particular call was the only writer.
- **L14.5** Visibility can change between checks.
- **L14.6** Delta doesn't list individual invitees, so a private thread can
  still have invited readers.
- **L14.7** Sessions in one checkout share its Delta worktree. Stopping one
  session doesn't stop another session from syncing that checkout.
- **L14.8** A killed pi can leave a watch running and a turn appearing
  active.
- **L14.9** A process ID can be reused; a recorded ID alone does not establish
  ownership.

## 15. Known defects

No implementation is being assessed here. The archived implementation's
findings are not defects of a new release.
