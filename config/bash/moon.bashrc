source "$DOTCONFIG/config/bash/moon.generated"

# macOS Bash 3 can use the generated completions but lacks associative arrays.
((BASH_VERSINFO[0] >= 4)) || return 0
declare -A _moon_workspaces

# Find the nearest workspace without invoking moon on every Tab.
_moon_workspace_root() {
  local root=$PWD
  while [[ -n $root ]]; do
    if [[ -f $root/.moon/workspace.yml || -f $root/.moon/workspace.yaml ]]; then
      printf '%s\n' "$root"
      return 0
    fi
    root=${root%/*}
  done
  return 1
}

# Reload just this workspace on the next completion.
moon-completions-refresh() {
  local root
  root=$(_moon_workspace_root) || return 1
  _moon_workspaces[$root]=''
}

# Keep IDs and targets together so both come from one successful query.
_moon_load_workspace() {
  local root=$1 entries
  [[ -n ${_moon_workspaces[$root]-} ]] && return 0
  entries=$(
    set -o pipefail
    moon query projects | jq -er '
      .projects | .[].id, .[].taskTargets[],
        ([.[].taskTargets[] | sub("^[^:]+"; "")] | unique[])
    '
  ) || return 1
  _moon_workspaces[$root]=$entries
}

# Complete positional arguments, leaving commands and options to moon.
_moon_complete() {
  local kind root prefix entry
  case ${COMP_WORDS[1]} in
    project | check) kind=project ;;
    task | run) kind=target ;;
    *)
      _moon "$@"
      return
      ;;
  esac

  if ((COMP_CWORD < 2)) || [[ $2 == -* || " ${COMP_WORDS[*]:0:COMP_CWORD} " == *' -- '* ]]; then
    _moon "$@"
    return
  fi
  case $3 in
    --force | -f | --interactive | -i | --no-actions | --json | --no-tasks | --*=*) ;;
    -*)
      _moon "$@"
      return
      ;;
  esac
  if ! root=$(_moon_workspace_root) || ! _moon_load_workspace "$root" 2>/dev/null; then
    _moon "$@"
    return
  fi

  # Bash normally breaks words at ':'. Match the full target but replace only
  # the part after the colon, without changing word breaks for other commands.
  prefix=${COMP_LINE:0:COMP_POINT}
  prefix=${prefix##*[[:space:]]}
  COMPREPLY=()
  while IFS= read -r entry; do
    [[ $entry == "$prefix"* ]] || continue
    [[ $kind == project && $entry == *:* ]] && continue
    [[ $kind == target && $entry != *:* ]] && continue
    if [[ $COMP_WORDBREAKS == *:* && $prefix == *:* ]]; then
      entry=${entry#*:}
    fi
    COMPREPLY+=("$entry")
  done <<<"${_moon_workspaces[$root]}"
}

complete -F _moon_complete -o bashdefault -o default moon
