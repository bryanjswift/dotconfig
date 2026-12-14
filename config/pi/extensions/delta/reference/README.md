# Evidence from the first Delta extension

The [specification](../SPEC.md) describes the desired behaviour. These
listings preserve what the first build assumed and how it was checked.
They are Markdown, not installed extensions, executable tests or merge rules.
Their source is the local tag `archive/delta-extension` at
[8525689](https://github.com/bryanjswift/dotconfig/tree/8525689efe065dd1ec161bbae604e420e4674f07/config/pi/extensions/delta).

- [CLI stand-in](fake-delta.mjs.md): examples of receipts, turn ownership,
  worktree attachment, capture and message replacement. A simulated response
  is not proof that the service behaves that way.
- [Switches](switches.ts.md): the stand-in's failure scenarios and the
  evidence behind each. “Observed: not recorded” is deliberate. References
  to sections 16 and 17 mean the [archived spec](https://github.com/bryanjswift/dotconfig/blob/8525689efe065dd1ec161bbae604e420e4674f07/config/pi/extensions/delta/SPEC.md),
  not the new one.
- [Merge checks](gate.md): the parts of the gate description that explain
  what each check protected and what still needed human review. Its scripts,
  per-issue contracts and review hashes belong to the archived branch.

## Reading the evidence

The first build used the [public Delta guide](https://delta.dev/docs/cli/build-a-plugin),
CLI help and direct probes, independently of the Claude Code plugin source.
The project's research notes are `research/delta-cli-contract.md` and
`research/pi-extension-api-for-delta.md`. The former's §11.6 records a
successful capture with `--source pi`, superseding the stand-in's header
comment about unobserved output. The latter describes pi 1.8.0. The archived
spec’s section 17 also covers checks on pi 1.9.1.

The stand-in is **not safe to reuse unchanged** as a test harness. Its
state lock expires after two seconds even if a slow writer still owns it
([#113](https://github.com/bryanjswift/dotconfig/issues/113)). Some archived
tests also relied on how soon a process started, not what it reported.

The [original test suite](https://github.com/bryanjswift/dotconfig/tree/8525689efe065dd1ec161bbae604e420e4674f07/config/pi/extensions/delta/test)
remains searchable by requirement ID, for example:

```sh
git grep -nF 'S10.3' archive/delta-extension -- config/pi/extensions/delta/test
```

Those tests describe the old behaviour. In particular, the old build could
collect conversations before opt-in. Its assertions are not acceptance
criteria for the new S5.4.
