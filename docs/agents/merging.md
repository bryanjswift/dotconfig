# Merging

Land a branch on `main` by fast-forwarding, unless `main` shouldn't sit at one
of the branch's intermediate commits. Then merge with `--no-ff`, so
`git log --first-parent main` passes only through states where `main` is
complete.

`main` shouldn't sit at a commit when, for example:

- a feature is reachable but only partly built, such as an extension whose
  settings a later commit reads;
- the changes must ship together, such as a format change and the code that
  reads the new format.

Every commit still builds and passes its checks. A merge commit marks where
`main` is complete, not permission for broken commits in between.

The merge commit's message says what the commits do together and why they
land as one, not a list of the commits.

A change request, a pull request labelled `decision` that proposes a change
to a specification, is the user's decision: only the user lands it on
`main`, whether by merging it, fast-forwarding to it or pushing its commits.
Leave it open for them.

This is about the history `main` has on `origin`. A change can be committed on
a local `main` without a branch, as long as what gets pushed follows this
guide.
