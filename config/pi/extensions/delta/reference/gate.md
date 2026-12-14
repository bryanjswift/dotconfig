# Checks used by the archived merge gate

[Source: gate/README.md](https://github.com/bryanjswift/dotconfig/blob/8525689efe065dd1ec161bbae604e420e4674f07/config/pi/extensions/delta/gate/README.md) · [Reference notes](README.md)

Historical excerpt only. “The branch” means the old integration branch.
The rules below do not govern changes to this specification or to `main`.
The contract, proof and review checks are worth considering independently
of the old branch names and merge process.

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
