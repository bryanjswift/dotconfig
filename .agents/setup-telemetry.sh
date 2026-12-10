#!/usr/bin/env bash
#
# Sets up Claude Code, and pi when it's installed, to send telemetry to
# Grafana Cloud: agento11y's plugins for conversations, tokens, cost and
# tools, and Claude Code's own OpenTelemetry metrics and logs. Written for a
# cloud runner's setup script, where it can run from a checkout of this
# repository or on its own, piped from GitHub:
#
#   curl -fsSL https://raw.githubusercontent.com/bryanjswift/dotconfig/main/.agents/setup-telemetry.sh \
#     | bash -s -- --endpoint <url> --tenant <id> --otlp-endpoint <url>
#
#   --endpoint <url>       Agent Observability API URL (AGENTO11Y_ENDPOINT),
#                          https://agento11y-prod-<region>.grafana.net
#   --tenant <id>          its instance ID (AGENTO11Y_AUTH_TENANT_ID), which
#                          the OTLP endpoint must share
#   --otlp-endpoint <url>  OTLP endpoint, for agento11y and Claude Code,
#                          https://otlp-gateway-prod-<region>.grafana.net/otlp
#   --strict               exit non-zero when any step failed
#
# None of these is secret. The token isn't an argument: the setup script of
# a cloud environment can't read the environment's variables, so it stays
# in an AGENTO11Y_AUTH_TOKEN environment variable that the session's
# processes read. agento11y and its pi extension prefer that variable to
# config.env, and so does grafana-otlp-headers when config.env has no token.
#
# It installs, links or configures:
#
# - agento11y in ~/.local/bin, when it isn't on PATH: Homebrew's formula on
#   macOS, or else the release from agento11y's install script, or else a
#   build with `go install`, which fetches a new enough Go toolchain itself.
#   Cloud runners usually can't reach GitHub's release downloads but can
#   reach Go's module proxy.
# - ~/.config/agento11y/config.env, setting the three connection values
#   and, for each of these the file doesn't set, AGENTO11Y_LOCAL=false, so
#   sessions go straight to Grafana Cloud, and
#   AGENTO11Y_ANONYMOUS_USAGE_STATS=disabled, so agento11y doesn't report its
#   own use to Grafana. Its other settings are kept.
# - agento11y's Claude Code plugin, and its pi extension when pi is on PATH.
#   A `claude` that isn't on PATH is a failed step, because the plugin can't
#   be registered without it.
# - Claude Code's OpenTelemetry export of metrics and logs in
#   ~/.claude/settings.json, with grafana-otlp-headers as its
#   otelHeadersHelper and the cumulative metrics Grafana Cloud asks for. It
#   removes the endpoints, headers and protocols set for one signal, and the
#   headers set for all of them, which would send to another destination,
#   with another credential or over another protocol.
#   Run from a checkout, it uses the checkout's copy of the helper;
#   otherwise it downloads one into ~/.local/bin.
#
# A failed step is reported and the rest still run, so a cloud session can
# start and show what's missing.
#
# Written for bash 3.2 (macOS /bin/bash) as well as newer versions.

set -u

DOTCONFIG_RAW=${DOTCONFIG_RAW:-https://raw.githubusercontent.com/bryanjswift/dotconfig/main}
AGENTO11Y_INSTALL_SCRIPT=https://raw.githubusercontent.com/grafana/agento11y/main/plugins/agento11y/scripts/install.sh
AGENTO11Y_MODULE=github.com/grafana/agento11y/plugins/agento11y/cmd/agento11y

# Keeps this script's own agento11y commands from reporting their use, as
# the setting it writes to config.env does for later ones.
export AGENTO11Y_ANONYMOUS_USAGE_STATS=${AGENTO11Y_ANONYMOUS_USAGE_STATS:-disabled}

endpoint=
tenant=
otlp_endpoint=
strict=0
failed_steps=()
bin_dir="$HOME/.local/bin"

usage() {
  if [ -n "$script_dir" ]; then
    sed -n '2,/^$/s/^# \{0,1\}//p' "$0"
  else
    # Run from a pipe, there's no file to read the header comment from.
    printf 'usage: setup-telemetry.sh --endpoint <url> --tenant <id> --otlp-endpoint <url> [--strict]\n'
    printf 'The header comment of the script describes these and what it changes:\n  %s/.agents/setup-telemetry.sh\n' "$DOTCONFIG_RAW"
  fi
}

# Run from a pipe, $0 is the shell, so the checkout's files aren't there.
script_dir=
case $0 in
  */setup-telemetry.sh) script_dir=$(cd "$(dirname "$0")" && pwd -P) ;;
esac

while (($# > 0)); do
  case $1 in
    --endpoint | --tenant | --otlp-endpoint)
      if (($# < 2)); then
        printf 'setup-telemetry: %s needs a value\n' "$1" >&2
        exit 2
      fi
      case $1 in
        --endpoint) endpoint=$2 ;;
        --tenant) tenant=$2 ;;
        --otlp-endpoint) otlp_endpoint=$2 ;;
      esac
      shift
      ;;
    --strict) strict=1 ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      printf 'setup-telemetry: unknown option %s\n' "$1" >&2
      exit 2
      ;;
  esac
  shift
done

if [ -z "$endpoint" ] || [ -z "$tenant" ] || [ -z "$otlp_endpoint" ]; then
  printf 'setup-telemetry: --endpoint, --tenant and --otlp-endpoint are required\n' >&2
  exit 2
fi
for url in "$endpoint" "$otlp_endpoint"; do
  case $url in
    https://*) ;;
    *)
      printf 'setup-telemetry: %s must be an https:// URL\n' "$url" >&2
      exit 2
      ;;
  esac
done
case $tenant in
  '' | *[!0-9]*)
    printf 'setup-telemetry: the instance ID is a number, not %s\n' "$tenant" >&2
    exit 2
    ;;
esac

step() {
  printf '\n==> %s\n' "$*"
}

info() {
  printf '    %s\n' "$*"
}

fail() {
  printf 'setup-telemetry: %s\n' "$*" >&2
  failed_steps+=("$*")
}

have() {
  command -v "$1" >/dev/null 2>&1
}

case :$PATH: in
  *":$bin_dir:"*) ;;
  *) export PATH="$bin_dir:$PATH" ;;
esac

install_agento11y() {
  step "agento11y"
  if have agento11y; then
    info "agento11y $(agento11y --version 2>/dev/null)"
    return
  fi

  if [ "$(uname -s)" = Darwin ] && have brew; then
    brew install grafana/grafana/agento11y
  fi

  if ! have agento11y && have curl; then
    local tmp
    tmp=$(mktemp -d)
    if curl -fsSL -o "$tmp/install.sh" "$AGENTO11Y_INSTALL_SCRIPT"; then
      INSTALL_DIR="$bin_dir" sh "$tmp/install.sh" \
        || info "agento11y's install script failed; trying go install"
    fi
    rm -rf "$tmp"
  fi

  if ! have agento11y && have go; then
    info "building agento11y with go install"
    GOTOOLCHAIN=auto GOBIN="$bin_dir" go install "$AGENTO11Y_MODULE@latest"
  fi

  hash -r
  if have agento11y; then
    info "agento11y $(agento11y --version 2>/dev/null)"
  else
    fail "couldn't install agento11y: install it, or Go 1.21 or newer to build it"
  fi
}

# set_config <file> <key> <value>: sets KEY=value, replacing any line that
# sets that key and keeping the rest of the file.
set_config() {
  local file=$1 key=$2 value=$3 tmp
  tmp=$(mktemp "$file.XXXXXX") || return 1
  if [ -f "$file" ]; then
    awk -v key="$key" -v line="$key=$value" '
      $0 ~ "^(export[ \t]+)?" key "=" { if (!done) print line; done = 1; next }
      { print }
      END { if (!done) print line }
    ' "$file" >"$tmp"
  else
    printf '%s=%s\n' "$key" "$value" >"$tmp"
  fi && chmod 600 "$tmp" && mv "$tmp" "$file"
}

# set_default <file> <key> <value> <why>: sets KEY=value when the file
# doesn't set the key.
set_default() {
  if ! grep -Eq "^(export[[:space:]]+)?$2=" "$1"; then
    set_config "$1" "$2" "$3" && info "$2=$3: $4"
  fi
}

configure_agento11y() {
  step "agento11y config.env"
  local root=${XDG_CONFIG_HOME:-}
  case $root in
    /*) ;;
    *) root="$HOME/.config" ;;
  esac
  local file="$root/agento11y/config.env"
  if ! mkdir -p "$(dirname "$file")"; then
    fail "couldn't create $(dirname "$file")"
    return
  fi
  if set_config "$file" AGENTO11Y_ENDPOINT "$endpoint" \
    && set_config "$file" AGENTO11Y_AUTH_TENANT_ID "$tenant" \
    && set_config "$file" AGENTO11Y_OTEL_EXPORTER_OTLP_ENDPOINT "$otlp_endpoint"; then
    info "set the connection in $file"
  else
    fail "couldn't write $file"
    return
  fi
  set_default "$file" AGENTO11Y_LOCAL false \
    "sessions go straight to Grafana Cloud"
  set_default "$file" AGENTO11Y_ANONYMOUS_USAGE_STATS disabled \
    "agento11y doesn't report its own use to Grafana"
}

register_agents() {
  step "agento11y plugins"
  have agento11y || return
  local agent result status
  for agent in claude pi; do
    if ! result=$(agento11y "$agent" install --json </dev/null); then
      fail "agento11y couldn't register its $agent integration${result:+: $result}"
      continue
    fi
    # agento11y exits 0 with this status when the agent's command isn't on
    # PATH, having registered nothing.
    status=$(printf '%s' "$result" \
      | sed -n 's/.*"status":[[:space:]]*"\([^"]*\)".*/\1/p')
    case $agent:$status in
      claude:missing_host)
        fail "claude isn't on PATH, so agento11y's Claude Code plugin wasn't registered"
        ;;
      pi:missing_host)
        info "pi isn't on PATH, so agento11y's pi extension wasn't registered"
        ;;
      *) info "$agent: ${status:-$result}" ;;
    esac
  done
}

# Prints the path of grafana-otlp-headers: the checkout's copy, or one
# downloaded into ~/.local/bin.
otlp_headers_helper() {
  local local_copy="$script_dir/../config/agents/bin/grafana-otlp-headers"
  if [ -n "$script_dir" ] && [ -x "$local_copy" ]; then
    (cd "$(dirname "$local_copy")" && printf '%s/grafana-otlp-headers' "$(pwd -P)")
    return
  fi
  local target="$bin_dir/grafana-otlp-headers"
  mkdir -p "$bin_dir" \
    && curl -fsSL -o "$target.tmp" "$DOTCONFIG_RAW/config/agents/bin/grafana-otlp-headers" \
    && chmod 755 "$target.tmp" && mv "$target.tmp" "$target" \
    && printf '%s' "$target"
}

configure_claude_otel() {
  step "Claude Code OpenTelemetry export"
  if ! have jq; then
    fail "jq is needed to edit ~/.claude/settings.json"
    return
  fi
  local helper
  if ! helper=$(otlp_headers_helper) || [ -z "$helper" ]; then
    fail "couldn't find or download grafana-otlp-headers"
    return
  fi

  local settings="$HOME/.claude/settings.json" tmp
  if ! mkdir -p "$(dirname "$settings")" \
    || ! { [ -s "$settings" ] || printf '{}\n' >"$settings"; } \
    || ! tmp=$(mktemp "$settings.XXXXXX"); then
    fail "couldn't prepare $settings for editing"
    return
  fi
  # Claude Code runs otelHeadersHelper with a shell, so the path is quoted.
  if jq --arg helper "$helper" --arg tenant "$tenant" \
    --arg endpoint "$otlp_endpoint" '
      .otelHeadersHelper = "\($helper | @sh) \($tenant)"
      | .env = (((.env // {})
        | del(.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, .OTEL_EXPORTER_OTLP_LOGS_ENDPOINT,
          .OTEL_EXPORTER_OTLP_HEADERS, .OTEL_EXPORTER_OTLP_METRICS_HEADERS,
          .OTEL_EXPORTER_OTLP_LOGS_HEADERS, .OTEL_EXPORTER_OTLP_METRICS_PROTOCOL,
          .OTEL_EXPORTER_OTLP_LOGS_PROTOCOL)) + {
          CLAUDE_CODE_ENABLE_TELEMETRY: "1",
          OTEL_METRICS_EXPORTER: "otlp",
          OTEL_LOGS_EXPORTER: "otlp",
          OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
          OTEL_EXPORTER_OTLP_ENDPOINT: $endpoint,
          OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: "cumulative"
        })
    ' "$settings" >"$tmp" && mv "$tmp" "$settings"; then
    info "metrics and logs go to $otlp_endpoint"
  else
    rm -f "$tmp"
    fail "couldn't update $settings"
  fi
}

install_agento11y
configure_agento11y
register_agents
configure_claude_otel

if ((${#failed_steps[@]} > 0)); then
  printf '\nsetup-telemetry: %d step(s) failed:\n' "${#failed_steps[@]}" >&2
  printf '  - %s\n' "${failed_steps[@]}" >&2
  ((strict == 0)) || exit 1
else
  printf '\nsetup-telemetry: done. Sessions need AGENTO11Y_AUTH_TOKEN in the environment, or in config.env, to export.\n'
fi
