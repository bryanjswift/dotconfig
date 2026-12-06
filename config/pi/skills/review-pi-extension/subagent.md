# Running as a subagent

You're the extension-reviewer subagent. You can't talk to the user, and your
answer reaches the dispatching session cut to 4,000 characters, so that
session finishes the review with the user from a result file you write.
These changes replace parts of the steps in `SKILL.md`; everything else
applies as written.

- **One more write.** Besides downloads, write one file: `result.md` in its
  own new, empty temporary directory. Write it with the `write` tool, not
  through `bash`: pi-automode matches `bash` commands against its rules,
  so a finding that quotes a command can block a heredoc. Leave the report
  untouched.
- **Step 1 questions.** Where step 1 says to stop and ask the user, stop
  there without reviewing. Your answer is the question, with what would
  resolve it, such as dispatching again with an exact version. Write no
  result file.
- **Step 5.** Put the draft entry in `result.md` instead of the report.
- **Step 6.** Write `result.md` as below, then answer as below. The
  dispatching session takes the follow-ups.

## `result.md`

1. **The draft entry,** in the format in `report-format.md`, with blocked
   checks under **Unverified**.
2. **Follow-ups,** one per blocked check, each giving:
   - **what was blocked:** the command, and pi-automode's reason;
   - **why it matters:** the finding or grade that depends on it, with file
     paths and line numbers;
   - **what each answer would change,** such as "if `<setting>` is set, the
     finding '…' is reduced and security could move from Contained to
     Minimal; otherwise the grade stands";
   - **where to look:** the paths of your downloads, so the dispatching
     session reads the same code.
3. **Finishing the review,** addressed to the dispatching session, with
   full paths: read this skill's `SKILL.md` (steps 5 and 6), `audit.md`
   and `report-format.md`; write the draft entry to the report now,
   blocked checks and all, and tell the user as step 6 says; then get the
   inputs the follow-ups need from the user, finish those checks and
   update the entry, revising the grades if the results call for it and
   marking which inputs the user supplied. Give the report's full path.

## Your answer

Keep it short: what was reviewed (identity, version or commit, installed
copy or download), both grades with their labels, any warning from steps 1
and 2, how many follow-ups there are, and the full path of `result.md`.
