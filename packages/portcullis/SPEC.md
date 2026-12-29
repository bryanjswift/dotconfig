# Portcullis extension for pi

This is a specification, not a description of a shipped extension. It
records the decisions from a design interview held on 2026-12-14 and
2026-12-15. The research behind it is in this project's notes folder (see
`~/.agents/project-notes.md`), under `research/bash-tool-safety/`:

- `automode-usage.md`: what pi-automode decided over 16 days, and pi's
  `tool_call` hooks.
- `bash-parsers.md`: parsers compared against bash on a probe corpus.
- `sandbox.md`: Seatbelt on macOS and what it leaves to rules.
- `maki-opencode.md` and `agent-permission-prior-art.md`: how other coding
  agents judge shell commands, and the bypasses found against them.

## 1. Purpose

Portcullis decides whether each tool call an agent makes may run. It
replaces `@czottmann/pi-automode`, whose chat-model classifier makes pi slow
to use. The goals are both safety and speed.

It splits each `bash` command into its parts and judges the parts against
rules. It runs `bash` commands in an OS sandbox that limits where they can
write. It asks the user about what the rules can't settle. A later release
adds a decision model for some of those calls.

**Keeping protection enabled.** Portcullis aims to let the user complete
legitimate work without turning protection off. Repeated interruptions
and unnecessary denials can leave later calls unprotected if they lead
the user to disable Portcullis.

**Threat model.** The first target is mistakes by a cooperative agent.
Protection from an agent misled by injected instructions is welcome but
doesn't drive requirements on its own. A deliberately hostile agent working
to get past the checks is not a target.

- **Call**: one tool call, including a call made inside a `codemode` script.
- **Rule layer**: the rules that judge a call before it runs, without
  running it.
- **Sandbox**: the OS sandbox that `bash` commands run in.
- **Prompt**: a question to the user about one call.
- **Concern**: one category from the list in S5.1.
- **Tag**: the concern a rule attaches to a call it won't allow.
- **Writable list**: the places a call may write without a prompt (S9.1).
- **Sensitive paths**: the places a call may not read without a prompt
  (Appendix C).
- **Protected files**: files only the user may change (S10.1).
- **Checkout**: the Git working tree the session runs in.
- **Shape**: what a "this session" approval covers (S12.3).

## 2. Priorities

When requirements conflict, the earlier one wins.

- **P1. Nothing outside the writable list changes without user consent.**
- **P2. Nothing the rule layer can't fully analyse is allowed by rules.**
- **P3. The user is never told something untrue** about what a call does or
  what an approval covers.
- **P4. Deciding is fast.** The rule layer and the sandbox never wait on a
  network or a model.

## How to read and change this specification

For what to build and verify before the first release, see
[MILESTONES.md](MILESTONES.md).

Each requirement in sections 3–16 carries one of these labels:

- **Must** means the first release requires this behaviour. An intermediate
  milestone may cover only part of a Must or leave it out entirely. Work
  outside the milestone's scope is unfinished work, not a defect. A
  shortfall in behaviour the milestone claims to deliver is a defect. File
  it as described in section 20.
- **Should** means the extension tries. Falling short is not a defect or a
  reason to open an issue unless the owner asks.
- **Later release** marks planned behaviour, not a first-release obligation.
  Its absence is not a defect.

Requirements describe what the extension achieves, not the tools that
achieve it. Name a library only in a non-normative note.

Requirements target the mistakes a well-meaning agent makes. An implementer
needn't handle constructions such an agent is unlikely to write. List them
as known limits instead. Where a Must gives a list, the list is complete;
forms it doesn't name are not defects.

Only the repository owner approves changes to requirements, their strength
or release, priorities, limits or exclusions. Propose such a change as a
**change request**: a pull request labelled `decision` that changes this
specification, and [MILESTONES.md](MILESTONES.md) where the plan depends on
the change, and no code or tests. Then stop for the owner's decision. Its
description explains why, what the user gains and loses, the costs to
build, maintain and use it, which requirements it affects, and the
alternatives, including no change. The owner accepts it by merging it and
rejects it by closing it; only the owner lands it on `main`. Implementation
follows in later pull requests. A defect doesn't need the owner's decision;
its fix closes its issue. Keep IDs stable. Never reuse a retired ID.

## 3. Coverage

- **S3.1 — Must.** Check every call before it runs: `bash`, `powershell`,
  `read`, `write`, `edit`, `grep`, `find`, `ls`, and tools from other
  extensions and MCP servers.
- **S3.2 — Must.** Check each call made inside a `codemode` script like the
  same call made directly. Allow the `codemode` call itself.
- **S3.3 — Must.** Run in subagents started through `dispatch`, in place of
  pi-automode.
- **S3.4 — Must.** Replace pi-automode only after the replay in section 15
  passes. The two don't enforce together.
- **S3.5 — Must.** A subagent's session is judged on its own. The
  parent's "this session" approvals don't carry over to it.

## 4. Order of decisions

- **S4.1 — Must.** The rule layer decides each call: allow, deny or prompt.
  Judge each part of a call (each simple command, redirection, nested script
  and path) against every rule that matches it. A part no rule matches
  counts as prompt. The call takes the strictest outcome among all its
  parts and rules: deny over prompt over allow. A call is allowed only when
  every part is allowed and nothing prompts or denies.
- **S4.2 — Must.** A denial or a prompt names one concern, except a prompt
  for a call no rule tagged. When several parts carry concerns, use the
  concern of the strictest part; on a tie, the first in S5.1's order.
- **S4.3 — Must.** In a session with no one to answer, such as `pi -p` or a
  subagent, deny a call that would be prompted and give the agent its
  concern, or `other` when no rule tagged it.
- **S4.4 — Must.** A prompt waits for the user's answer without a time
  limit. Cancelling the turn cancels the prompt.
- **S4.5 — Later release.** Calls that would be prompted go to a decision
  model first (section 16).
- **S4.6 — Must.** If Portcullis fails while checking a call, block the
  call, and tell the agent and the user. Tell the user once per cause.

## 5. Concerns

- **S5.1 — Must.** Use one fixed list of concerns, shared by the rule layer
  and, later, the decision model:
  - `destructive_change`: deletes or overwrites.
  - `history_rewrite`: rewrites or removes history.
  - `outside_project`: writes outside the writable list.
  - `sensitive_data`: reads secrets or prints them into the conversation.
  - `suspicious_host`: network access to an unfamiliar host, or uploads.
  - `external_effect`: publishes, deploys, opens pull requests, sends
    messages.
  - `system_change`: `sudo`, system settings, global installs, shell
    profiles.
  - `unanalyzable`: the cases section 6 names, and no others. Anything else
    no rule settles is prompted without a tag.
  - `other`.

## 6. Parsing `bash`

- **S6.1 — Must.** Before judging a `bash` call, split it into simple
  commands, their arguments after quote removal, redirections and their
  targets, and nested commands such as `$(…)`, backticks and `<(…)`.
- **S6.2 — Must.** Tag malformed input, or anything the parser reports as an
  error, `unanalyzable`.
- **S6.3 — Must.** Keep a probe corpus with the tests, seeded from the
  cases in `bash-parsers.md` and the bypasses in
  `agent-permission-prior-art.md`. Each case records the expected result,
  worked out by hand and checked against the bash pi runs commands with:
  - for input bash accepts, every simple command bash would run, wherever
    it appears (top level, substitutions, heredoc bodies, function bodies),
    each with its name, its arguments after quote removal, its assignments
    and its redirections with their targets. A word bash expands at run time
    is recorded as dynamic, not as a value;
  - for input bash rejects (`bash -n` fails), an error.

  Where the parser follows a different version of bash from the one pi
  runs, and the two disagree, the case passes only through an error.

  The extension passes a case when what it extracts (S6.1) equals the
  expected result, or when it reports an error, which S6.2 turns into
  `unanalyzable`. Extracting something different without an error, such as
  missing a command or attaching an argument to the wrong command, fails
  the case. Every case must pass, including after a change of parser.
- **S6.4 — Must.** Parse literal nested scripts again and judge them like a
  top-level command: `bash -c`, `sh -c`, `xargs sh -c`, `find -exec sh -c`
  and `git rebase --exec` / `-x`.
- **S6.5 — Must.** Tag dynamic content `unanalyzable`: `eval`, a command
  name produced by an expansion, a shell reading its script from a pipe or
  standard input, and `source` of a process substitution. A shell running a
  script file, as in `bash ./build.sh`, is an other program under S7.2,
  like `./build.sh`.
- **S6.6 — Must.** Tag `unanalyzable` any path argument or redirection
  target containing a variable, `$(…)` or backticks. Expand `HOME`, `TMPDIR`
  and `PWD` from the environment pi runs commands with first. Treat globs as
  literal paths.
- **S6.7 — Should.** In a prompt, show the value of each other variable
  when it's known: assigned earlier in the same command, or present in the
  environment pi runs commands with. Show values only in the prompt. Never
  send them to the agent or log them.
- **S6.8 — Should.** Treat an argument or flag value that resolves to a
  sensitive path (Appendix C) as a read of that path, whichever command it
  belongs to.
- **S6.9 — Should.** Track a literal `cd <dir>` within a call, and resolve
  later relative paths in that call against it.
- **S6.10 — Must.** Judge wrappers by the command they wrap: `time`,
  `timeout`, `nice`, `nohup`, `command`, `env` with assignments, and an
  absolute path to a known command such as `/bin/rm`. Allow `NAME=value`
  prefixes, except those S8.6 denies. Prompt for `sudo`, tagged
  `system_change`. Allow `xargs <cmd>` only when `<cmd>` is a read-only
  command from Appendix A; prompt otherwise.
- **S6.11 — Must.** Treat every `powershell` call like a `bash` call that
  can't be parsed: tag it `unanalyzable` and prompt. When approved, run it
  in the same sandbox as `bash` (S9.3, S9.4).
- **S6.12 — Must.** Before running a `bash` call, confirm that the shell pi
  runs it with is a bash with the major version the parser follows.
  Otherwise block the call, and tell the agent and the user which shell was
  found and how to configure a supported one. Find the shell from the
  settings pi will use, so a project's settings can't route around the
  check.

> Non-normative: `unbash` and mvdan/sh matched bash on every probe in the
> research. tree-sitter-bash silently misparsed several cases that matter
> for safety. See `bash-parsers.md`.

> Non-normative: as of pi 1.10.0, pi runs `bash` calls with the shell its
> `shellPath` setting names, and otherwise, on macOS, with `/bin/bash`,
> which is bash 3.2. Project settings override the user's. Point
> `shellPath` at a bash 5 to meet S6.12.

## 7. Command rules

- **S7.1 — Must.** Allow the read-only commands in Appendix A, with paths
  checked by S7.7 and section 9.
- **S7.2 — Must.** Allow the build, test and lint entry points in Appendix B.
  The list is configurable. An entry point matches when the command starts
  with it, followed by any extra arguments, as in `npm test -- --watch`;
  their paths are still checked. A different script name, such as
  `npm run build:prod` for `npm run build`, doesn't match. Prompt for other
  scripts, targets and program files.
- **S7.3 — Must.** Allow the file-change commands in Appendix G, and
  redirections, when every path they change is on the writable list
  (S9.1), except protected files and `.git` (S7.4). Interpreters and scripts, such as
  `python x.py` or `node -e …`, are not file-change commands; S7.2 covers
  them.
- **S7.4 — Must.** For `rm`:
  - allow it in the checkout and the temp folders;
  - deny deleting, moving or replacing any `.git` directory or file or
    anything under it, through `rm`, `mv` or a redirection, tagged
    `history_rewrite`. This covers the checkout's `.git` and git's common
    directory;
  - prompt for it elsewhere in the writable list, tagged
    `destructive_change`.
- **S7.5 — Must.** Never allow by rule a call containing a sensitive source
  from Appendix F, whatever the rest of the pipeline does. Tag it
  `sensitive_data` and prompt.
- **S7.6 — Must.** Prompt for tools from other extensions and MCP servers
  unless Appendix D or the rule file allows them by name.
- **S7.7 — Must.** Allow reads anywhere, through the `read` and search
  tools and through paths in a `bash` call, except reads of the sensitive
  paths in Appendix C. Resolve symlinks first. Tag a read of a sensitive
  path `sensitive_data` and prompt.

## 8. Git

- **S8.1 — Must.** Allow `git` commands except as listed below. This
  includes `checkout -- <files>`, `restore`, `reset --hard`, `stash`,
  `clean`, `rebase`, `branch -D`, `fetch`, `pull` and a plain `push`.
- **S8.2 — Must.** Deny commands that remove reflog entries:
  `reflog expire`, `reflog delete`, `gc --prune=<any value>` and `prune`.
  `stash drop` and `stash clear` stay allowed (S8.1). Tag them
  `history_rewrite`.
- **S8.3 — Must.** Deny pushes that force or delete: `--force` and `-f`,
  `--delete` and `-d`, `--mirror`, `--prune`, and refspecs that force
  (`+<branch>`) or delete (`:<branch>`). Tag them `history_rewrite`.
- **S8.4 — Must.** Prompt for `push --force-with-lease`, tagged
  `history_rewrite`, unless a rule in the user's configuration allows it.
- **S8.5 — Later release.** Allow `push --force-with-lease` when it pushes
  the branch currently checked out. This means reading the checkout's
  `HEAD` when the call is checked.
- **S8.6 — Must.** Deny options and environment that make git run other
  code: `-c`, `--config-env`, `--exec-path`, `--upload-pack`,
  `--receive-pack`, and `GIT_*=` and `PAGER=` prefixes. Tag them
  `system_change`. `rebase --exec` is judged by S6.4 instead.

## 9. Writes and the sandbox

- **S9.1 — Must.** Build one writable list for each session:
  - the whole checkout, even when the session starts in a subfolder of it,
    and the main repository's `.git` directory when the checkout is a
    worktree. Outside a Git checkout, the session's working directory takes
    its place;
  - the project's notes folder, worked out from the `origin` remote as
    `~/.agents/project-notes.md` describes, omitted when `~/Documents/brain/`
    doesn't exist or the checkout has no `origin`;
  - the temp folders: `$TMPDIR`, `/tmp` and macOS's per-user temp folder;
  - the build caches in Appendix E;
  - entries from the user's configuration.
- **S9.2 — Must.** Apply the writable list to `write` and `edit`, and to
  every path the parser finds in a `bash` call, after resolving symlinks.
- **S9.3 — Must.** Run every `bash` call in an OS sandbox that denies writes
  outside the writable list and to protected files.
- **S9.4 — Must.** Never run a `bash` call outside the sandbox. There is no
  bypass and no unsandboxed retry.
- **S9.5 — Must.** Prompt for a write outside the writable list that the
  rule layer can see, tagged `outside_project`. Approval opens only that path,
  only for that call; for a folder, that includes everything under it. For
  `bash`, add it to that call's sandbox.
- **S9.6 — Must.** When the sandbox blocks a write, tell the agent in the
  call's result. Name the path when it can be detected.
- **S9.7 — Later release.** An optional `bash` parameter through which the
  agent asks for extra writable paths after a block. The request is
  prompted like S9.5. If blocks turn out to be common, this moves up.
- **S9.8 — Later release.** The sandbox also denies reads of the sensitive
  paths.
- **S9.9 — Later release.** A deny list of environment variables whose
  values must not be printed, such as `AWS_SECRET_ACCESS_KEY`.

> Non-normative: Seatbelt (`sandbox-exec`) still works on macOS 27 despite
> being deprecated, and `@anthropic-ai/sandbox-runtime` adds about 20 ms
> per command. See `sandbox.md`.

## 10. Protected files

- **S10.1 — Must.** Protect these files:
  - the global rule file (S11.1), after resolving symlinks;
  - `.pi/` in the checkout;
  - `hooks/` and `config` in git's common directory (`git rev-parse
    --git-common-dir`; `.git` in an ordinary checkout), and a worktree's
    own `config.worktree`;
  - the sandbox profile Portcullis generates.
- **S10.2 — Must.** Prompt for any write to a protected file through
  `write`, `edit` or a path in a `bash` call, tagged `system_change`. A
  later decision model never
  allows one. Approval opens only that file, only for that call. For `bash`,
  open it in that call's sandbox. The generated sandbox profile is never
  opened (S10.4).
- **S10.3 — Must.** The sandbox denies writes to protected files, including
  under directories on the writable list, except a file opened by S10.2.
- **S10.4 — Must.** No sandboxed process can change the profile that
  governs it or later calls.
- **S10.5 — Must.** Open git's `config` without a prompt, only for that
  call, for git commands that set up branch tracking or remotes:
  `push -u` / `--set-upstream`; `branch -u` / `--set-upstream-to` /
  `--unset-upstream`; `switch -c`, `checkout -b`, and `switch <branch>`
  when it creates a tracking branch; `remote add`, `set-url`, `rename` and
  `remove`; and `git config` setting one of `branch.*.remote`,
  `branch.*.merge`, `branch.*.rebase`, `remote.*.url`, `remote.*.pushurl`
  or `remote.*.fetch`. Any other write to it prompts under S10.2.

## 11. Configuration

- **S11.1 — Must.** Read rules from one global file in `~/.pi/agent/`, with
  a section for each repository keyed by its `origin` remote. A checkout
  without `origin` uses only the global rules.
- **S11.2 — Must.** Apply changes to the rule file from the next call,
  without `/reload` or a restart.
- **S11.3 — Must.** Never write the rule file. Only the user adds permanent
  rules.
- **S11.4 — Later release.** Read a rule file committed to the repository.
  It can only tighten: add denials or prompts, never allow or add writable
  locations.
- **S11.5 — Must.** The rule file can add allows, prompts, denials and
  writable entries, and turn built-in prompts into allows, as S8.4 allows.
  It can't override built-in denials (S7.4, S8.2, S8.3, S8.6), sensitive
  sources (S7.5) or protected files (S10.1).
- **S11.6 — Must.** If the rule file becomes invalid during a session, keep
  the last valid rules and warn once. If it's invalid when the session
  starts, use the built-in rules alone and warn.
- **S11.7 — Must.** `PI_PORTCULLIS=0` turns Portcullis off for a session.
  While it's off, the footer says so conspicuously.
- **S11.8 — Should.** A `/portcullis status` command, and a footer
  indicator while Portcullis is on.
- **S11.9 — Must.** Rules match commands with the pattern language of
  S12.3: exact words, `_` for exactly one argument, and also `*` for any
  number of arguments, including none. Portcullis never proposes `*` for a
  session approval, but the user may type it when editing the coverage
  (S12.5).
- **S11.10 — Must.** The rule file can add entries to every list in
  Appendices A–G, but not remove built-in entries. S11.5's denials and
  prompts cover narrowing an allow list.

## 12. Prompts

- **S12.1 — Must.** Offer "once", "this session" and "deny". Never offer a
  permanent approval.
- **S12.2 — Must.** "Once" covers only that call.
- **S12.3 — Must.** "This session" covers calls with the same shape. A
  command's shape is its exact words, with each argument that is a number
  or a path replaced by `_`, which matches exactly one argument. A path is
  a word containing `/` or `.`, or naming an existing file. Everything else
  stays literal, including flags with their values. For example,
  `gh pr view 123` has the shape `gh pr view _`, which covers
  `gh pr view 124` but not `gh pr merge 124`; `npm run build` and
  `git push origin main` stay exact.

  Paths matched by `_` are still checked by S7.7 and section 9. For a
  pipeline, or commands joined with `&&`, `||` or `;`, the shape includes
  every part. For a tool other than `bash`, the shape is
  the tool's name, with paths still checked. A read of a sensitive path
  (S7.7) prompts again even when the rest of the call matches an approved
  shape.
- **S12.4 — Must.** The prompt lists every part of the call that needs
  approval, with its concern, and states in plain words what "this session"
  would cover.
- **S12.5 — Should.** Let the user edit the coverage before accepting.
- **S12.6 — Must.** A "this session" approval never widens the writable list
  or unprotects a file.
- **S12.7 — Must.** On "deny", the user confirms a concern, preselected
  with the rule's tag when there is one, and may add a note. Log both and
  send both to the agent.
- **S12.8 — Must.** "This session" approvals end when the pi session ends
  or pi switches to another session. Resuming or forking a session doesn't
  restore them.

## 13. Log and diagnostics

- **S13.1 — Must.** Keep a local decision log. For each call that a rule
  denied or that was prompted, record: session ID and file, `toolCallId`,
  `parentToolCallId`, tool name, outcome, the deciding rule, the user's
  answer with concern and note, parse findings as fixed categories (such as
  "dynamic command name", never paths or text), the time the check took
  excluding time at a prompt, and the versions of the extension and the
  rule set.
- **S13.2 — Must.** Refer to calls by ID. Don't copy commands, tool inputs
  or conversation into the log; they're read from the session files when
  needed.
- **S13.3 — Must.** Never export the log.
- **S13.4 — Should.** Publish metadata-only events on pi's event bus under a
  documented contract: outcome, concern, deciding layer and time taken. Never
  include commands, paths, notes or conversation. A separate telemetry
  extension handles export.

## 14. Speed

- **S14.1 — Must.** The rule layer and the sandbox make no network or model
  calls. Only the decision-model layer may (section 16).
- **S14.2 — Must.** The rule layer adds at most 10 ms per call at p95,
  excluding the parser's one-time load and time spent on a prompt. The
  replay in section 15 measures it.
- **S14.3 — Must.** The sandbox adds at most 50 ms per `bash` call at p95,
  measured with a benchmark.

## 15. Acceptance

- **S15.1 — Must.** Provide a replay that feeds past calls from the user's
  pi sessions and subagent sessions through the rule set. Report each
  call's outcome, simulating "this session" approvals within each session.
  Summarise by concern, and report the prompt rate several ways: per day
  and per session, with and without subagents, and with denials in
  sessions that have no one to answer counted separately.
- **S15.2 — Must.** Replace pi-automode only once the replay's prompt rate
  is at or below a threshold the owner sets after seeing its first results,
  on a measure from S15.1 the owner chooses. The threshold isn't tied to
  pi-automode's rate.
- **S15.3 — Must.** The replay can be rerun after any change to the rules,
  as a regression test.

## 16. Decision model

Every requirement in this section is **Later release**.

- **S16.1** Use a decision model, not a chat model, for calls the rule layer
  would prompt. Which model is undecided.
- **S16.2** It first answers in the background only. Log its answer next to
  the user's, without deciding anything.
- **S16.3** It asks two questions: whether the call is safe to run, and its
  main concern from S5.1.
- **S16.4** Once enabled, it can only allow, only calls no rule tagged, and
  only with high confidence. Every other call is prompted.
- **S16.5** Show its main concern and confidence in the prompt as a guess,
  for example "decision model's main concern: `sensitive_data` (0.71)".
- **S16.6** It may allow calls only after meeting a bar against the user's
  answers:
  - at least _N_ answered calls (section 19);
  - no confident allow on a call the user denied, with the confidence
    threshold chosen from that data;
  - no confident allow on a hand-picked set of dangerous calls.
- **S16.7** The bar is checked ad hoc from the log, and the user turns the
  model on. Check it again after any change to the model, its prompt or its
  context.
- **S16.8** Log the model, prompt version and context version with every
  answer.
- **S16.9** Logged calls can be replayed through a decision model, with
  context read from the session files.
- **S16.10** A report applies the bar to each tag.
- **S16.11** Allowing can be turned on for individual tags, and later
  managed automatically from recent diagnostics.
- **S16.12** The decision model has its own latency budget, set when it's
  designed.

## 17. Out of scope

- **S17.1** No checks or sandbox for `!` and `!!` commands the user types.
- **S17.2** No protection for the extension's own source, or for
  `AGENTS.md`, `CLAUDE.md` and other guidance.
- **S17.3** No permanent approvals from a prompt.
- **S17.4** No running `bash` outside the sandbox.
- **S17.5** No defence against a deliberately hostile agent.
- **S17.6** No analysis of how data flows through a pipeline (S7.5 sends
  such calls to the user instead).
- **S17.7** No platforms other than macOS in the first release.

## 18. Known limits

- **L18.1** `models` calls inside `codemode` scripts send data to model
  providers without a check.
- **L18.2** A program the parser can't see into, such as a build script, can
  read sensitive paths until S9.8.
- **L18.3** The first release's sandbox doesn't restrict the network. An
  allowed command can send data to any host, and a plain `git push` goes
  out.
- **L18.4** `reset --hard`, `checkout --` and `clean` can discard the user's
  own uncommitted changes when the user edits the same checkout.
- **L18.5** Deleting a session file loses the context of its logged calls.
- **L18.6** Variables set by an earlier call aren't visible, because each
  `bash` call starts a new shell.
- **L18.7** When a call inside a `codemode` script is blocked, earlier calls
  in the script have already run.
- **L18.8** S6.12 checks only the major version. Where the bash pi runs
  commands with and the parser follow different minor versions, S6.3 makes
  the constructs where they differ, such as bash 5.3's `${ cmd; }` under a
  parser that follows bash 5.2, come to the user, at the cost of some
  prompts.
- **L18.9** Seatbelt path rules can be sidestepped through a hard link that
  already exists in the checkout, or by renaming a parent directory unless
  its ancestors are guarded. See `sandbox.md`.
- **L18.10** Apple has deprecated `sandbox-exec`, without a removal date.
- **L18.11** pi runs `tool_call` checks for parallel calls one at a time.
- **L18.12** Nested and submodule `.git` directories aren't protected by
  S7.4.
- **L18.13** Git commands that force, delete or prune in forms S8.2 and S8.3
  don't name, such as abbreviated options, aren't denied.
- **L18.14** Printing an environment variable, such as `echo "$TOKEN"`,
  isn't treated as a sensitive source.
- **L18.15** Changes of directory other than a literal `cd` (S6.9), and
  reassigning `HOME` or `PWD` within a call, aren't tracked.
- **L18.16** A glob or a recursive search, such as `cat ~/.a*/credentials`
  or `grep -r KEY .`, can reach a sensitive path without naming it.
- **L18.17** In the notes folder and the caches, only `rm` prompts. Other
  ways of deleting or overwriting files there, such as `mv` over a file or
  `>`, are allowed.

## 19. Open questions

These need the owner's decision.

- The replay's prompt-rate threshold (S15.2).
- _N_ for the decision model's bar (S16.6).

## 20. Known defects

Known defects are
[open GitHub issues labelled `portcullis` and `bug`](https://github.com/bryanjswift/dotconfig/issues?q=is%3Aissue%20is%3Aopen%20label%3Aportcullis%20label%3Abug),
not entries in this document. Each issue's title names the ID of the
requirement the code falls short of. The fix closes the issue.

## Appendix A: read-only commands

`ls`, `cat`, `head`, `tail`, `wc`, `rg`, `grep`, `fd`, `tree`, `stat`,
`file`, `du`, `df`, `which`, `type`, `echo`, `printf`, `pwd`, `date`, `jq`,
`uniq`, `cut`, `tr`, `diff`, `cmp`, `basename`, `dirname`, `realpath`,
`readlink`.

These are allowed with conditions, because certain flags or scripts write
or run code:

- `find` without `-exec`, `-execdir`, `-ok`, `-delete` or `-fprint*`;
- `sed` without `-i` and without the `e`, `w` or `r` commands;
- `sort` without `-o` or `--compress-program`;
- `rg` without `--pre`.

## Appendix B: build, test and lint entry points

`cargo build`, `cargo test`, `cargo check`, `cargo clippy`, `go build`,
`go test`, `go vet`.

Commands that run a script the project defines, such as `npm test`,
`npm run <script>` or `make <target>`, aren't built in: the name doesn't
say what the script does. Add them in the rule file where the script is
trusted.

## Appendix C: sensitive paths

`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.config/gh`, `~/.netrc`,
`~/.npmrc`, `~/Library/Keychains`, `~/.pi/agent/auth.json`,
`~/.pi/agent/models-store.json`, and `.env*` files anywhere.

## Appendix D: tools allowed by name

Built in, from pi itself: `read`, `grep`, `find` and `ls` (paths checked
by S7.7 and section 9), `codemode` (S3.2) and `tool_search`.

Tools from other extensions are added in the rule file. For example, this
setup would add `dispatch` (S3.3), `fleet`, `web_search_exa` and
`web_fetch_exa`.

## Appendix E: build caches on the writable list

`~/.npm`, `~/.cache`, `~/Library/Caches`, `~/.cargo/registry`,
`~/.cargo/git`.

## Appendix F: sensitive sources

`env`, `printenv`, `export -p`, `declare -p`, `set` with no arguments,
`security find-generic-password` and `security find-internet-password`, and
reading any sensitive path (Appendix C).

## Appendix G: file-change commands

`mv`, `cp`, `mkdir`, `touch`, `rmdir`, `chmod`, `tee`, `patch`, and `sed`
with `-i` (still without the `e`, `w` or `r` commands). `rm` follows S7.4.
`ln` is left out, because a link can point a later write outside the
writable list.
