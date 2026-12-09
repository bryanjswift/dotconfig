#!/usr/bin/env bash
#
# PreToolUse hook for shell tools. In repositories with commit.gpgsign=true it
# denies:
#
# - git commands that create commits while the GPG signing key isn't unlocked
#   in gpg-agent;
# - attempts to skip signing, whether or not the key is unlocked: a
#   --no-gpg-sign flag, or commit.gpgsign, gpg.format or gpg.program changed
#   for one command (by -c, an alias or environment variables);
# - `git config` calls that change those settings.
#
# It's a guardrail, not a complete enforcement boundary: it only sees shell
# commands, so it can't stop a file-editing tool changing .git/config.
#
# Reads the hook payload as JSON on stdin and answers in the shape the calling
# harness expects (see README.md beside this script for setup):
#
# - Claude Code, Codex and pi's adapter send `.tool_input.command`. A denial
#   exits 2 with the reason on stderr.
# - Antigravity (agy) sends `.toolCall.args.CommandLine`. Its hooks fail
#   closed, so every outcome exits 0 with a JSON `decision` on stdout.
#
# Anything the script can't parse or check is allowed, so a broken hook never
# blocks unrelated work.
#
# Written for bash 3.2 (macOS /bin/bash) as well as newer versions.

set -u

payload=$(cat)

case "$payload" in
  *'"toolCall"'*) mode=agy ;;
  *) mode=exit-code ;;
esac

allow() {
  [ "$mode" = agy ] && printf '%s\n' '{"decision":"allow"}'
  exit 0
}

deny() {
  if [ "$mode" = agy ]; then
    jq -cn --arg reason "$1" '{decision: "deny", reason: $reason}'
    exit 0
  fi
  printf '%s\n' "$1" >&2
  exit 2
}

command -v jq >/dev/null 2>&1 || allow

cmd=$(printf '%s' "$payload" \
  | jq -r '.tool_input.command // .toolCall.args.CommandLine // empty' 2>/dev/null) || allow
cwd=$(printf '%s' "$payload" | jq -r '.cwd // empty' 2>/dev/null)
[ -n "$cmd" ] || allow
[ -n "$cwd" ] && [ -d "$cwd" ] || cwd=$PWD

# Cheap pre-filter before tokenising anything. Quotes and backslashes are
# dropped first, as check_command does, so `g\it` and `"g"it` still match.
case "${cmd//[\"\'\\]/}" in
  *git*) ;;
  *) allow ;;
esac

# Subcommands that create commits and therefore sign under commit.gpgsign.
creates_commits() {
  case "$1" in
    commit | commit-tree | merge | rebase | cherry-pick | revert | am) return 0 ;;
  esac
  return 1
}

# Config keys that decide whether and how commits are signed. Overriding them
# for one command, or writing them, counts as an attempt to skip signing.
signing_keys="commit.gpgsign gpg.format gpg.program gpg.openpgp.program"

lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

# Arguments: signing key (may be empty), gpg program. The message names the
# key only through `git config`, never by its id.
deny_locked() {
  local select=
  [ -n "$1" ] && select=' --local-user "$(git config user.signingkey)"'
  deny "Blocked: this git command creates a signed commit, but the GPG signing key is locked.
Don't retry it and don't bypass signing (no --no-gpg-sign, -c commit.gpgsign=false or similar).
Stop and ask the user to unlock the key. They can do that by running this in their own terminal, from the repository, which prompts for the passphrase:

    echo unlock | $2$select --clearsign >/dev/null

Don't run that command yourself. Run the git command again once the user confirms the key is unlocked."
}

deny_bypass() {
  deny "Blocked: this git command skips GPG signing ($1), and this repository requires signed commits.
Don't look for another way around signing. If an unsigned commit is really needed, stop and ask the user."
}

deny_config() {
  deny "Blocked: this command changes git's signing configuration ($1).
Don't change how commits are signed. If that change is really needed, stop and ask the user to make it."
}

# State for the git invocation being checked: environment assignments and
# `env` options in front of it, and its `-c`/`--config-env` options.
exported=()
envs=()
cfgs=()
depth=0

# Read git config as the repository has it.
baseline() {
  local dir=$1
  shift
  git -C "$dir" config "$@" 2>/dev/null
}

# Read git config as the checked invocation would see it, with its own
# environment and `-c` options applied.
effective() {
  local dir=$1
  shift
  env ${exported[@]+"${exported[@]}"} ${envs[@]+"${envs[@]}"} \
    git -C "$dir" ${cfgs[@]+"${cfgs[@]}"} config "$@" 2>/dev/null
}

# Deny `git config` calls that write, unset or remove signing settings.
# Reads such as `git config --bool commit.gpgsign` are allowed.
check_config() {
  local args a key='' op='' i n
  args=("$@")
  n=${#args[@]}
  for ((i = 0; i < n; i++)); do
    a=$(lower "${args[i]}")
    case "$a" in
      --unset | --unset-all | unset | --replace-all | --add | set | \
        --remove-section | remove-section | --rename-section | rename-section)
        op=$a
        ;;
      -e | --edit | edit) deny_config "git config $a" ;;
      commit | gpg)
        case "$op" in *section*) deny_config "git config $op $a" ;; esac
        ;;
      commit.gpgsign | gpg.*)
        key=$a
        if [ -n "$op" ]; then
          deny_config "git config $op $key"
        fi
        # A value after the key makes this a write.
        if [ $((i + 1)) -lt "$n" ]; then
          case "${args[i + 1]}" in
            -*) ;;
            *) deny_config "git config $key ${args[i + 1]}" ;;
          esac
        fi
        ;;
    esac
  done
  return 0
}

# Check one git invocation. Arguments are the words following `git`.
check_git() {
  local dir=$cwd sub alias_def a k key program
  cfgs=()
  while [ $# -gt 0 ]; do
    case "$1" in
      -C)
        dir=${2-}
        shift 2 || return 0
        ;;
      -C*)
        dir=${1#-C}; shift
        ;;
      -c | --config-env)
        cfgs+=("$1" "${2-}")
        shift 2 || return 0
        ;;
      --config-env=*)
        cfgs+=("$1"); shift
        ;;
      --git-dir | --work-tree | --namespace | --exec-path) shift 2 || return 0 ;;
      -*) shift ;;
      *) break ;;
    esac
  done
  [ $# -gt 0 ] || return 0
  case "$dir" in
    /*) ;;
    '~'*) dir=$HOME${dir#\~} ;;
    *) dir=$cwd/$dir ;;
  esac
  [ -d "$dir" ] || dir=$cwd
  sub=$1
  shift

  if [ "$sub" = config ]; then
    check_config "$@"
    return 0
  fi

  if ! creates_commits "$sub"; then
    # Expand aliases, e.g. `ci = commit` or `nosign = -c commit.gpgsign=false commit`.
    [ "$depth" -lt 5 ] || return 0
    alias_def=$(git -C "$dir" config --get "alias.$sub" 2>/dev/null) || return 0
    depth=$((depth + 1))
    case "$alias_def" in
      '!'*) check_command "${alias_def#!}" "$dir" ;;
      *)
        set -f
        # shellcheck disable=SC2086 # split the alias into words on purpose
        set -- -C "$dir" ${cfgs[@]+"${cfgs[@]}"} $alias_def "$@"
        set +f
        check_git "$@"
        ;;
    esac
    depth=$((depth - 1))
    return 0
  fi

  [ "$(baseline "$dir" --bool commit.gpgsign)" = true ] || return 0

  # Attempts to skip signing are denied whether or not the key is unlocked.
  for a in "$@"; do
    case "$a" in
      --no-gp*) [[ --no-gpg-sign == "$a"* ]] && deny_bypass "$a" ;;
    esac
  done
  [ "$(effective "$dir" --bool commit.gpgsign)" = true ] \
    || deny_bypass "commit.gpgsign is off for this command"
  for k in $signing_keys; do
    [ "$(baseline "$dir" "$k")" = "$(effective "$dir" "$k")" ] \
      || deny_bypass "$k is overridden for this command"
  done

  case "$(baseline "$dir" gpg.format)" in
    '' | openpgp) ;;
    *) return 0 ;;
  esac
  key=$(baseline "$dir" user.signingkey)
  program=$(baseline "$dir" gpg.program)
  set -- --batch --pinentry-mode error
  [ -n "$key" ] && set -- "$@" --local-user "$key"
  echo check | "${program:-gpg}" "$@" --clearsign >/dev/null 2>&1 || deny_locked "$key" "${program:-gpg}"
  return 0
}

# Split a command line into simple commands on shell control operators and
# check each git invocation. Quoting isn't honoured: quote characters and
# backslashes are dropped, so `\git` and `g\it` read as `git` like they do in
# the shell, and text inside quotes that looks like `; git commit` is checked
# as a command of its own.
check_command() {
  local cwd=$2 segment
  while IFS= read -r segment; do
    segment=${segment//[\"\'\\]/}
    set -f
    # shellcheck disable=SC2086 # split the segment into words on purpose
    set -- $segment
    set +f
    envs=()
    if [ "${1-}" = export ]; then
      shift
      for a in "$@"; do
        case "$a" in *=*) exported+=("$a") ;; esac
      done
      continue
    fi
    # Collect leading environment assignments and wrappers, including zsh's
    # precommand modifiers.
    while [ $# -gt 0 ]; do
      case "$1" in
        [A-Za-z_]*=*)
          envs+=("$1"); shift
          ;;
        env)
          shift
          while [ $# -gt 0 ]; do
            case "$1" in
              -u)
                envs=(-u "${2-}" ${envs[@]+"${envs[@]}"})
                shift 2 || break
                ;;
              -i | - | --ignore-environment)
                envs=(-i ${envs[@]+"${envs[@]}"}); shift
                ;;
              -*) shift ;;
              *) break ;;
            esac
          done
          ;;
        command | exec | nohup | time | sudo | noglob | nocorrect) shift ;;
        *) break ;;
      esac
    done
    [ $# -gt 0 ] || continue
    case "$1" in
      git | */git)
        shift
        check_git "$@"
        ;;
    esac
  done <<EOF
$(printf '%s\n' "$1" | sed -E 's/(\&\&|\|\||[;|&(){}]|\$\(|`)/\n/g')
EOF
}

check_command "$cmd" "$cwd"
allow
