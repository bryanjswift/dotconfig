# Homebrew
CELLAR=$(brew --cellar)
export CELLAR
## Environment Variables for JVM Development
# TODO: Check ant is installed
ANT_HOME=$(brew --cellar ant)/1.9.3
export ANT_HOME
## Autocomplete
if type brew &>/dev/null; then
  HOMEBREW_PREFIX="$(brew --prefix)"
  if [[ -r "${HOMEBREW_PREFIX}/etc/profile.d/bash_completion.sh" ]]; then
    source "${HOMEBREW_PREFIX}/etc/profile.d/bash_completion.sh"
  else
    for COMPLETION in "${HOMEBREW_PREFIX}/etc/bash_completion.d/"*; do
      # The completions depend on what Homebrew has installed.
      # shellcheck source=/dev/null
      [[ -r "$COMPLETION" ]] && source "$COMPLETION"
    done
  fi
fi
