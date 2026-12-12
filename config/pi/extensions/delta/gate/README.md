# The merge gate

`gate.mjs` decides whether a pull request may be merged into the
`delta-extension` branch. A change that makes the extension do less, or that
makes it harder to tell whether it still works, doesn't pass.

The gate guards against mistakes and shortcuts, such as loosening a test so
that it passes. It isn't a defence against someone set on defeating it.

## Who changes it

Only the integrator changes anything in this folder. The integrator is the
person merging the work, or the agent they have put in charge of merging it.
An agent given one issue to work on is not the integrator.

- The gate that judges a pull request is the copy on `origin/delta-extension`.
  Started from a checkout whose copy differs, `gate.mjs` runs that copy in
  its place, so work in progress is always judged by the current rules.
- A pull request that touches this folder fails.
- Each change to the gate is a commit of its own on `delta-extension`, and its
  message says why the rule changed. Every waiver in a contract carries its
  reason in the file.

If a check is wrong for a piece of work, the agent doing the work says so
when handing it back, and the integrator decides.

## What it checks

It builds the tree the merge would produce and compares it with the branch
as it is now.

| Check                                                            | What it stops                                                                   |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Touches only what its contract allows, and never the gate        | Changes to the gate, the package's dependencies, and files outside the work.    |
| Every commit is signed, while the repository signs commits       | Commits made around the repository's signing.                                   |
| Publishes no address or home folder                              | Email addresses and home folder paths in a public repository.                   |
| Merges without conflicts; type check; Biome                      | A tree that doesn't build.                                                      |
| Its tests pass several times in a row                            | Failing, skipped and unreliable tests, and processes left running.              |
| Keeps every test the branch has                                  | Deleting or renaming away a test.                                               |
| No requirement or limit has fewer tests than before              | Dropping the requirement a test was labelled with.                              |
| The branch's tests, unchanged, pass against the new code         | Changing behaviour and changing the tests to match.                             |
| Every change to an existing test file has been read and accepted | Loosening a test, the stand-in for `delta`, or the helpers.                     |
| The specification gives nothing up                               | Removing or rewording a requirement; adding a limit, exclusion or known defect. |
| No long file gets much longer                                    | Undoing the work of splitting the large files.                                  |
| Does what its contract asks for                                  | Work that is handed back incomplete.                                            |
| An independent review of this exact commit is recorded           | Merging what only its author has read, or commits pushed after the review.      |

While the owner has commit signing turned off, a commit without a signature
passes, and one whose signature fails still doesn't. That takes both the
switch `SIGNING` in `gate.mjs` saying off and the repository's own
`commit.gpgsign` being off: the git setting alone can't let an unsigned
commit through while the gate says signing is on, and turning the git setting
back on requires signatures again whatever the gate says.

A fix has to prove itself: when section 16 of `SPEC.md` loses an entry, or
the contract asks for it, at least one new test must fail against the code as
it is on the branch.

A changed test file needs no such record when nothing but its `import`
statements changed: its tests are the same tests. Work that moves code
between files relies on this.

## What it can't check

- Whether a new test checks what its title says. The review covers that.
- Whether the extension works against Delta itself. The tests use a stand-in.
  A contract can require a run against Delta (`require.liveRun`); the gate
  then checks only that the run is recorded.
- Names it doesn't know to be private. It looks for the shape of an email
  address and of a home folder, nothing else.

## Contracts

`contracts/<issue>.json` says what the work on one issue may touch and must
achieve. The integrator writes it before the work starts. Without one, the
gate refuses to judge.

| Field                  | Meaning                                                                                                                           |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `allow`                | More paths the change may touch: a file, or a folder ending in `/`. Without it: the extension's folder and `config/pi/README.md`. |
| `require.covers`       | Requirements and limits, such as `"S7.6"`, that must each have a passing test labelled with them.                                 |
| `require.maxLines`     | The most lines a file in the extension's folder may have afterwards.                                                              |
| `require.defectGone`   | Entries of section 16, by their bold identifiers, that must be gone.                                                              |
| `require.failsOnBase`  | `true` when a new test must fail against the branch's code.                                                                       |
| `require.liveRun`      | `true` when section 17 must change and `evidence.liveRun` must describe a run against Delta.                                      |
| `baseTests.waived`     | Why the branch's tests can't run unchanged against this work, for work that changes what the tests import.                        |
| `waive.tests`          | A test's full title, and why it may go. It may then also fail when the branch's tests run unchanged against the new code.         |
| `waive.labels`         | A requirement or limit, and why it may have fewer tests.                                                                          |
| `waive.spec`           | The key the gate names for a specification change, and why the change is accepted.                                                |
| `waive.size`           | A file, and why it may grow past the limit.                                                                                       |
| `ack`                  | A changed test file and the digest the gate printed for its diff, recorded after reading that diff.                               |
| `evidence.liveRun`     | What a run against Delta showed.                                                                                                  |
| `evidence.failsOnBase` | How a fix was shown to fail on the branch's code, when the gate couldn't show it.                                                 |
| `review`               | `head`: the commit that was reviewed. `by`: who reviewed it, other than its author. `summary`: what they found.                   |

The digest under `ack` and the commit under `review` stop matching when the
pull request changes, so a push after the review needs a new one.

## Using it

From anywhere in a checkout:

```sh
node config/pi/extensions/delta/gate/gate.mjs check --ref HEAD --issue 9
node config/pi/extensions/delta/gate/gate.mjs check --pr 17 --issue 7 --post
node config/pi/extensions/delta/gate/gate.mjs land --pr 17
```

- `check --ref` judges a local commit. An agent runs it before handing work
  back. It exits 0 when no check failed. The two checks that are the
  integrator's to record, the review and the reading of changed test files,
  show as `wait` until then and don't fail it.
- Only one `check` runs at a time across all checkouts of the repository; a
  second one waits its turn. The tests depend on timing, and two runs at
  once can fail each other.
- `check --pr` judges a pull request. `--post` puts the result on the pull
  request as the commit status `delta-gate`. `--runs` sets how many times the
  tests run; the default is 3.
- `land` stages the merge in the current checkout, which must be at
  `origin/delta-extension` with nothing uncommitted. It refuses unless the
  last `check` of that pull request passed, review included, and the branch,
  the pull request and the gate are all as they were then. It confirms the
  staged tree is the tree that was tested. The integrator then commits and
  pushes.

Merging one pull request moves the branch, so every other open pull request
is judged again against the new branch before it can land.
