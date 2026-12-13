# Delta extension: specification

This says what the extension must do, as seen by the person using pi, by
their teammates in Delta, and by Delta itself. It doesn't say how the code does
it; the header comments of `index.ts` and `session.ts` do that. The
[README](../../README.md#delta) is the user's guide: it has the settings table
and the command reference, which this document doesn't repeat.

Each statement has an ID so that tests, reviews and commit messages can cite
it. "Must" marks a requirement. Sections 14 to 16 list what is deliberately
left out, what is limited by Delta or pi, and where the code doesn't yet meet
this document.

Written against pi 1.8.0 and `delta` 0.32.0 (recording contract 8).

## Keeping this current

This is a living document: it is the record of what the extension is expected
to do, in which order its priorities apply, and what it can't do.

- A change to the extension's behaviour changes this document in the same
  commit: a new or altered requirement, an item moved into or out of scope, or
  a limit found or removed.
- A decision about behaviour is recorded here, as a requirement or a priority,
  not only in a commit message or a conversation.
- A defect that is known and not yet fixed is listed in section 16 against the
  requirement it breaks, and removed by the commit that fixes it. A behaviour
  that turns out to be impossible moves to section 15 instead.
- Section 17 is updated whenever something is checked against Delta itself.
- IDs are never reused. A withdrawn requirement keeps its ID and says that it
  was withdrawn.

## 1. Purpose

Delta keeps an agent's conversation and its checkout's files in a _thread_
that teammates can read and continue. The extension makes a pi session appear
in Delta as such a thread, by running the `delta` command-line tool.

Terms used below:

- **Session**: one pi session, identified by its pi session ID.
- **Thread**: the Delta thread a session is recorded in. A session has at most
  one at a time.
- **Record**: one item sent to the thread: a message, a thinking block, a tool
  call or its result, or a marker that a turn started or ended.
- **Turn**: one run of the agent, from the prompt to the point where pi is
  idle again. Delta allows one running turn per thread.
- **Syncing**: the session has a thread, and its records are being sent.
- **Checkout**: the Git working tree the session runs in.

## 2. Priorities

When requirements conflict, the earlier one wins.

- **P1. Nothing leaves the computer unasked.** Conversation and files are
  uploaded only where the user or the repository has chosen that.
- **P2. Nothing wider than private happens without an explicit, confirmed
  choice** in an interactive session.
- **P3. The user is never told something untrue** about what was sent, who can
  see it, or who was invited. When the extension can't know, it says so.
- **P4. pi keeps working.** No failure of Delta, the network or the extension
  may stop, block or crash a pi session, or change what the agent does, except
  where this document says so (S7.4, S9.3).
- **P5. The thread matches the session.** Every recordable message and tool
  call of a syncing session appears in its thread once, in order.

## 3. Turning it on and off

- **S3.1** The extension is loaded in every pi session unless `enabled` is
  `false` in `~/.pi/agent/delta.json` or `PI_DELTA=0` is in the environment.
  `PI_DELTA=1` overrides the file. Turned off, it adds no command, shows
  nothing, writes nothing and runs nothing.
- **S3.2** Loaded is not syncing. A loaded extension sends nothing until the
  session's mode (section 4) or the user says so.
- **S3.3** A session without a session file (`--no-session`) is never
  recorded, journalled or synced. `/delta` says why.
- **S3.4** When two pi processes have the same session open, only the first
  syncs it. The second does nothing and `/delta` there says which process
  owns the session.
- **S3.5** Where `delta` isn't installed, the extension sends nothing and
  shows no error or notice, and pi prints nothing about unsent records when
  it exits, also in a repository that opted in to syncing. The session's
  records are still journalled (S6.1); its subagents aren't recorded or
  journalled (limit: L15.17). The footer shows the not-connected state, and
  `/delta status` says that `delta` can't be run.
- **S3.6** A malformed `delta.json`, or a bad value in it, produces one
  warning naming the problem, and the default is used for that value.

## 4. Modes: what decides whether a session syncs

- **S4.1** Every session has one of three modes:
  - `manual`: nothing is sent until the user runs `/delta share`.
  - `private`: the session syncs, and only the user can see the thread.
  - `organization`: the session syncs, and the user's organization can see
    the thread.
- **S4.2** A repository chooses its mode in `.delta/settings.json` at the
  checkout root (`threads.mode`, and optionally `threads.organization`). The
  extension reads this file and must never create or change it.
- **S4.3** Without that file, or when it names no mode, the mode is `manual`.
  `defaultMode` in `~/.pi/agent/delta.json` can make it `private` for every
  checkout on the computer. It can't make it `organization`.
- **S4.4** Outside a Git checkout that has a remote, the mode is `manual`
  whatever either file says.
- **S4.5** An invalid `.delta/settings.json` means `manual`, with a warning
  that says what is wrong.
- **S4.6** The mode is decided when a session starts and applies to new
  sessions. A session that already has a thread keeps syncing when its
  repository's setting later becomes `manual` or invalid. `/delta status` and
  a one-time notice must say that this is happening and that `/delta pause`
  stops it.

## 5. What is sent

- **S5.1** For a syncing session the thread receives, in the order they
  happened: the user's prompts, the model's thinking and replies, each tool
  call with its input, and each tool result with its output, including
  images.
- **S5.2** Tool output beyond `toolOutputLimit` bytes per call is cut off, and
  the record says that it was.
- **S5.3** A reply's thinking and text appear in the thread while the model
  writes them, updated at most every `streamIntervalMs` and less often as the
  reply grows. `streamIntervalMs: 0` turns this off. Whether or not any
  update got through, the thread must end up showing exactly the finished
  message.
- **S5.4** A session that starts syncing partway through (a `manual` session
  shared later) sends its earlier conversation too, from the point the
  extension was first loaded in it (S6.1, S14.4).
- **S5.5** With a syncing session in a Git checkout that has a remote, the
  checkout's files sync with the thread in both directions: tracked,
  uncommitted and untracked files, but not Git-ignored ones. A teammate's edit
  in the thread changes the files in the working tree.
- **S5.6** When the checkout can't be synced, the conversation still is, and
  the footer and one notice say that files aren't. Where the cause can pass
  by itself (S6.2), syncing the checkout is tried again as reconnecting is,
  and the notice says so; while the session is shown as not connected it
  gives no notice of its own.
- **S5.7** Nothing else is sent: not pi's settings, credentials or
  environment, and not files outside the checkout.

## 6. Not losing anything, not sending anything twice

- **S6.1** Every record is written to a journal on this computer before it is
  sent, in every mode, also while paused or offline. Journals are plain text
  under `~/.pi/agent/delta/`.
- **S6.2** Being offline, signed out, or without the Delta app must not lose
  records. They are sent, in order, when the connection returns. A failure
  that can pass by itself (Delta can't be reached, `thread watch` or
  `thread append` exiting, an error Delta marks as retryable) never ends in
  a state that needs the user: the session keeps trying to reconnect for as
  long as it runs, waiting longer after each try up to one minute, also
  when nothing is queued, and sends what is queued once it succeeds. Only a
  failure that can't pass by itself (signed out, an unsuitable `delta`
  version, a refusal Delta marks as not retryable) needs the user. When the
  session stops for such a failure, it calls off a try to reconnect that an
  earlier failure scheduled and that hasn't begun.
- **S6.3** A pi process that is killed at any moment must not cause a record
  to be lost from the thread or to appear in it twice once the session is
  resumed. Two crashes in a row must not either. (Limits: L15.1, L15.2.)
- **S6.4** When pi exits, it waits up to `shutdownFlushMs` for Delta to
  acknowledge what is queued, and not at all when waiting can't help
  (offline, signed out, paused, not syncing, or a refusal can't be noted in
  the journal); nor for a subagent's records when the session that started
  it can't send for one of these reasons. Anything still unsent is
  reported in one line on stderr, except where `delta` can't be run
  (S3.5), and sent when the session is resumed. Records that wait until
  nobody else is running a turn (S6.6) aren't waited for while Delta
  reports a turn running in the thread. When pi exits before Delta has
  reported whether one is running, it waits for that report for up to two
  seconds from when its wait begins, within `shutdownFlushMs`, and after
  that doesn't wait for those records while no report has come. A report
  that nobody is running a turn, whenever it comes while pi is still
  waiting, lets them be sent, and they are then waited for like the rest.
  The other records queued are waited for all the same. When records are
  left unsent because a turn is running or no report came, the line on
  stderr says that they are sent once nobody else is running a turn.
- **S6.5** If Delta ended a turn while pi was gone and therefore refuses the
  rest of it, the rest is recorded again as a new turn, with the same messages
  and tool calls. The user is told once, and told that Delta ended the turn
  early only when pi knows it: Delta refused part of the turn, or part of it
  was never handed to Delta. Otherwise the notice says that what Delta may
  not have had is recorded again. This includes agent output that was
  handed to Delta before pi exited and whose answer pi never read: Delta
  answers a record sent twice the same way whether it stored or refused it,
  so such output is recorded again, and whatever Delta already had stays as
  it was (a message replaces itself; an update to a tool call it has is
  refused and dropped). (Limit: L15.1.)
- **S6.6** Recording old content again must not interrupt a turn that
  somebody else is running in the thread, and neither may anything Delta
  hasn't acknowledged that is sent after the connection to Delta was lost
  and regained, by the same pi process or by a later one that opens the
  session: a turn an earlier pi process left unsent, and records that were
  handed to a `thread append` that then failed or was stopped (handing a
  record over isn't sending it). It waits until no turn is running, or until
  the user starts a new run in pi, which takes the thread over anyway.
  Neither may what was said while the session was paused (S9.2): a run in
  pi that ended while paused doesn't take a running turn over at
  `/delta resume`, however soon after `/delta pause` the run and the
  resume come. It, and whatever was already waiting, wait in the same way.
  A run still going when the resumed session sends it is a new run in pi
  and takes the thread over. The session's own turn that is still running
  in Delta isn't somebody else's.
  After a refusal, only a view of the thread taken after it counts.
  `/delta status` says when records wait for this. (Limit: L15.3.)
- **S6.7** If the session's local state and Delta disagree in a way that can't
  be repaired in place, the session continues in a new thread and the user is
  told. Nothing unsent is dropped.
- **S6.8** The journal of a session that never got a thread is deleted after
  `journalRetentionDays` without changes. Nothing in Delta is ever deleted by
  the extension, and the journal of a session that has a thread is never
  deleted by this rule, nor are the files of a recorded subagent while its
  journal holds records that weren't sent (S11.8), thread or not, for as
  long as the files of the session that started it are kept.
- **S6.9** Durability across a power failure or a full disk isn't promised. A
  journal that can't be written is reported as an error.

## 7. Working with other people

- **S7.1** What other participants say in the thread appears in pi's
  transcript as a Delta block and is added to the agent's context.
- **S7.2** Other people's activity never starts a run of the agent. Whoever
  sends a prompt in Delta runs it with their own agent.
- **S7.3** Activity that arrives while the agent is working is held, with a
  notice, and added when the run finishes. It doesn't steer the run.
- **S7.4** When someone else takes over the turn in Delta, pi's run stops.
  Output pi produces after that point isn't in the thread, as Delta intends,
  and a notice says so. The pi session keeps it.
- **S7.5** Each item of others' activity is delivered to the agent once, also
  across reconnects and restarts.
- **S7.6** `remoteActivity: "off"` keeps others' activity out of the agent's
  context entirely.
- **S7.7** The session's own records never come back to it as others'
  activity.

## 8. Sharing

- **S8.1** `/delta share` in an interactive session asks who should see the
  session, with "only me" first. Sharing with the organization and inviting
  people each need a confirmation whose default answer is no, however the
  target was given. Declining changes nothing.
- **S8.2** Without a UI, as in `pi -p`, `/delta share` needs its target as an
  argument and doesn't ask for confirmation.
- **S8.3** Before confirming, the user is told what the audience will see:
  the conversation, and the checkout's files only where files sync.
- **S8.4** `/delta share` in a `manual` session creates the thread and starts
  syncing. `/delta share private` does so without making it visible to anyone
  else.
- **S8.5** `/delta unshare` and `/delta share private` make the thread
  private. They must report success only when Delta has confirmed that the
  thread is private now, including when it was shared from the Delta app or
  another session. Confirmed means that Delta reports the thread private;
  that Delta accepted the unshare and then doesn't report it visible to the
  organization; or that a thread this session created private has no Cloud
  record yet, so nobody can have shared it. When that can't be confirmed,
  whatever the reason (including pi shutting down meanwhile), they say that
  the thread may still be visible to the organization.
- **S8.6** After an invitation the user is told, address by address, who was
  invited and who wasn't, with Delta's reason. If nobody was invited, the
  command is reported as failed.
- **S8.7** Unsharing doesn't stop syncing and doesn't remove invited people.
  When `/delta unshare` reports that the session's thread is private again,
  its message says both.
- **S8.8** `/delta status` shows the thread's link and who can see it, as
  Delta reports it at that moment.
- **S8.9** `/delta share` and `/delta unshare` are about the thread the
  session had when the command started. If the session continues in a new
  thread (S6.7) before the command finishes, the command sends Delta
  nothing more about the earlier thread, not even a retry, and nothing
  Delta says about the earlier thread is taken as the new thread's link or
  audience, by the command or by `/delta status`. The command then reports
  failure with no link or visibility of its own. Its message says what
  Delta had already reported about the earlier thread, with that thread's
  link where it is known: shared with the organization, or that it could
  not be shared and why; each address's result of an invitation, or that
  the invitation could not be sent and why; confirmed private, or not
  confirmed, so that it may still be visible to the organization. It then
  says that the session has since continued in a new thread, for an
  invitation to run `/delta share` again to invite the same people to the
  new thread, and that `/delta status` says who can see the new thread.
  This holds also when pi is shutting down meanwhile.
- **S8.10** Before the session has a thread, `/delta unshare` saves private as
  the visibility of threads the session creates from then on, asks Delta
  nothing, and reports success, saying what it saved and not that Delta
  confirmed anything, since S8.5 is about a thread that exists. It reports
  failure instead while the session is creating a thread that it asked for with
  the organization's visibility, the waits between its tries included; the
  choice is saved all the same, and that creation isn't changed. `/delta share`
  with the organization or privately saves that visibility the same way, and
  with people's addresses leaves the saved visibility as it was, before it goes
  on as S8.4 says. A `/delta share` that ends with no thread reports failure and
  keeps the saved visibility and the request to sync, so the session may create
  the thread later without the command being run again; its message says which
  visibility a thread the session creates from then on will have. `/delta
  status` shows the visibility saved for new threads when the mode is known and
  that visibility differs from the one the mode gives, and, while the session
  has no thread, a thread creation that is under way, with the visibility it
  asks for.

## 9. Pausing

- **S9.1** `/delta pause` stops sending and file sync for the session it is
  run in. While paused, nothing said in that session reaches Delta by any
  path.
- **S9.2** What is said while paused is kept on this computer, across
  restarts, and is sent when the user runs `/delta resume`. Pausing is
  therefore a delay, not a way to keep something out of the thread
  (S14.6).
- **S9.3** A pause requested while the agent is working takes effect when the
  run finishes, so the thread doesn't end in the middle of a turn. The command
  says so.
- **S9.4** `/delta resume` also retries after an error, and tries to
  reconnect at once while Delta can't be reached.

## 10. Attributing file edits

- **S10.1** With `attributeEdits` on, `delta blame` on a file of a synced
  checkout names the pi tool call that made each edit.
- **S10.2** This applies to every tool call except pi's read-only `read`,
  `grep`, `find` and `ls`.
- **S10.3** Attribution needs Delta to be told before the tool runs, so pi
  waits for one `delta` command before each such tool call: tens of
  milliseconds normally, never more than one second. After that the tool runs
  anyway and that call may go unattributed. (A subagent's first tool call can
  wait longer: S11.7.)
- **S10.4** A tool call is never delayed when attribution can't work: the
  setting is off, the session isn't syncing, is paused, or the checkout's
  files aren't syncing.
- **S10.5** Repeated failures turn attribution off for the rest of the session
  with one notice. `/delta status` says whether edits are being attributed.
- **S10.6** No edit may be attributed to a tool call that had already ended.
  When Delta can't be told that a call ended, it is told again, with the
  time the call ended, until it can be: a reconnect while it is being told
  tells it again. Until then the user has been told once, and `/delta
  status` doesn't say attribution is on, and says so if it has been turned
  off after errors meanwhile. (Limit: L15.15.)

## 11. Subagents

- **S11.1** With `recordSubagents` on, each subagent that a syncing session
  starts is recorded as a child thread of the session's thread: its prompt,
  thinking, replies, tool calls and results. Two sessions in one pi process
  each record their own subagents.
- **S11.2** Whether a subagent is recorded is decided when it starts and never
  changes. For one that starts before its session knows whether it syncs
  (L15.18), whether the session syncs is settled when the session knows, and
  whether the session was paused is as it was when the subagent started.
  Started while its parent session is syncing and not paused, it
  records until it finishes, whatever the parent does afterwards, including
  `/delta pause`: a subagent's thread is a separate conversation. Started
  while the parent is paused or not syncing, it records nothing, keeps no
  journal, and gets no thread later. For this the parent counts as paused
  from the moment `/delta pause` is run, although a pause asked for during a
  run takes effect only when the run ends (S9.3) and the session's own
  records are sent until then: a subagent started in between records
  nothing, and still records nothing when `/delta resume` cancels the pause
  before the run ends.
- **S11.3** A child thread is visible to whoever can see its parent. The
  extension never shares or unshares a child on its own.
- **S11.4** Edits a subagent makes in the parent's checkout sync through the
  parent, and are attributed to the subagent's tool call, not to the parent's
  call that started it.
- **S11.5** Every subagent's turn is ended in Delta however the subagent
  ends: finished, aborted, failed, or cut off by pi exiting. A subagent run
  that pi resumes continues the same child thread, and so does a prompt
  that reaches a subagent while its recording is closing (a retry right
  after its run). What a subagent said is sent also after the directory it
  worked in is gone (a cancelled `worktree: true` subagent).
- **S11.6** Recording subagents changes nothing in how they are set up or
  run. A failure to record one never stops it or changes what it does, and
  produces at most one notice per session. A subagent whose prompt pi
  refuses before it runs leaves nothing behind.
- **S11.7** A subagent's thread is set up when the subagent starts, and its
  first tool call often comes before that is done. So that the call's edits
  can be attributed (S11.4), a tool call that could write files waits for the
  setup (the connection, and the session's worktree being attached to the
  subagent's thread), and then runs whether or not it finished. The whole
  wait for one tool call, the setup and telling Delta that the call started
  together, is at most five seconds. Tool calls of a subagent that isn't
  recorded, or whose edits can't be attributed (pi's read-only tools,
  `attributeEdits` off, its edits don't sync), never wait for the setup, and
  a waiting call stops waiting once the session's files no longer sync
  (`/delta pause`). No call is told to Delta as started after it ended.
  (Limit: L15.18.)
- **S11.8** What a subagent said that wasn't sent before pi exited is sent
  the next time its parent session is opened. pi reports the number in one
  line on stderr when it exits, except where `delta` can't be run (S3.5);
  records Delta refuses for good are reported as not going to be sent. Such
  a subagent's recording closes as soon as nothing of it is left to send,
  also when Delta had already ended its turn or had everything it left: no
  `delta` process stays for it, and `/delta status` doesn't count it as
  recording.
- **S11.9** A subagent's session file opened directly as a pi session isn't
  recorded as a thread of its own, whether or not the subagent was recorded,
  and `/delta` says that it is a subagent's session. A subagent's session is
  recognised by the state its recording left, or by its file being in the
  subagents package's sessions directory (under `PI_SUBAGENTS_DIR`). Opening
  it changes nothing in that state. (Limit: L15.16.)
- **S11.10** When the session continues in a new thread (S6.7), a subagent
  that already has a child thread keeps recording into it, under the
  session's earlier thread; subagents started afterwards are children of
  the new one. A subagent's identity belongs to one parent thread in Delta
  for good.
- **S11.11** When recording subagents can't start in a session that syncs,
  the session carries on, and `/delta status` says on its subagents line
  that they aren't recorded, why, and what to do about it (S12.2, S12.4).
- **S11.12** What another extension stored where the subagents package
  keeps the extensions its subagents load is never replaced or changed.
  Where nothing is stored, or `null`, the extension makes the map as the
  package does (S11.1). Where something else that isn't a map is stored, no
  subagent of the session is recorded, and S11.11 says so.
- **S11.13** A session that has no thread yet makes it when a recorded
  subagent's records need it (S11.1), also when the session has recorded
  nothing of its own, and as it would for a record of its own: only once
  it knows that it syncs (L15.18), and never for a subagent that isn't
  recorded. It doesn't begin to connect for a subagent while it is
  paused; a connection already under way when `/delta pause` is run can
  still make the thread. While Delta can't be reached it tries again as
  S6.2 says. pi's exit waits for the thread and the subagent's records as
  S6.4 says, also while the session is still learning whether it syncs,
  unless what the session already knows means waiting can't help: it is
  paused, its journal can't be written, or a refusal can't be noted in
  it.
  A subagent notices a thread the session makes while pi exits up to 50
  milliseconds late, so its records can be left unsent when the thread
  comes at the very end of that wait. This holds also for records a
  subagent left unsent (S11.8). The thread is made without a name, as
  any session's thread is, and gets its title the way any session's
  thread does; the session's own records go to the same thread.

## 12. What the user sees

- **S12.1** The footer shows `Δ` followed by the session's state, as one
  symbol or in words (`footer`). It distinguishes: syncing; syncing without
  files; syncing with the thread visible to the organization; connecting; not
  connected; paused; and a problem that needs the user (signed out, an
  unsuitable `delta` version, an error that can't pass by itself). While
  Delta can't be reached it shows not connected, from the first command or
  connection that fails and while it tries to reconnect. It is redrawn as
  soon as what it shows changes, including who can see the thread after
  `/delta share`, `/delta unshare` or anything that asks Delta, and when
  the connection is back after Delta couldn't be reached. From the moment
  the user confirms sharing with the organization it shows the thread as
  visible to the organization, before Delta has answered; if the share
  fails it shows what Delta then reports, or stays that way until Delta can
  be asked.
- **S12.2** `/delta status` gives, in words: the mode and why, whether the
  session is syncing, the thread's link and audience, the state of file sync
  and edit attribution, subagent threads, the number of records waiting, and
  any error with what to do about it. While Delta can't be reached it says
  that the session isn't connected, and that what is queued is sent when it
  reconnects. A subagent counts as having a thread only once its thread
  exists, and as recording only while it is running or has something to
  send; subagents whose thread Delta couldn't create are counted apart,
  with the number of their records waiting.
- **S12.3** A notice is shown once per cause, not once per occurrence. Delta
  being out of reach brings at most one notice per outage.
- **S12.4** Every error message names what failed and, where there is one, the
  action that fixes it.
- **S12.5** For every session it journals (S6.1), the extension keeps a
  diagnostic log on this computer, in the state directory, unless
  `diagnosticLog` is `false` in `delta.json`. The log says what the extension
  did and when: the session's mode and where it came from; what the footer
  and `/delta status` show of the connection, pausing, file sync, who can see
  the thread, the thread and an error, with the extension's own connection
  state, whenever the footer is redrawn and these differ from those last
  noted; each `delta` command, how long it took and how it ended; each
  long-lived `delta` process starting, being asked to stop and exiting, with
  its exit code or signal and the receipts it gave; each record Delta
  refused because somebody else took over the turn, by its sequence and
  turn, and each record Delta rejected, by the error's code on
  `thread append`'s output; the steps of pi's exit and how long each took;
  and the errors the extension caught (S13.5): by where that was, when it
  reports an error of its own, when its journal has become unwritable, and
  when the mark of a refused record can't be written; and with the state it
  caused, when an error becomes the error shown. An error the extension
  handles where it happens in another way isn't noted. Nor is one noted by
  where it was caught when that is before the log begins, which is once the
  session holds its lock and has read its journal and saved state, before
  it closes a turn that a crashed process left open. When opening the session
  fails after that, that failure doesn't close the log: it goes on listening
  for pi's exit. A change in the number of records alone isn't noted; the
  numbers are given with each change that is. A recorded subagent's entries
  are in the log of the session that started it, marked as its, until that
  session's controller shuts down. Only the pi process that holds the session
  (S3.4) writes its log, and nothing is written to it once that process has
  released the session. `/delta status` says where the log is, or that it is
  off. An entry is written a moment after what it describes, so the entries of
  the last moment can be missing when pi is killed.
- **S12.6** The diagnostic log holds nothing said in the session or the
  thread, and nothing of the checkout: no prompt, reply, thinking, tool call
  or result, title, session name, file content, file path in the checkout,
  branch, remote, other participants' activity or invited address. Nor does
  it hold the text of an error from Delta, `delta` or the system, since that
  can quote any of these: an error is logged by its code, and by the
  command, process or place in the extension's own code where it happened.
  It holds IDs of sessions, threads and processes, sequence numbers, counts,
  times and durations, flags, fixed words such as states, steps and roles,
  exit codes and signal names, the names of `delta` commands, the codes of
  errors, and the thread's visibility as Delta reports it. Codes and IDs
  are written as Delta, `delta`, Node or pi gave them when they have the
  shape of one, and as `other`, or not at all, when they don't: an error's
  code or name, or a visibility, is a letter followed by at most 63
  letters, digits and underscores, and an ID is a letter or digit followed
  by at most 127 letters, digits and `_.:-`, where only `A` to `Z` and `a`
  to `z` count as letters and only `0` to `9` as digits. That the log holds
  no content therefore rests on Delta, `delta`, Node and pi putting none in
  a code or an ID.
- **S12.7** Each entry of the diagnostic log is also given, as the same
  object, which can't be changed, to the event bus that pi shares among the
  extensions of a session, on the channel `delta:diagnostics`, also while
  the log can't be written. Once giving an entry to the bus throws, as pi's
  bus does after its session has been replaced, nothing more of that log is
  given to it, including the rest of the entries written with that one. A
  recorded subagent's entries go to the bus of the session that started it.
  The extension itself sends the log and its entries nowhere.
- **S12.8** The diagnostic log also notes what the session decided, in entries
  made of numbers, flags and fixed words:
  - Each wait before trying again, with its length in milliseconds and a count
    (`attempt`). The count is the extension's own count of failures for that
    kind of wait. It can start over, as when the extension takes the trouble to
    be past, and it isn't promised to equal the number of failures of any one
    kind: several tries made in one go can add one to it. The wait before
    connecting again (`connect`) is noted after a step of connecting failed in a
    way that can pass, and after the watch or `thread append` kept failing in
    such a way (S6.2). The wait before starting `thread watch` again (`watch`)
    is noted when the session sets one, after a watch exited or after starting a
    watch to replace one failed, rather than going offline or showing an error.
    The wait before starting `thread append` again (`send`) is noted when, after
    it exited, the session sets a wait longer than none before starting it
    again. When that wait is a finite time that `thread append`'s error gave
    (`retry_after_ms` in its `error`), the entry has it unchanged, also when it
    is longer than Node's timers can wait and the session waits only a moment.
    The mount notes each wait before it tries again by itself (`mount`). That
    follows `worktree mount` exiting, or a step before it starts, such as
    `worktree list`, failing in a way that can pass. The wait before the session
    starts file sync again after the mount gave up in a way that can pass
    (`mount_restart`, S5.6) is noted too.
  - Waits that aren't noted: between the tries of a one-shot `delta` command;
    between the tries to start a watch when connecting and when a watch is
    replaced (its `process` entries show each start); before trying again to
    mark a refused record in the journal; and the time the session lets pass
    before connecting again after an error the user must fix, or when it can't
    run `delta`.
  - Records waiting for somebody else's turn to end (S6.6). The wait is noted
    when it is set, with the sequence of the first record that waits, and
    again when an earlier record comes to wait. Its end is noted with that
    sequence and why it ended: `thread watch` reported no turn running
    (`idle`), a run of pi's own released it (`own_run`), or the session moved
    to a new thread (`new_thread`). A wait still set when pi exits has no end
    in that process's entries. The `start` entry of the next controller to
    hold the session gives the sequence of the wait it finds saved.
  - A run of pi's that may have taken over a turn, and a turn of pi's that
    somebody else took over, by the sequence of pi's turn. A run of pi's is
    noted (`self`) when it starts while the latest report of the thread's turn
    was anything but that none is running (`idle`), and the run isn't held by a
    pause. The session stops going by a report once it has seen the watch that
    gave it end, and at other times too, such as while that watch is being
    replaced after a refusal. The session can't tell whose turn was running: it
    may be pi's own last turn, which Delta hasn't reported ended yet. A run a
    pause would have held is noted the same way when writing its start to the
    journal failed. One is noted when somebody else takes over pi's run
    (`other`), as the watch reports it or Delta refuses a record of it, while
    the run is still going in pi. A turn of pi's taken over after its run ended
    in pi isn't noted.
  - The journal rewritten so that records are recorded again in a new turn
    (S6.6), noted once it has been rewritten. A rewrite that failed isn't
    noted. The entry gives the sequence the records now start from and how
    many records the journal holds from there. It also gives a count of
    records marked to be recorded again (`marked`), as the rewrite counts
    them: not every marked record is counted, and not every one counted is
    recorded again. Some of the records Delta refuses are marked, and some
    records are marked as a precaution when they were handed to an earlier
    `thread append` without a receipt in a turn Delta had ended.
  - Each move to a new thread (S6.7), with the new generation's number and
    why: records were missing from the journal (`journal_lost`), Delta has
    more of the session than its saved state says was sent (`state_lost`), or
    Delta reported a sequence gap (`sequence_gap`).
  - `/delta pause` when it pauses the session (`asked`). A pause asked for and
    not yet in effect when pi exits is in the state the session saves, and the
    next controller's `start` entry shows `paused` when it loads that state.
    The pause taking effect (`takes_effect`, S9.3), at once or when pi's run
    ends. Sending stopped by the pause (`sending_stopped`), also when sending
    had already stopped for another reason, such as a journal that can't be
    written. It gives how many records that could be sent were left unsent, as
    the pause last counted them. That is more than none only when its time
    limit ran out or no connection could send them. A pause ended by
    `/delta resume` or pi's exit before it stopped sending has no
    `sending_stopped`. `/delta resume` in a session that holds its lock
    (`resumed`), with whether a pause had been asked for, whether or not it
    had taken effect.
  - The children a pi process that ended left running (S13.3), as the session
    looks for them when it starts. It notes those of this session and those of
    the other sessions in the state directory, in one entry each when it found
    at least one. The entry gives how many it found and how many had already
    exited or now had this pi's process ID. It gives how many had a command line
    that didn't match the `delta` binary now configured and the kind and target
    recorded for the child, and how many couldn't be checked. For the rest it
    tries `SIGTERM`, and for one it doesn't see gone in time it may then try
    `SIGKILL`. It gives how many it saw gone after the first, how many only
    after the second, and how many it didn't see exit while it waited; one
    seen gone may have exited by itself. When pi exits while the session is
    still looking, an entry may or may not be noted, and one that is noted
    counts under anything but `found` only the children the session got to.

## 13. Not getting in the way

- **S13.1** No pi event waits on Delta, with three exceptions: a tool call
  may wait up to one second (S10.3), a subagent's tool call may wait up to
  five seconds while its thread is set up (S11.7), and exiting may wait up to
  `shutdownFlushMs` (S6.4).
- **S13.2** A session that isn't syncing exits as fast as one without the
  extension. A syncing one adds no more than the wait in S6.4.
- **S13.3** No `delta` process started by a session outlives it. Processes
  left behind by a pi that was killed are cleaned up by the next pi that
  opens any session, those of the session it opens before it connects, and
  only processes this extension started are ever stopped. A command that is
  stopped is stopped with whatever it started, so a `deltaBinary` may be a
  wrapper script (limit: L15.19). (Limit: L15.20.)
- **S13.4** `/reload`, `/new`, `/resume` and `/fork` leave exactly one set of
  `delta` processes for the session that is then current.
- **S13.5** No error in the extension may reach pi as an uncaught error.
- **S13.6** An entry of the diagnostic log is neither written to the disk
  nor given to the event bus inside the code that noted it. Entries are
  written afterwards from Node's event loop, in one synchronous append for
  each file they go to, and given to the bus there; only what is still
  waiting when the session's controller shuts down, and what is noted once
  pi is exiting, is written at once. When the log can't be written, nothing
  else the extension does changes and no notice is shown; `/delta status`
  says that the log isn't being written, with the error's code. When
  something that takes its entries from the event bus throws, the log goes
  on being written, nothing else the extension does changes, and no notice
  is shown.
- **S13.7** A session's diagnostic log takes at most 2 MiB: a line that
  would take its file past 1 MiB begins a new file, and only the one before
  it is kept. It is deleted with the session's other files (S6.8), and a
  log written recently keeps those as a recently changed journal does.

## 14. Out of scope

These are deliberate, not defects.

- **S14.1** pi's `!` and `!!` shell commands, compaction and branch
  summaries, and other extensions' custom messages aren't recorded.
- **S14.2** Tool calls made from inside another tool aren't recorded
  separately.
- **S14.3** pi can't join a thread that somebody else started, and a session
  can't be attached to an existing thread.
- **S14.4** Anything said in a session before the extension was first loaded
  in it isn't sent.
- **S14.5** The extension doesn't write `.delta/settings.json` or register
  itself with `delta integration`.
- **S14.6** There is no way to drop what was said while paused. Resuming sends
  it.
- **S14.7** Other people's messages in a subagent's thread are ignored.
- **S14.8** The extension never deletes or archives a thread.

## 15. Limits

These follow from how Delta or pi work. The extension can't remove them, only
say that they exist.

- **L15.1** Delta refuses an update to a tool call once a turn that has ended
  stored the call, in every later turn. If a turn ends between a tool call's
  start reaching Delta and its result doing so (pi killed in between, pi
  exiting while Delta can't be reached, or a teammate taking the turn over
  while it was being recorded again), the thread shows the call as cancelled,
  without its result. The pi session still has it.
  Recording again what Delta may already have (S6.5) can add a turn that
  shows nothing new.
- **L15.2** A streamed update that was sent just before a crash stays in the
  thread although pi never stored that message.
- **L15.3** Delta has no way to start a turn only if none is running. A
  teammate's turn that Delta hadn't reported to the extension when the
  extension handed over what was waiting under S6.6 can be taken over by
  it.
- **L15.4** If a later turn had already been handed to Delta before pi
  exited, content recorded again under S6.5 appears after it, out of order.
- **L15.5** Delta credits an edit to every tool call that was running when it
  was made. When several tool calls that can write files run at once, each is
  named for the others' edits.
- **L15.6** Text of a reply that follows a tool call in the same message, and
  tool calls themselves, appear when the message ends, not while they stream.
  A reply stops updating once it passes 65,536 characters: what was already
  shown stays until the finished message replaces it. Streaming also pauses while other records are waiting to be
  sent.
- **L15.7** The footer's audience is what the session last learned. A share
  made in the Delta app shows after the next command that asks Delta.
- **L15.8** Delta has no command that lists who was invited, so `/delta
  status` can't show it.
- **L15.9** A checkout is bound to the first Delta worktree it was synced
  with. Two sessions in one checkout share it.
- **L15.10** Edits by a subagent that works in its own worktree reach Delta
  only when its changes are applied to the parent's checkout, and aren't
  attributed to its tool calls.
- **L15.11** After `/delta pause` in the parent, a subagent that is already
  running keeps recording its conversation (S11.2), but its file edits wait
  for `/delta resume`, because file sync belongs to the parent, and those
  edits aren't attributed.
- **L15.12** While it runs, each recorded subagent adds two `delta`
  processes.
- **L15.13** With subagents recorded, the parent's tool call that starts them
  isn't named for their edits (S11.4). An edit a subagent makes while its own
  tool call couldn't be registered with Delta is then attributed to no tool
  call.
- **L15.14** A subagent started while its parent session has no thread is
  sent only after the session has been closed and opened again when the
  session can't get a thread before pi exits (Delta out of reach until
  then). While pi runs, the session keeps trying to get one (S11.13).
- **L15.15** While Delta can't be told that a tool call ended (S10.6), edits
  made in the checkout are credited to that call, until Delta can be told or
  pi exits.
- **L15.16** pi marks a subagent's session file only by where it is: its
  header names a parent session as pi's own forks do. A subagent that was
  never recorded is therefore recognised (S11.9) only while
  `PI_SUBAGENTS_DIR` is set, as `extensions/subagents.ts` sets it, and only
  in that directory; a copy of its file opened from elsewhere is recorded
  like any session.
- **L15.17** Whether `delta` can be run is learnt from the session's first
  try to reach Delta. A subagent started before that try fails is recorded
  into its journal, and kept like any subagent's unsent records (S6.8),
  though nothing about it is printed at exit (S3.5).
- **L15.18** A subagent's thread can't be set up before the session knows
  whether it syncs, which it learns by examining the checkout in the moment
  after pi starts (`git` is given up to ten seconds for each of its
  commands). A subagent starts in one of these ways, and some can start in
  that moment:
  - pi resumes a run that its last exit cut off, as it opens a session. This
    needs a UI.
  - `&agent prompt` starts one. It needs a UI. As the first prompt on pi's
    command line it starts in that moment; typed, it comes after startup, so
    only when examining the checkout is slow.
  - `/again` starts one at the same moments as `&`. It needs a UI, and an
    earlier run of `&` or `/again` in the session that has ended.
  - A reply of the session's model starts one with the `dispatch` tool, with
    or without a UI. That comes later than the moment, unless examining the
    checkout is slow.
  - `fleet`, as a tool or a command, and `/patches` start none. Code that
    uses the subagents runtime itself, such as `runWorkflow` of `pi-shared`,
    would start them like `dispatch` does; nothing in this setup calls it.

  What holds for a subagent that starts in that moment, for its whole run:
  - One with nothing recorded here yet (a new run, or a resumed run that has
    no state here and no earlier message) is not recorded yet. What it says
    is kept in memory, and it has no journal, state file or thread, until
    the session knows. Then it is recorded, or not, as S11.2 says. When it is,
    its thread is created as a child of the session's thread once that
    exists, and what it said is sent in order, once. One that started while
    the session wasn't paused is recorded although the session was paused
    before it knew. A pause that took effect before the mode was known sends
    nothing of what came before it, and makes no thread, until
    `/delta resume`. Under a thread the session already had from an earlier
    run, the subagent's thread is then made at once and records while the
    session stays paused; otherwise what it says stays in its journal,
    unsent, until the session has a thread, as it does once it is resumed.
  - A resumed run that was recorded continues its thread at once, whatever
    the mode turns out to be (S11.5).
  - Its tool calls made in that moment don't wait (S11.7): pi runs the tool
    at once, and the call is recorded in its thread but never attributed
    afterwards, so its edits are attributed to no tool call (L15.13). Calls
    made after the session knows its mode are handled as S11.7 says.
- **L15.19** pi finds what a `deltaBinary` wrapper script started only when
  it stops the wrapper. After pi was killed, the next pi recognises a
  process it left only while that process is the wrapper itself, run by
  `sh`, `bash`, `dash`, `zsh`, `ksh` or `mksh` as a `#!` line runs it. A
  `delta` whose wrapper has already exited, or whose wrapper is in another
  language, can't then be told apart from one somebody else runs, so it is
  left running.
- **L15.20** To stop a `delta` process together with what it started
  (S13.3), pi reads the process table and then signals processes by their
  IDs. The operating system gives no way to signal an ID only while it
  still belongs to the process that was read about, so a signal can reach
  another process that was given the ID in the meantime. For that, the
  process read about has to exit, and its ID has to be given to a new
  process, after the read saw it and before the signal. This holds for
  what a read found under a process being stopped: for a one-shot command,
  what the table its signal uses lists under it; for a long-lived child,
  what pi remembers a read having found under it, signalled while the
  table the signal uses shows it with the command line pi recorded for it.
  After pi was killed, it holds too for what the next pi stops: the
  processes the record names, once a read has shown each one's command
  line, and what a read found under them. A process this pi started itself
  isn't signalled by an ID read from the table.

## 16. Where the code doesn't yet meet this document

Kept current until empty. As of 2026-12-13:

- **P3** After the session continues in a new thread (S6.7), the `Upload:`
  line of `/delta status` goes on giving the earlier thread's upload state:
  while the session has no thread yet, where it would say that nothing was
  uploaded, and once it has one, until Delta reports an upload state for
  the new thread. Found by reading the code; no test shows it.
- **P3, S6.9, S12.2, S12.4** After the journal has failed, `/delta share`
  in a session that has no thread yet and whose pause is asked for or in
  effect still sets the thread up. When that succeeds, `/delta share
  private` can answer that the session is syncing privately, although the
  session's own records aren't sent to the thread while pi runs. When it
  fails, its failure becomes the error the session shows, in place of the
  journal's where that was still shown: the command, `/delta status` and a
  later `/delta resume` give that failure and not that the journal can't
  be written. Where the failure is that the user is signed out, the action
  they give is to sign in and run `/delta resume`, which can't help, since
  `/delta resume` doesn't connect again in a session whose journal has
  failed; where it is that Delta can't be reached, they give no action.
  Found by reading the code; no test shows it.
- **S6.2, S12.1** When only `thread append` keeps failing while everything
  else about Delta works, the session reconnects, fails and starts over
  about every half minute: the tries don't spread out to one a minute, and
  the footer shows the session as syncing for an instant each time. Seen
  only with a stand-in that fails that one command.
- **S6.2** When `thread watch` keeps exiting right after it becomes ready,
  the waits between tries to bring it back don't only grow. Counted from
  when pi opened the session, from when a watch last stayed up for 30
  seconds or from the last `/delta resume`, whichever came last, the
  session answers the watch's first six exits by starting it again while
  it counts itself connected, after waits that double from half a second
  to 16 seconds. At the seventh it goes offline, and its tries to
  reconnect follow waits of their own, which double up to a minute and
  start from half a second when the session hasn't had to reconnect in
  that time. Seen only with a stand-in whose watch exits that way.
- **S6.2** In a session that has no thread yet, isn't paused and has
  nothing to send, a `/delta share` that fails before the thread is
  created, in a way that can pass, as when Delta can't be reached, leaves
  the session counting itself offline with a try to reconnect scheduled,
  and that try does nothing when its wait ends: without a thread the
  session connects only when records wait to be sent or a recorded
  subagent waits for its thread. No further try is scheduled, while
  `/delta status` says that pi keeps trying. The session tries again once
  it has a record to send. Found by reading the code; no test shows it.
- **S6.2, S12.4** A try to reconnect that an earlier failure scheduled can
  still run after the session has stopped for a failure that needs the
  user. The wait before that try can end while `/delta share`, in a
  session without a thread, is connecting or setting the thread up. If
  records wait to be sent, or a recorded subagent waits for the session's
  thread, and no pause is in effect, the try is then queued behind it. If
  what the share started finds the user signed out, an unsuitable `delta`
  version or a refusal Delta marks as not retryable, the session shows
  that and stops, and the queued try can then try to connect all the
  same, without the user asking. It can start before `/delta share` has
  built its answer and clear the failure the session shows, so that the
  command answers only that the thread couldn't be created, without what
  to do about it. When the queued try fails in a way that can pass and the
  session is still running, it schedules another try. Found by reading the
  code; no test shows it.
- **S6.2, S6.4, S11.8** Once a try to connect has found that `delta` can't
  be run, the session goes on treating it as unable to run until a
  connection succeeds, also when `delta` can be run again and a later try
  runs it and ends another way, as when the user is signed out or Delta
  can't be reached. A subagent for which the session decides meanwhile
  whether to record it isn't recorded, and nothing of it is kept to send
  later. When pi exits while this lasts, with records of the session or of
  its subagents unsent, it says nothing about them. Found by reading the
  code; no test shows it.
- **S6.6** What waits for a teammate's turn can take over a turn that
  Delta had already reported to the session. At times the session hands
  nothing more to Delta until what it handed before has its receipts, so
  that what Delta refused can be recorded again ahead of the rest (S6.5).
  If the wait for a teammate's turn ends in that time, because Delta
  reports that no turn is running or had last reported so, what waited
  still isn't handed, and a report that somebody else's turn is running
  doesn't make it wait again. Unless a new wait is set when the receipts
  arrive, it is then handed, and takes that turn over if the turn is still
  running when Delta processes it. Seen only with a stand-in that holds a
  receipt back.
- **S6.6** The session can wait for a turn of its own. The first time
  Delta rejects the record that ends a turn, for a reason that concerns
  that record and not the whole thread, the session puts another such
  record after everything recorded since. If a later turn that has ended
  in pi is among that, and Delta's report that the first turn is running
  has reached the session when `thread append` starts again, the later
  turn waits under S6.6 for the first to end, and the record that would
  end it waits behind the later turn. Neither the later turn nor anything
  after it is sent until a new run in pi takes the thread over, or
  somebody else's turn does and then ends. Found by reading the code; no
  test shows it.
- **S6.9, S12.2** When the journal can't be written as pi opens a session
  saved as paused, as when it records the end of a turn that a crashed pi
  left open, the error is cleared once the session has examined the
  checkout and sets itself paused. `/delta status` then shows no error, and
  `/delta resume` answers only that the journal can't be written, without
  what to do about it. Found by reading the code; no test shows it.
- **S6.9, S12.1, S12.2, S12.4** When a pause finishes stopping sending
  after the journal has failed, it clears the error the session shows,
  unless `/delta resume` or pi's exit ended the pause first. `/delta
  status` then shows no error, and a `/delta resume` that follows with no
  new error set in between answers only that the journal can't be written,
  without what to do about it. Unless something has since changed the
  connection, that `/delta resume` clears the saved pause but leaves the
  session counting itself paused: `/delta status` says both that it isn't
  syncing because it is paused and that it isn't paused, and the footer,
  once something redraws it, shows nothing. The same can follow a `/delta
  resume` after the error was cleared as pi opened a session saved as
  paused. Found by reading the code; no test shows it.
- **S6.9, S12.1** When the session, as it starts `thread append`, can't save
  which records it is about to hand that process, or can't write its journal
  just before, as it marks agent output to record again, it goes on to count
  itself connected, which clears the error. When no pause has been asked for,
  once the teardown that the failure queued has run, the footer and `/delta
  status` show the session as syncing, with no error, although that teardown
  has tried to stop its `thread append`, `thread watch` and file-sync mount.
  Found by reading the code; no test shows it.
- **S8.5** Quitting pi interactively while `/delta unshare` waits for
  Delta shows no warning that the thread may still be visible to the
  organization. Seen once against Delta on pi 1.9.1, on a thread that was
  already private, with the command's `thread status` held back three
  seconds by a wrapper in front of `delta` and pi quit one second after
  the command. A `pi -p` stopped with SIGTERM while the command waited for
  a `thread status` held back by the same wrapper, on the same thread,
  printed the warning.
- **S9.2** When `/delta share` runs in a session whose pause is in
  effect and that has no thread yet, and creating the thread fails in a way
  that can pass, as when Delta can't be reached, the command reports the
  failure and the session counts itself offline. `/delta status` then says
  that the session isn't connected, that pi keeps trying and that what is
  queued is sent when it reconnects, while the try to reconnect that the
  session schedules does nothing as long as the pause holds. Found by
  reading the code; no test shows it.
- **S9.2, S9.4, S12.1** `/delta resume` in a session whose journal has
  failed clears the saved pause and returns an error, without sending what
  was held back while paused or trying to connect again. Where a pause had
  been asked for, it doesn't redraw the footer either, which goes on
  showing the session as paused or pausing until something else redraws
  it. Found by reading the code; no test shows it.
- **S12.1** When `thread watch` keeps exiting right after it becomes
  ready, the footer can show the session as syncing for a moment each time
  the watch comes back, between showing it not connected: when the session
  restarts the watch while it counts itself connected, from the restarted
  watch being ready until its exit is handled; and when a try to reconnect
  gets as far as connected, from then until the watch's exit is handled.
  It shows not connected throughout such a moment while the session
  still counts `thread append` as having lost Delta. Seen only with a
  stand-in whose watch exits that way.
- **S13.1, S13.2** pi's exit from a syncing session can wait on Delta
  beyond `shutdownFlushMs`, and take longer than the wait of S6.4. Before
  that wait begins, pi waits for the `delta` commands of the captures of
  tool calls for edit attribution (section 10) to end: those under way,
  those that end the captures still open, and those that try again the
  ends still owed from an earlier failure. For one that reaches its time
  limit pi asks for SIGKILL and goes on waiting until it has ended. After
  the wait of S6.4, pi waits for the step under way and stops the
  session's `delta` processes and commands, which can take seconds when
  one doesn't end as soon as it is asked to. In print and JSON mode, which
  in pi 1.9.1 end without `process.exit()`, pi also doesn't end while a
  one-shot `delta` command that shutdown sent only SIGTERM is still
  running, nor while a read of the process table is still under way after
  shutdown.
- **S13.3, S13.4** A `delta` process can outlive the session, with no
  record left for the next pi. A stop of `thread append`, the watch or the
  file-sync mount stops waiting after limits of its own. A stop of
  `thread append` begun before shutdown can outlast shutdown's wait for it
  when pi is held up, and then still have its SIGKILL to send when
  shutdown returns; an interactive quit of pi 1.9.1 doesn't wait for it,
  so that SIGKILL can go unsent. Shutdown then stops
  again a `thread append` that an earlier stop hasn't finished with, but
  not a watch whose stop has already begun, nor a mount the session has
  already begun stopping, and it empties the record of this pi's
  processes, from which the next pi stops what an earlier one left,
  whatever is still running. Shutdown sends one-shot
  `delta` commands only SIGTERM, except the `worktree` commands that a
  file-sync mount being stopped has under way. A process that ignores
  SIGTERM can be left running, as can one that doesn't end when it is
  killed. After `/reload`, the session's new processes can run beside one.
- **S13.3** pi can signal processes this extension didn't start, once a
  process ID it holds has passed to another process. What a long-lived
  child started is signalled again by ID while a
  process with that ID has the command line it had when found, so one that
  has taken the ID with the same command line is signalled too. And the
  record a killed pi leaves can name a `deltaBinary` wrapper script (L15.19)
  that had already exited while the `delta` it started kept its output open.
  The next pi signals whatever then has that ID if its command line passes a
  check that compares only the program or shell script it runs with the
  configured `deltaBinary`, by file name (by path for a script given as an
  absolute path), and looks for the recorded command and thread or worktree
  among its arguments, which a command run by hand can pass; it doesn't
  check again before it signals.
- **S13.3** When the process table can't be read in time, a command that
  is stopped can be stopped without what it started. A read gives a table
  only when `ps` exits successfully and its whole table, of at most
  16 MiB, has been read. A read has a timer of two seconds, after which
  the signals still waiting for it go without a table, and one of two and
  a half seconds, after which it is given up on if it is still under way.
  Neither bounds the time that passes: both act late when pi is held up.
  Once signals have gone without a table that way, a further signal to
  the same process that would wait for a read gets no table at once,
  until the read has ended or been given up on. The signals sent at once,
  to one-shot commands at shutdown and to long-lived children at exit,
  read the table synchronously when they need one, and set `ps` a time
  limit of two seconds. A signal that gets no table goes to nothing but
  the process itself, for a one-shot command and for a long-lived child
  alike. A long-lived child keeps what an earlier read found under it,
  and signals those again only with a signal that gets a table, while
  that table shows each with the command line pi recorded for it. The
  next pi, stopping what a killed pi left, sets the `ps` that lists what
  a recorded process started a time limit of five seconds, and signals
  nothing but the recorded process when that gives no whole table. So the
  `delta` that a `deltaBinary` wrapper script (L15.19) started can be
  left running: once the wrapper has exited, that `delta` is no longer
  found under it.

## 17. What has been checked against Delta itself

Everything above is covered by tests that run against a stand-in for `delta`.
Against the real service, through pi, as of 2026-12-13:

- **Checked:**
  - On pi 1.9.1, on 2026-12-13, in another run on one account: the same
    short private session, each in its own clone, once on the code from
    before the rules over a session's connection state moved into
    `connection.ts`, and once on the code after that move, the moves of
    types and file sync out of `session.ts`, and the reconnect schedule's
    single owner. Each session made a turn, `/delta status`, a turn with a
    tool call, `/delta pause`, a turn while paused, `/delta resume`,
    `/delta status` and `/quit`. In both, the footer showed not connected
    (`Δ○`) until the first turn, then connecting and, about two seconds
    after the prompt, syncing; it showed paused, then the paused turn's
    four records waiting, and syncing again about four seconds after the
    resume; pi exited within 0.2 seconds, after each watch, `thread append`
    and mount process the session had started was logged as stopped and
    exited, and none of them was running when looked for after the run;
    and the thread held each prompt and answer once, in order, with the
    tool call finished and the paused turn last. The two diagnostic logs
    had 73 entries each, of the same kinds. With identifiers, times and
    durations removed, the entries were the same and in the same order
    apart from three: one that differed in a value, and two that had
    changed places. The sequence of connection states, the commands, the
    pause entries and the requests to start and stop processes were the
    same in both, and neither log had an error or a retry. The entry that
    differed in a value was the state logged when the thread was created:
    it counted 3 records queued in the session where the model's first
    reply was written 9 ms after `thread create` returned, and 5 in the
    session where the reply was written 144 ms before it. The two that
    changed places were the exits of the watch and the mount, which were
    stopped together at quit and exited 1 ms apart in both sessions.
    Neither session met a failure, reconnected after one or ran a
    subagent, so the run shows nothing about those.
  - On pi 1.9.1, on 2026-12-13, in one run on one account:
    - Again: the footer going from not connected through connecting to
      syncing in about two seconds; exiting with none of the session's
      `delta` processes left; the session lock (S3.4); a `manual` session
      sending nothing until `/delta share private`, which then sent the
      earlier turn (S5.4); a pause, with a turn said while paused arriving
      once after `/delta resume` (section 9); `/new` (S13.4);
      organization mode, with `/delta unshare` confirming the thread
      private (S8.5); running without `delta` (S3.5); and a pi killed while
      a reply streamed, after which the thread kept the text streamed
      before the kill (L15.2) and the resumed session recorded nothing
      twice and went on in the same thread.
    - When the idle session's `thread append` was stopped, the footer
      showed not connected for about a second and then syncing again, with
      nothing sent.
    - When `worktree mount` was stopped, the footer stayed on syncing, the
      files were mounted again about two seconds later with no notice on
      the screen afterwards (S5.6), and edit attribution then named the
      session's thread.
    - Streamed thinking (S5.3): in one of two replies, part of the thinking
      reached the thread before the reply ended; in both, the thread then
      held the finished thinking once.
    - A reply stopped with Escape while it streamed ended in the thread as
      the stopped message, once, apart from blank space at its ends.
    - A `bash` wrapper given as `deltaBinary` in `delta.json` ran the
      watch, `thread append` and `worktree mount`, and a normal exit left
      none of its processes. After pi was killed, `thread append` and
      `worktree mount` ended with their wrappers within 0.2 seconds, and
      the watch and its wrapper ran on until the next pi stopped them
      before it connected (S13.3). The same held for wrappers in `dash`,
      `zsh` and `ksh`, looked at five seconds after the kill.
    - The S8.5 warning when pi is shutting down, without a UI: a `pi -p`
      stopped with SIGTERM while `/delta unshare` waited for a
      `thread status` that a wrapper in front of `delta` held back three
      seconds, on a thread that was already private, printed that the
      thread may still be visible. For an interactive quit, see
      section 16.
    - How long Delta takes to report whether a turn is running once a watch
      has started (S6.4), with watches run by hand: 0.13 to 0.15 seconds in
      six runs while the Delta app was running. When it wasn't, the first
      watch failed as disconnected after 1.0 to 1.6 seconds, and one
      started straight after reported 2.3 to 3.0 seconds after the first
      began (three runs).
    - Network loss for `delta` alone, made by a wrapper given as
      `deltaBinary` that ran `delta` under a macOS sandbox profile denying
      remote connections, with the Delta app's background process started
      again under it: the footer showed not connected, and `auth status`
      failed as retryable, so the session counted as offline rather than
      signed out (S6.2); `/delta share` with the organization failed with its
      message and a pointer to `/delta status`; the tries to reconnect grew
      to about one a minute. Once the network was back, two sessions
      reconnected without the user, after about 5 and 41 seconds; the turn
      queued while offline arrived once, and file sync and edit attribution
      worked again.
    - A stopped Delta app: with no window open, the app's background
      process was stopped with SIGTERM while a session synced. The footer
      showed not connected at once, pi's next try started the app again
      within a second, and about three seconds after the stop the footer
      showed syncing. About five and a half seconds after the stop its
      files were mounted again, and its next turn was recorded once.
  - On pi 1.9.1, on 2026-12-11, in a short run: a turn with a tool call,
    recorded once each and in order, and finished; the footer going from
    not connected through connecting to syncing (S12.1); resuming the
    session, and `/reload`, each followed by a turn in the same thread with
    nothing recorded twice, `/reload` leaving one set of `delta` processes
    in place of the old one (S13.4); one `dispatch` subagent recorded as a
    private child thread, under the private session thread, with its prompt
    and answer, with the `dispatch` call in the session's thread (part of
    S11.1; the private case of S11.3); and pi exiting within a second while
    syncing (the syncing case of S13.2) with none of its `delta` processes
    left running (S13.3). `subagent-telemetry.ts` wasn't loaded. With
    nothing creating the subagents package's registry of child extensions,
    `/delta status` said subagents weren't recorded, so the session was
    resumed with a stand-in that creates the registry as pi loads its
    extensions, and the rest of the run, including the one subagent, had it
    loaded. The tool-call turn, the footer going to syncing and the first
    exit ran without it. No subagent was run without it. Everything else in
    this list was checked on pi 1.8.0, and only the parts named in the
    entries on pi 1.9.1 were done again on 1.9.1.
  - Recording, resume, crash recovery, takeover, others' activity, pause,
    the session lock, `/reload`, `/new`, file sync, and exit times with and
    without syncing (S13.2).
  - A repository that hasn't opted in (section 4), organization mode from
    `.delta/settings.json`, and running without `delta` (S3.5).
  - Streaming a reply, and clearing a streamed block that the finished
    message empties or replaces (S5.3).
  - Recording again what Delta refused or may have refused, with nothing
    shown twice (S6.5, L15.1), and continuing in a new thread (S6.7).
  - Waiting for a teammate's turn (S6.6) after a fresh refusal, for records
    never handed to Delta, and for records handed to a `thread append` that
    then failed or was left behind by a killed pi; and that a run the user
    starts in pi isn't held back.
  - Sharing with the organization, unsharing as S8.5 confirms it (also a
    thread shared from outside the session and one not yet uploaded), the
    confirmations declining by default (S8.1), and invitations with their
    result per address (S8.6).
  - Edit attribution through pi, for a session and for a subagent (section
    10, S11.4), and a "tool call ended" message told again (S10.6).
  - Subagents: several at once, one cut off by pi being killed, a cancelled
    `worktree: true` one (S11.5), one started while paused or in a
    repository that hasn't opted in (S11.2), unsent records (S11.8), and a
    subagent's session file opened directly (S11.9). Setting up a subagent's
    thread took about one second (0.85 to 1.25 s in eight runs), which is
    about when its first tool call comes; a call that had to wait waited as
    S11.7 says.
  - Stopping a killed pi's `thread append` before a new one starts, and
    stopping everything that a `sh` or `bash` wrapper script named `delta`
    started, when pi exits normally and from the next pi after one was
    killed, while leaving alone a `thread watch` run by hand (S13.3).
  - The footer being redrawn after `/delta share`, `/delta share private`,
    `/delta unshare`, a status read that learns of a share made elsewhere,
    and a pause cancelled before its run ended, in symbols and in words
    (S12.1).
  - The subagent counts of `/delta status`, with subagent threads that
    couldn't be created and with one that was (S12.2), and both notices
    after recording again (S6.5).
- **Checked only with a stand-in that makes `delta` fail on request:** being
  signed out, an unsuitable `delta` version, and being offline, including
  reconnecting without the user after more than three minutes, with records
  queued and with none, after which the records arrive once and file sync
  and edit attribution work again (S6.2, S9.4, S12.1); only `thread append`
  failing (see section 16); and the warning that a thread may still be
  visible when an unshare fails before, at or after `thread unshare` (S8.5).
  Network loss and a stopped Delta app were since tried against Delta
  itself (above); a real sign-out wasn't (below).
- **Checked only with a stand-in that holds `delta`'s answer back:** a
  sharing command that finds the session has continued in a new thread
  (S8.9). Against Delta the two would have to coincide by chance.
- **Not yet checked:**
  - Clearing the streamed text of a run that failed (S5.3): on pi 1.9.1 a
    reply stopped with Escape ends with its text, and a model error partway
    through a reply wasn't tried.
  - Unsharing a thread that was shared from the Delta app, which needs the
    app's window and someone at the machine.
  - Unsharing where Delta has the thread but answers that it isn't shared,
    which the run couldn't produce.
  - The S8.5 warning when Delta hasn't finished uploading the thread: a
    session started offline makes no thread until it reconnects, and
    uploads finished before any unshare.
  - A wrapper in `mksh`, which wasn't installed.
  - `/delta status` not naming a teammate's turn while offline: the run
    had one account, so no teammate's turn was running. That
    `/delta status` named none while offline, with records queued,
    therefore shows nothing.
  - A session that has recorded nothing of its own making its thread for a
    recorded subagent (S11.13), left out because everything about
    subagents was deferred for this run.
  - A real sign-out: Delta's help shows that signing in again needs a
    person at a browser, or the account's access token, which the run was
    not to read.
  - On pi 1.9: takeover, others' activity, recording again after a refusal
    (S6.5), waiting for a teammate's turn (S6.6), continuing in a new
    thread (S6.7), invitations (S8.6), subagents beyond the one of
    2026-12-11 (section 11), and whatever else no entry on pi 1.9.1
    names. None of these was checked in the two runs of 2026-12-13, which
    did on 1.9.1 only what their entries above name; the kill and resume
    in the earlier of them met no refusal, so S6.5 wasn't reached.
- **Seen on 2026-12-13 and not described here:** `/delta unshare` in an
  organization-mode session that had no thread yet (it had started
  offline) said that the session had no thread, and the thread made once
  it reconnected was private. While the Delta app's background process
  wasn't running, the first `delta` command often failed as disconnected,
  which Delta marked retryable, and one run straight after worked.
- **Seen once and not explained:** attaching the checkout to the new thread
  of S6.7 failed straight after the thread was created (Delta answered that
  remote synchronization wasn't enabled). The session carried on without
  file sync as S5.6 says, and opening it again attached the checkout. Two
  repeats didn't show it.
- **Can't be checked with one account:** what an invited person or another
  member of the organization sees, and a real second person taking over a
  turn (simulated with a second producer on the same account).
