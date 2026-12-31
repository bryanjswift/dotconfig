# Commits

One logical change per commit; put other work in its own commit.

Until a branch is merged, each fix belongs in the commit it fixes, so the
branch's log shows each change as it finally stands. Make each fix as a
commit on top of the branch that targets the commit it fixes, HEAD included,
so it can be reviewed before it's folded in:

- `git commit --fixup=<sha>` to change the target's patch;
- `git commit --fixup=amend:<sha>` when its message has to change too;
- `git commit --fixup=reword:<sha>` to change its message alone.

A fix uses only code that exists at the commit it targets, since it becomes
part of that commit. Leave the fixup commits in place and run the autosquash
only when I ask for it; a trial autosquash on a throwaway branch shows nothing
the real one won't. Use `git commit --amend` only when I ask for it by name.

When I ask for the rebase use autosquash, resolve conflicts as you go, and
reorder or reorganize the commits where needed so each depends only on those
before it. When the base hasn't moved, check that the final tree matches the
one before the rebase.

Each commit is true on its own: its code, comments and docs refer only to what
exists at that commit. A sentence naming a file that a later commit adds
belongs in that later commit.

Commit with the repository's hooks running. Don't pass `--no-verify`; when a
hook fails, fix what it reports or show the failure to the person you're
working with.

# Commit messages

Write for someone reading the commit alone in the log, long after it lands,
without the work plan, the issue or the neighbouring commits. In the present
tense, say why the change is needed, how it addresses that (skip this for
obvious patches), and what effects it has, including side effects. Describe
the changes as a group, as tersely as that allows; the diff shows the details.

Keep the subject to at most 80 characters, and hard-wrap the body at 72,
including when passing the message with `git commit -m`.

Draft from the diff as it stands (the staged diff, or the working copy if
nothing is staged), then check the draft against it:

- **Every change has its reason.** A few reasons should cover many changes. A
  change that only makes the described behaviour work needs no sentence of
  its own. A change with a different reason belongs in a separate commit.
- **Breaking changes are named,** with what breaks: "`parseConfig` now
  requires a `schema` argument, which breaks callers that don't pass one."
- **Sentences describe behaviour, not code structure:** "Sign-in no longer
  accepts an email address that differs from the stored one only in case",
  not "sign-in drops the case-insensitive lookup branch". In documentation the
  reader is the actor: "the template asks writers to…".
- **Every claim is true of the diff,** including what a new function accepts
  or rejects, and stays true after the commit lands: no counts or state that
  will change, no ordering relative to other commits, and no steps you took
  to produce it.

To revise an amended commit's message, start from the existing message and
change only the sentences the diff made untrue or the reasons it doesn't
cover.

When presenting a draft, list beside it (not in it) each change in the diff,
described by what it does, with the sentence that covers its reason, or "no
behaviour change" for restructuring.
