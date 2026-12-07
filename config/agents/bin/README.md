# Agent helper scripts

## `grafana-otlp-headers`

Prints the `Authorization` header for Grafana Cloud's OTLP gateway as a JSON
object, reading the access-policy token from 1Password with `op`. Claude
Code's `otelHeadersHelper` setting runs it, so the token isn't stored in
`~/.claude/settings.json`. The script's comments describe its arguments and
output.

It needs `bash`, `base64` and `op` (the 1Password CLI, with 1Password app
integration turned on) on the helper's `PATH`.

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

Check the reference without printing the token:

    ~/Documents/code/dotconfig/config/agents/bin/grafana-otlp-headers \
      <instance-id> 'op://Private/Grafana agento11y Token/credential' \
      >/dev/null && echo ok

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
minutes by default. 1Password authorizes `op` for 10 minutes of inactivity,
so each rerun would ask for Touch ID again. The header only changes when the
token does, so the setting above reruns the helper every 12 hours instead. A
running session therefore picks up a replaced token only when Claude Code
restarts or 12 hours later.

If the helper fails, Claude Code shows `otelHeadersHelper failed; telemetry
is not being exported` once per session, and `/status` reports it. Export
stays off until the next run, up to 12 hours later, so run the check above
to see `op`'s error, fix it, then restart Claude Code.
