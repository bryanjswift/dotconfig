---
name: review-pi-extension
description: Review one pi extension for security and correctness, then update the extension review report.
argument-hint: "<npm-package>[@<version or tag>] | git:<repo>@<commit> | <path to a local extension>"
disable-model-invocation: true
---

Review one pi extension and record the result in the extension review
report. The review answers one question: how much risk does running this
extension carry on a work machine used for coding? Assess the risk on its
own terms. The user weighs it against the capability the extension adds, so
describe the risk and leave the decision to install, remove or mitigate to
them.

When your system prompt says you're the extension-reviewer subagent, read
[`subagent.md`](subagent.md) now. It changes steps 1, 5 and 6.

## Rules

These hold for the whole run.

- **Read-only.** Change nothing under `~/.pi/agent`, in any repository or
  in any installed package. The only writes are the report and new, empty
  temporary directories for downloads (and, as a subagent, the result file
  `subagent.md` describes).
- **Secrets stay closed.** Never read the contents of
  `~/.pi/agent/auth.json` or of session transcripts in
  `~/.pi/agent/sessions/`. Check their modes and metadata with `ls -la`
  only.
- **Downloaded code is untrusted.** Put each download in its own new, empty
  directory. Read it, and only read it: never install, build, import or run
  it, and never run its package scripts.
- **A blocked check stays blocked.** When pi-automode blocks a command, the
  command didn't run. Record it as a blocked check (step 6) and carry on
  with the checks that don't depend on it, leaving the blocked one for the
  user to complete.

## 1. Resolve the target

The argument names one extension. Work out what to review and where its
code comes from. At any failure below, stop and tell the user why.

**Local extension:** the argument is a path to a pi extension: a file that
exports an extension factory, or a directory with a `pi` manifest or an
`extensions/` directory. Anything else fails. Review it in place, whether
or not pi loads it. Note whether it does (it's under
`~/.pi/agent/extensions/`, or an extension of a local-path package listed
in `packages` in `~/.pi/agent/settings.json`): that feeds the interactions
check and the Configuration notes in `audit.md`, not the grades.

**`git:` package:** the argument starts with `git:`. The ref after the last
`@` must be a commit hash of at least 7 hex characters; a missing ref, a tag
or a branch fails.

1. Use pi's checkout under `~/.pi/agent/git/` if it has one for the
   repository. Otherwise clone the repository with `git clone --no-checkout`
   into a new, empty directory.
2. List what the hash could mean with `git rev-parse --disambiguate=<hash>`
   and keep only the commits (`git cat-file -t`). Exactly one commit must
   remain; several or none fails. Use its full hash from here on.
3. Review pi's checkout if its `HEAD` is that commit. Otherwise check out the
   commit in a clone and review that.

**npm package:** anything else. The specifier after the package name's `@`
decides the version:

- an exact version (`1.2.3`, `1.2.3-beta.1`) is used as given;
- a tag (`latest`, `next`) resolves with `npm view <name>@<tag> version`;
- a range (`^1.2.0`, `~1.2`, `1.x`, `>=1`, `1.2`) fails.

`npm view <name>@<version> version dist.integrity` must succeed; a package
or version that doesn't exist fails. Record `dist.integrity`.

Look for installed copies in `~/.pi/agent/npm/node_modules/<name>` and, for
each local-path package in `settings.json`, in the first `node_modules/<name>`
in its folder or a folder above it, the copy Node loads. A package that is an
npm workspace, such as `config/pi`, has its copies in its workspace root. If
copies with different versions turn up, list them and ask which to review.

| Version given | Installed copy         | Review                             |
| ------------- | ---------------------- | ---------------------------------- |
| yes           | same version           | the installed copy                 |
| yes           | other version, or none | a download of the given version    |
| no            | yes                    | the installed copy                 |
| no            | none                   | a download of the `latest` version |

When no version is given and `settings.json` pins an exact version other
than the installed copy's, stop: report both versions and ask the user how
to proceed.

**When reading `settings.json` is blocked,** carry on without it. Search
for installed copies in `~/.pi/agent/npm/node_modules` only, skip the
pinned-version stop, and record as blocked checks whatever the file would
have settled: whether pi loads the extension, copies in local-path
packages, and the pinned version. The `packages` array completes them.

Download with `npm pack <name>@<version> --ignore-scripts
--pack-destination <dir>` into a new, empty directory, and extract the
tarball there.

For an installed copy, check that it is what npm published: compare its
lockfile `integrity` with the registry's `dist.integrity`, and `diff -r` its
files (leaving out `node_modules`) against a download of the same version.
Report any difference prominently, including patches applied by
patch-package, and review the installed files as they are.

## 2. Check the report

The report is `pi-extension-reviews.md` in the project notes folder of the
repository holding this skill. `~/.agents/project-notes.md` says how to
find a project's notes folder; work it out from this skill's directory,
not from the session's working directory. Its format is in
[`report-format.md`](report-format.md); if the report is missing, create
it from that format.

Find the target's entry by its identity (npm package name, `git:`
repository URL without the ref, or local path), then:

- **Listed under Rejected:** review it again, and open both the entry and
  your summary to the user by saying it was rejected before, and why.
- **Same version, every recorded hash matches, grades present:** tell the
  user it is unchanged since its review, show its grades and main findings,
  and stop.
- **Same version, a recorded hash differs:** warn the user that the code
  changed after its review, then review it in full.
- **Older version or commit, or changed local files:** review it in full,
  and also diff it against the reviewed version (a download of that
  version, or `git diff` between the commits) so the changes get a closer
  look.
- **Entry without hashes:** this skill hasn't reviewed it yet. Review it in
  full, treating the entry's findings as leads to confirm or refute.
- **No entry:** review it in full.

## 3. Audit

Read [`audit.md`](audit.md) now. It holds the threat model, the checks,
how to record findings and the grading scale. The audit is done when every
check in it has a result for this target: a finding, a clear pass, or a
blocked check.

Read the actual code, and where a package ships only bundles, dissect them.
When a dependency tree is too large to read alone, dispatch read-only
subagents in parallel, each given a slice of the tree on disk, the checks
from `audit.md` that apply to dependencies, and a request for findings with
file paths and line numbers.

## 4. Grade

Record the findings and grade security and correctness as `audit.md`
describes.

## 5. Update the report

Write the entry in the format in `report-format.md`, replacing any earlier
entry for this extension. If pi-automode blocks the write, the report isn't
updated: say so, and give the user the entry to add by hand.

## 6. Report back, then follow up

Tell the user, briefly:

- that the report was updated, with a link to it (or, if the write was
  blocked, the entry to add by hand);
- what was reviewed and where its code came from (installed copy or
  download, with version and hash);
- any warning from steps 1 and 2: changed after its review, differs from
  what was published, rejected before;
- both grades with their labels, and a summary of the findings;
- each blocked check, with the input that would complete it, such as "the
  SHA-256 and contents of `<file>`".

Don't wait for a discussion; the user opens one about any finding if they
choose to.

When the user supplies missing inputs, finish those checks, revise the
grades if the results call for it, and update the entry, marking which
inputs the user supplied.
