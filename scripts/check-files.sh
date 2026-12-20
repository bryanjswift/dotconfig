#!/usr/bin/env bash
# Root moon tasks cover shell scripts and files outside TypeScript projects.
# The hook checks staged paths across projects, using their working-tree contents.
set -euo pipefail

mode=$1
biome=node_modules/.bin/biome
shfmt_args=(--indent 2 --case-indent --binary-next-line)
case $mode in
  staged) "$biome" check --staged --no-errors-on-unmatched ;;
  lint | format | format-check) ;;
  *)
    printf 'Unknown check: %s\n' "$mode" >&2
    exit 2
    ;;
esac

# Keep NUL delimiters, and propagate git failures even with an empty list.
paths=$(mktemp)
trap 'rm -f "$paths"' EXIT
if [[ $mode == staged ]]; then
  git diff --cached --name-only --diff-filter=ACMR -z >"$paths"
else
  git ls-files --cached --others --exclude-standard -z >"$paths"
fi

status=0
files=()
shells=()
while IFS= read -r -d '' file; do
  [[ -f $file && ! -L $file ]] || continue
  if [[ $mode != staged ]]; then
    case $file in
      packages/*/*)
        package=${file#packages/}
        [[ -f packages/${package%%/*}/tsconfig.json ]] || files+=("./$file")
        ;;
      *) files+=("./$file") ;;
    esac
  fi

  shell_args=()
  IFS= read -r first_line <"$file" || :
  if [[ ! $first_line =~ ^#!.*[/[:space:]](ba|da|k)?sh([[:space:]]|$) ]]; then
    case $file in
      *.sh | *.bash | *.bashrc | bash_login | */bash_login) shell_args=(--shell=bash) ;;
      *) continue ;;
    esac
  fi
  shells+=("./$file")
  if [[ $mode == staged || $mode == lint ]]; then
    shellcheck --severity=warning ${shell_args[@]+"${shell_args[@]}"} "./$file" || status=1
  fi
done <"$paths"

if ((${#shells[@]})) && [[ $mode != lint ]]; then
  if [[ $mode == format ]]; then
    shfmt "${shfmt_args[@]}" --write "${shells[@]}" || status=1
  else
    shfmt "${shfmt_args[@]}" --diff "${shells[@]}" || status=1
  fi
fi

case $mode in
  lint) "$biome" check --formatter-enabled=false "${files[@]}" || status=1 ;;
  format-check) "$biome" format "${files[@]}" || status=1 ;;
  format) "$biome" check --write --linter-enabled=false "${files[@]}" || status=1 ;;
esac
exit "$status"
