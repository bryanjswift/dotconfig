# Agent hooks

## `require-gpg-unlocked.sh`

Keeps agents from making git commits in repositories that require signed
commits unless the GPG signing key is unlocked, and from getting around that
by skipping the signature. When it blocks a command, it tells the agent to
stop and ask you instead. The script's comments describe what it checks.

It needs `bash`, `jq` and `gpg` on the hook's `PATH`.

The examples below assume this repository is checked out at
`~/Documents/code/dotconfig`. Adjust the path if yours differs.

To check a setup, lock the key (`gpgconf --reload gpg-agent`) and ask the
agent to make a commit. It should be refused with a message about the locked
key.

### Claude Code (`claude`)

Add a `PreToolUse` entry for the `Bash` tool to `~/.claude/settings.json`, or
to a project's `.claude/settings.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "~/Documents/code/dotconfig/config/agents/hooks/require-gpg-unlocked.sh",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

Merge this into any `PreToolUse` list that's already there. `/hooks` in a
session lists the hooks that loaded.

### Codex (`codex`)

Add the same shape to `~/.codex/hooks.json`, or to a trusted project's
`.codex/hooks.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "~/Documents/code/dotconfig/config/agents/hooks/require-gpg-unlocked.sh",
            "timeout": 10,
            "statusMessage": "Checking GPG signing key"
          }
        ]
      }
    ]
  }
}
```

Codex skips new or changed hooks until you trust them. Run `/hooks` in Codex,
review the new hook and trust it. Hooks must be turned on with
`hooks = true` under `[features]` in `~/.codex/config.toml`.

### Antigravity CLI (`agy`)

Add a named hook to `~/.gemini/config/hooks.json`, or to a project's
`.agents/hooks.json`. agy's shell tool is `run_command`:

```json
{
  "require-gpg-unlocked": {
    "PreToolUse": [
      {
        "matcher": "run_command",
        "hooks": [
          {
            "type": "command",
            "command": "~/Documents/code/dotconfig/config/agents/hooks/require-gpg-unlocked.sh",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

agy blocks a tool call when a `PreToolUse` hook fails, so keep the `matcher`
limited to `run_command`: a broken setup (such as a wrong path) then only
blocks shell commands. Check that it loaded with `/hooks` in a session.

### pi (`pi`)

pi has no command hooks, so `pi-require-gpg-unlocked.ts` is an extension
that runs the script. Symlink it into pi's global extensions directory:

```sh
ln -s ~/Documents/code/dotconfig/config/agents/hooks/pi-require-gpg-unlocked.ts \
  ~/.pi/agent/extensions/require-gpg-unlocked.ts
```

Use a symlink rather than a copy: the extension finds the script next to the
file's real path. Start a new session or run `/reload` to load it.
