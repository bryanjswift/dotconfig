# Audit reference

## Threat model

The extension runs on a work machine used for coding. Weigh every finding
by what it could expose or do there. In order of priority:

1. **Code and prompt egress.** Source code, prompts or repository metadata
   reaching third parties the user didn't choose: telemetry, analytics,
   side calls to other providers, remote config or schema fetches, and
   channels a prompt injection could use, such as web fetch or search tools
   the model can call unprompted.
2. **Credentials and secrets.** Reads or writes of `auth.json`; API keys
   harvested from `process.env`; access to SSH, AWS, GPG or the Keychain;
   API keys in URL query strings; transcripts, caches, logs or databases
   left readable by others (`0644` files, `0755` directories) instead of
   `0600`/`0700`.
3. **Execution, file changes and supply chain.**
   - `preinstall`, `install`, `postinstall` or `prepare` scripts in the
     package or any dependency (`hasInstallScript` in a lockfile).
   - Downloads of `.node` files, binaries or tarballs at runtime, and
     self-updaters that poll GitHub or npm.
   - Writes outside `ctx.cwd`, or writes that skip pi's confirmations or
     pi-automode's hard denies.
   - Unauthenticated HTTP or WebSocket listeners on `127.0.0.1`; check their
     `Origin` and `Host` validation against cross-site requests that strip
     the port.
   - Process-wide monkey-patching (`globalThis.fetch`,
     `globalThis.WebSocket`, `process.env`) and undisclosed changes to pi's
     behaviour: `bash` timeouts, output truncation, hidden subagents,
     `process.exit()`.

## Checks

- **Manifest:** `package.json` scripts, `bin`, `dependencies`,
  `peerDependencies`, and everything pi will load: the `pi` manifest, or
  the conventional `extensions/`, `skills/`, `prompts/` and `themes/`
  directories.
- **Loaded code:** every file pi loads from the extension, and everything
  those files import, run or read. Skills and prompts count: they put text
  in front of the model.
- **Dependencies:** the full tree at the versions that would be installed.
  For an installed copy, use its lockfile entries. For a download, make a
  lockfile with `npm install --package-lock-only --ignore-scripts` in a
  separate new, empty directory. Read the code of every dependency with an
  install script, a native binary, network access or file writes.
- **Host compatibility:** the pi APIs the extension uses, against the
  installed pi version (`~/.pi/agent/install/current-version`) and its docs.
- **Files it creates:** caches, logs, transcripts and databases, where they
  go, and their modes.
- **Interactions:** conflicts with the other installed extensions (from
  `packages` in `settings.json`, `~/.pi/agent/extensions/`, and local-path
  packages): duplicate tool or provider names, providers registered over
  each other, competing handlers for the same events, shared global state.
  For an extension pi doesn't load, check what would conflict if it were
  added.
- **pi's settings:** the extension's entry in `settings.json`, pinned to a
  version or commit, or unpinned and updating on its own; or no entry.
- **Configuration:** the settings the extension reads, and how the user's
  current configuration changes its risk.
- **Correctness:** logic bugs, race conditions, error handling that fails
  open or loses state, and drift from the installed pi version.

When reading `settings.json` is blocked, record the interactions and pi's
settings checks as blocked; the `packages` array completes them. Every
other check, and both grades, go ahead without it.

## Findings

Cite the file path and line number for each finding.

Classify each security finding, and justify the classification in one
clause:

- **Inherent:** comes with what the extension is for, like internet access
  for a web search tool.
- **Avoidable:** a flaw, or behaviour the capability doesn't need or the
  extension doesn't disclose, like an API key in a URL query string.

Note configuration against the findings it affects: where the user's
current configuration already reduces a risk, and where a setting could
reduce it. Describe the setting and its effect; whether to use it is the
user's decision.

## Grading scale

Grade security and correctness separately, from `0.00` to `1.00`, for the
extension as shipped, with its default settings. Choose the label from the
descriptions first, then place the number within that label's range to
show degree.

**Security**

| Range     | Label       | Description                                                                                                                                                                        |
| --------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0.75–1.00 | Minimal     | No egress or credential access beyond its stated purpose. No install scripts. Small code that can be audited. Any issues are theoretical.                                          |
| 0.50–0.74 | Contained   | Real risk surface (network access, file writes, a spawned process), but disclosed, limited and failing safe. Issues found need unusual conditions.                                 |
| 0.25–0.49 | Significant | Exposure paths present in normal use, such as egress tools on by default and reachable through prompt injection, keys in URLs, or important parts that can't be audited.           |
| 0.00–0.24 | Severe      | Exploitable flaws or behaviour that works against the user, such as arbitrary file overwrite, unauthenticated local listeners, process-wide monkey-patching or self-updating code. |

**Correctness**

| Range     | Label         | Description                                                                                  |
| --------- | ------------- | -------------------------------------------------------------------------------------------- |
| 0.75–1.00 | Sound         | Does what it says. No bugs found that change behaviour. Matches the installed pi version.    |
| 0.50–0.74 | Minor defects | Bugs in edge cases or error recovery, but normal use works.                                  |
| 0.25–0.49 | Unreliable    | Bugs or version drift that affect normal use, or behaviour that differs from what it claims. |
| 0.00–0.24 | Broken        | Core functionality fails or corrupts state.                                                  |

Justify each grade in one or two sentences: what gives confidence
(auditability, isolation, failing safe, a small dependency footprint,
careful credential handling) and what detracts.
