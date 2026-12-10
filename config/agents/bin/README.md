# Agent helper scripts

## `grafana-otlp-headers`

Prints the `Authorization` header for Grafana Cloud's OTLP gateway as a JSON
object. Claude Code's `otelHeadersHelper` setting runs it, so the token
isn't stored in `~/.claude/settings.json`. The script's comments describe
its arguments and output.

It takes the access-policy token from `~/.config/agento11y/config.env`,
where `agento11y login` saves it. When that file has no token, it uses
`AGENTO11Y_AUTH_TOKEN` from the environment, as a cloud runner sets it
(see [`.agents/setup-telemetry.sh`](../../../.agents/setup-telemetry.sh)),
and then 1Password with `op`, when a secret reference is given.
`agento11y` already keeps the token in `config.env` in plain text, and
reading the file doesn't ask for Touch ID. `op` asks on every run, because
Claude Code runs the helper without a terminal and 1Password ties each
approval to one. Without `agento11y`, the token stays only in 1Password.

It needs `bash` and `base64` on the helper's `PATH`, and `op` (the
1Password CLI, with 1Password app integration turned on) as well when the
token comes from 1Password.

The examples below assume this repository is checked out at
`~/Documents/code/dotconfig`. Adjust the path if yours differs.

### 1Password item

Store the `glc_` token in 1Password, in an item named
`Grafana agento11y Token`, the name the rotation steps in the root README
use. Copy the field's secret reference with **Copy Secret Reference** in
the field's menu; it looks like
`op://Private/Grafana agento11y Token/credential`. Claude Code needs the
`metrics:write` and `logs:write` scopes, plus `traces:write` if traces are
turned on. This setup shares the token with `agento11y`, which needs
`sigil:write` as well; see [Rotating the
token](../../../README.md#rotating-the-token).

Check the reference without printing the token. Pointing
`XDG_CONFIG_HOME` at an empty directory makes the helper skip `config.env`
and use 1Password:

    XDG_CONFIG_HOME=/var/empty \
      ~/Documents/code/dotconfig/config/agents/bin/grafana-otlp-headers \
      <instance-id> 'op://Private/Grafana agento11y Token/credential' \
      >/dev/null && echo ok

Without `XDG_CONFIG_HOME`, the same command checks the token in
`config.env`, or 1Password if that file has none.

### Claude Code (`claude`)

In `~/.claude/settings.json`, set `otelHeadersHelper` to the script's
absolute path, followed by the instance ID and the secret reference, and
remove `OTEL_EXPORTER_OTLP_HEADERS` from `env`:

```json
{
  "otelHeadersHelper": "/Users/<you>/Documents/code/dotconfig/config/agents/bin/grafana-otlp-headers <instance-id> 'op://Private/Grafana agento11y Token/credential'",
  "env": {
    "CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS": "43200000"
  }
}
```

`otelHeadersHelper` goes at the top level. Merge
`CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS` into the `env` block that's
already there. Claude Code runs the helper at startup and again every 29
minutes by default. When the token comes from 1Password, each run asks for
Touch ID. The header only changes when the token does, so the setting above
reruns the helper every 12 hours instead. A running session therefore picks
up a replaced token only when Claude Code restarts or 12 hours later.

If the helper fails, Claude Code shows `otelHeadersHelper failed; telemetry
is not being exported` once per session, and `/status` reports it. Export
stays off until the next run, up to 12 hours later, so run the check above
to see the error, fix it, then restart Claude Code.
