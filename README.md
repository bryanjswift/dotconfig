# Languages and Initial Setup

Make sure Xcode and Command Line Tools are installed. Install Homebrew. Check
[brew.sh][brew] for the latest installation instructions.

After homebrew is setup install the basic tools:

    brew install git tig macvim tmux

[brew]: https://brew.sh

## Java

If Java is not installed `java -version` (on macOS) will open a window linking
to the installer. There are alternatives available in Homebrew such as
[AdoptOpenJDK][adoptopenjdk]. The adoptopenjdk formulae run package installers
so require a root or sudo password.

    # Access adoptopenjdk formulae
    brew tap adoptopenjdk/openjdk
    # Install the latest from adoptopenjdk
    brew install --cask adoptopenjdk
    # Install useful versions for lambda development
    brew install --cask adoptopenjdk8 adoptopenjdk11 adoptopenjdk14 adoptopenjdk15

[adoptopenjdk]: https://adoptopenjdk.net

To set a specific JDK version, see [homebrew-openjdk][homebrew-openjdk].

    # adoptopenjdk8 = 1.8
    # adoptopenjdk11 = 11
    # adoptopenjdk14 = 14
    # adoptopenjdk15 = 15
    export JAVA_HOME=$(/usr/libexec/java_home -v <version>)

[homebrew-openjdk]: https://github.com/AdoptOpenJDK/homebrew-openjdk

## Ruby

Ruby versions can be managed with [`rbenv`][rbenv] and installed with
[`ruby-install`][ruby-install].

    brew install rbenv ruby-install

List ruby versions available with `rbenv install -l`.

[rbenv]: https://github.com/rbenv/rbenv
[ruby-install]: https://github.com/postmodern/ruby-install

## Python

Python versions can be managed with [`pyenv`][pyenv].

    brew install pyenv

List Python versions available with `pyenv install -l`.

[pyenv]: https://github.com/pyenv/pyenv

# Get and Setup dotfiles

    mkdir -p ~/Documents/code && cd ~/Documents/code
    git clone git://github.com/bryanjswift/dotconfig.git
    git submodule update --init

## git hooks

Install [proto](https://moonrepo.dev/proto) and put its shims on `PATH`.
`.prototools` pins moon, Node.js and npm. Install the tools and dependencies
and enable the hook in this clone:

    brew install python shellcheck shfmt
    cd ~/Documents/code/dotconfig
    proto install
    npm ci
    git config core.hooksPath .githooks

[Pre-commit](.githooks/pre-commit) checks staged paths with Biome, ShellCheck
and shfmt, then builds and tests affected projects. It checks working-tree
contents, including unstaged edits to partially staged files. It never
rewrites files and fails if a required tool is missing.

## Development tasks

Run [moon](https://moonrepo.dev) at the repository root. `:check` runs all
non-mutating checks. Replace the empty project name with a workspace folder
name to check just that project:

    moon run :check --concurrency 1
    moon run portcullis:check
    moon run portcullis:test
    moon run :format --concurrency 1

`build` checks TypeScript without emitting JavaScript. `test` runs automated
tests. `lint` and `format-check` report problems; `format` writes changes.
The [root tasks](moon.yml) cover files outside TypeScript projects and
shell scripts across the checkout. Workspaces with a `tsconfig.json`
inherit [package tasks](.moon/tasks/packages.yml). Declare workspace imports
in `package.json` so changes to shared source trigger consumers' builds
and tests. Run `npm ci` after lockfile or patch changes; moon doesn't
install dependencies or synchronize project files.

## bash_login

Sourcing the `bash_login` file as below can also be done in a `.profile` file
if `.bash_login` doesn't already exist.

    # Include the bash_login file from dotfiles
    echo "source \$HOME/Documents/code/dotconfig/config/bash_login" > ~/.profile

### Moon completions

Bash 4 or newer uses `moon` and `jq` to complete project IDs for `moon project`
and `moon check`, and targets for `moon run` and `moon task`. The first Tab in
an argument position loads the workspace's projects and targets for that shell
session. After changing projects or tasks, run `moon-completions-refresh` in
that workspace to reload them on the next Tab.

After updating moon, regenerate the command and flag completions from the
root of this repository:

    moon completions --shell bash > config/bash/moon.generated

## [starship](https://starship.rs)

    # Link the starship configuration.
    mkdir -p ~/.config
    ln -s $HOME/Documents/code/dotconfig/config/starship.toml ~/.config/starship.toml

## vim

    # Link the vim directory from dotfiles to $HOME
    ln -s $HOME/Documents/code/dotconfig/vim ~/.vim
    # Source the vimrc and gvimrc files from dotfiles in the editor defaults
    echo "source ~/.vim/vimrc" > ~/.vimrc
    echo "source ~/.vim/gvimrc" > ~/.gvimrc

## git

    # Create an "include" block in the root git config file
    echo "[include]" > ~/.gitconfig
    # Source the gitconfig file from dotfiles
    echo "  path = Documents/code/dotconfig/config/gitconfig" >> ~/.gitconfig
    # Link the global gitignore file to where git reads it
    mkdir -p ~/.config/git
    ln -s ~/Documents/code/dotconfig/config/gitignore ~/.config/git/ignore

## coding agents

[config/agents/AGENTS.md](config/agents/AGENTS.md) holds instructions shared
by every coding agent harness. `~/.agents/AGENTS.md` links to it, and each
harness's global instructions file links to `~/.agents/AGENTS.md`, so moving
dotconfig means fixing the links in `~/.agents`, not each harness's. The
longer guidance it points to lives in
[config/agents/guidance](config/agents/guidance), which `~/.agents/guidance`
links to. Claude Code doesn't read a global
`AGENTS.md`; `~/.claude/CLAUDE.md` imports it with `@~/.agents/AGENTS.md`
and keeps Claude-specific instructions itself.

    # Link the shared agent instructions into ~/.agents
    mkdir -p ~/.agents
    ln -s ~/Documents/code/dotconfig/config/agents/AGENTS.md ~/.agents/AGENTS.md
    ln -s ~/Documents/code/dotconfig/config/agents/guidance ~/.agents/guidance
    # Link each harness's global instructions to ~/.agents/AGENTS.md
    mkdir -p ~/.codex ~/.config/delta ~/.gemini ~/.pi/agent
    ln -s ~/.agents/AGENTS.md ~/.codex/AGENTS.md
    ln -s ~/.agents/AGENTS.md ~/.config/delta/AGENTS.md
    ln -s ~/.agents/AGENTS.md ~/.gemini/AGENTS.md
    ln -s ~/.agents/AGENTS.md ~/.pi/agent/AGENTS.md

`config/agents/AGENTS.md` sends agents to `~/.agents/project-notes.md` to
find a project's notes folder. That file names a private location, so it
isn't in this repository: create it by hand. It should say where a
project's notes folder is, how to find it from the project's `origin`
remote (or from the checkout's name when there's no remote), and what to
do when that location doesn't exist. `~/.claude/CLAUDE.md` imports it with
`@~/.agents/project-notes.md`.

[scripts/install-agent-skills.mjs](scripts/install-agent-skills.mjs) restores
the skills pinned in [config/agents/skills-lock.json](config/agents/skills-lock.json)
into `config/agents/.agents/skills/`. It links each of them and each skill
maintained in [config/agents/skills](config/agents/skills) into
`~/.agents/skills/` for pi and `~/.claude/skills/` for Claude Code.

    node ~/Documents/code/dotconfig/scripts/install-agent-skills.mjs

Run the [skills CLI](https://skills.sh) from `config/agents/`, without
`--global`, to change the personal collection. For example, use
`npx skills add <source> --skill <name> -a pi` or `npx skills remove <name>`.
Commit the updated lockfile and rerun the script after changing either
collection. It removes obsolete links into this checkout and stops rather
than replacing a skill installed by another tool.

[config/pi](config/pi) is a pi package with pi's extensions and
keybindings. pi doesn't load it until it's set up; see
[config/pi/README.md](config/pi/README.md#setup).

[.agents/setup](.agents/setup) does that setup, the skill links above
and the git hooks in one step, for a cloud runner or a fresh macOS or Linux
machine where this checkout is only used to develop pi extensions. It also
installs Node.js, pi and the lint tools when they're missing, trusts this
repository in pi, and leaves out `config/gitconfig`. Its header comment
lists what it changes.

    bash ~/Documents/code/dotconfig/.agents/setup

[.agents/prepare](.agents/prepare) does the part of that setup that belongs
to one checkout, such as a new worktree: it installs the dependencies,
trusts the checkout in pi, restores the project skills and links
`AGENTS.local.md` and `CLAUDE.local.md` from the main checkout.
`.agents/setup` runs it too. Its header comment lists what it does.

    bash .agents/prepare

[t3.json](t3.json) has T3 Code run it in each worktree it creates, without
holding the agent until it finishes. Depending on its settings, T3 Code may
pick up the script only after **Import from t3.json** in the project's
settings.

pi trusts a folder when it or a folder above it is trusted, and `prepare`
adds no trust entry for a checkout that's already trusted this way. To keep
`trust.json` from collecting an entry for each worktree T3 Code creates,
run pi's `/trust` once in one of them and trust its parent folder,
`~/.t3/worktrees/dotconfig` by default.

### Agent observability

[`agento11y`](https://github.com/grafana/agento11y) sends coding agent
sessions to Grafana Cloud. In local mode (`AGENTO11Y_LOCAL=true`) they go
through a local receiver. The pi extension doesn't start the receiver
itself, so a LaunchAgent starts it at login:

    ln -s ~/Documents/code/dotconfig/config/launchd/com.grafana.agento11y.local.plist \
      ~/Library/LaunchAgents/com.grafana.agento11y.local.plist
    launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.grafana.agento11y.local.plist

#### Cloud sessions

[.agents/setup-telemetry.sh](.agents/setup-telemetry.sh) sets up the same
export in a cloud runner, sending straight to Grafana Cloud rather than
through a local receiver: agento11y's Claude Code plugin and pi
extension, and Claude Code's OpenTelemetry metrics and logs through
`grafana-otlp-headers`. Its header comment lists its arguments and what it
changes. A cloud environment's setup script can run it for every session.
Setup scripts start in the folder that holds the session's checkouts, so
the script can find this repository by its `origin` remote, run its
`.agents/setup` first so that pi is there to register, and then run
`setup-telemetry.sh` from the checkout. A session without this
repository can fetch the script from GitHub instead:

    curl -fsSL https://raw.githubusercontent.com/bryanjswift/dotconfig/main/.agents/setup-telemetry.sh \
      | bash -s -- --endpoint <url> --tenant <id> --otlp-endpoint <url> || true

A setup script that fails stops the session from starting, hence the
`|| true`.

The token goes in the environment's `AGENTO11Y_AUTH_TOKEN` variable, which
sessions read but setup scripts can't. The environment's network has to
allow the `agento11y-prod-<region>.grafana.net` and
`otlp-gateway-prod-<region>.grafana.net` hosts.

#### Rotating the token

`agento11y` and Claude Code's own OpenTelemetry export share one Grafana
Cloud access-policy token, kept in two places: the "Grafana agento11y
Token" item in 1Password and `~/.config/agento11y/config.env`. `agento11y`
reads `config.env`. Claude Code reads it too, through the
[`grafana-otlp-headers` helper](config/agents/bin/README.md), and reads
1Password only when `config.env` has no token. To replace it:

1. Create a token with the `sigil:write`, `metrics:write`, `logs:write`
   and `traces:write` scopes under Cloud access policies in Grafana Cloud.
2. Put it in the `credential` field of the 1Password item.
3. Save it to `config.env`. Taking it from 1Password on stdin keeps login
   from creating another token, and the other values come from the saved
   connection:

   ```sh
   cfg=~/.config/agento11y/config.env
   op read 'op://Private/Grafana agento11y Token/credential' |
     agento11y login --token-stdin \
       --endpoint "$(sed -n 's/^AGENTO11Y_ENDPOINT=//p' "$cfg")" \
       --tenant "$(sed -n 's/^AGENTO11Y_AUTH_TENANT_ID=//p' "$cfg")" \
       --otlp-endpoint "$(sed -n 's/^AGENTO11Y_OTEL_EXPORTER_OTLP_ENDPOINT=//p' "$cfg")"
   ```

4. Run `agento11y login` again, choose **Keep this connection** and set
   **Local web UI** back to **Yes**. Login with flags always turns local
   mode off.
5. Run `agento11y doctor` in a new terminal. A session started with
   `agento11y <agent>` carries the old token in its environment, which
   overrides `config.env`. Conversations, metrics and traces should all
   show 2xx, and `local mode` should be `true`.
6. Restart sessions started with `agento11y <agent>` and any running
   Claude Code sessions, then revoke the old token in Grafana Cloud. A
   running Claude Code session reads the token again only every 12 hours,
   so until it restarts it keeps exporting with the old token.

### Skills for working in this repository

Skills written for this repository are committed in
[.agents/skills](.agents/skills). To add an upstream skill for this project
alone, run `npx skills add <source> --skill <name>` from the repository root
and commit the updated [skills-lock.json](skills-lock.json). The installed
copies are gitignored.

[.agents/prepare](.agents/prepare) skips the project restore when the root
lockfile lists no skills. Otherwise it restores them into `.agents/skills/`
and links them into `.claude/skills/`. To restore just those skills, run
`npx skills install --frozen-lockfile -a pi -a claude-code` from the root.

pi loads project skills once the project is trusted (`/trust`). For skills
shared across projects, see [coding agents](#coding-agents).

# mutt and friends

Make it possible to read mail locally and offline from the terminal (or
anything supporting Maildir). Open up the 'Keychain Access' app and add the
entries for IMAP and SMTP servers referenced in
[config/offlineimap/offlineimaprc](config/offlineimap/offlineimaprc) and
[config/msmtprc](config/msmtprc). IMAP entries have should have a 'where' of
`http://imap.domain.name`; SMTP entries should have a 'where' of
`smtp://smtp.domain.name`. See [Steve Losh's the Homely
Mutt](http://stevelosh.com/blog/2012/10/the-homely-mutt/), specifically the
section on [Retrieving
Passwords](http://stevelosh.com/blog/2012/10/the-homely-mutt/#retrieving-passwords)
for more information about setting this up.

The above description is kept as a reference for historical reasons but the
currenet set of configuration is using the [1Password
CLI](https://1password.com/downloads/command-line/) tool to retrieve passwords
from an "offlineimap" vault.

    # Install the tools for syncing, reading and sending email locally
    brew install lynx msmtp mutt isync offlineimap
    # Install the 1Password CLI
    brew cask install 1password-cli
    # Add the command line tool for searching the macOS contacts
    brew install keith/formulae/contacts-cli
    # Link dotfiles for these tools into the home directory
    ln -s ~/Documents/code/dotconfig/config/mutt ~/.mutt
    ln -s ~/Documents/code/dotconfig/config/offlineimap ~/.offlineimap
    ln -s ~/Documents/code/dotconfig/config/msmtprc ~/.msmtprc
    ln -s ~/Documents/code/dotconfig/config/offlineimap/offlineimaprc ~/.offlineimaprc
    ln -s ~/Documents/code/dotconfig/config/isync/mbsyncrc ~/.mbsyncrc
    # Link the cert bundle into the volume where maildirs are stored
    ln -s ~/Documents/code/dotconfig/certs/ca-bundle.crt /Volumes/Mail/ca-bundle.crt

## Certificate Authority

[certs/ca-bundle.crt](certs/ca-bundle.crt) comes from
[curl.haxx.se][cabundle] and can be used as a certificate authority
trust file. The bundle is linked from the [curl project][curl]. The certs
are extracted fromt he Mozilla CA bundle and converted to PEM using
[mk-ca-bundle.pl][mkbundle] from the curl repository.

[cabundle]: https://curl.haxx.se/docs/caextract.html
[curl]: http://curl.haxx.se/docs/caextract.html
[mkbundle]: https://github.com/bagder/curl/blob/master/lib/mk-ca-bundle.pl

# gpg

If `gpg-agent` isn't installed and running then signing commits can get to be
quite cumbersome, particularly during `git rebase` executions. The gpg setup
and config files are cribbed from [yoshuawuyts][yoshuawuyts-gpg].

    brew install gpg pinentry-mac
    mkdir ~/.gnupg
    cp config/gpg/gpg.conf config/gpg/gpg-agent.conf ~/.gnupg

[yoshuawuyts-gpg]: https://gist.github.com/yoshuawuyts/69f25b0384d41b46a126f9b42d1f9db2

# Link other dotfiles

    # Link dotfile for tmux into the home directory
    ln -s ~/Documents/code/dotconfig/config/tmux.conf ~/.tmux.conf
    # Link tmux plugins into the home directory
    ln -s ~/Documents/code/dotconfig/config/tmux ~/.tmux
    # Link dotfile for tig into the home directory
    ln -s ~/Documents/code/dotconfig/config/tigrc ~/.tigrc

# Get Applications from web

- [1Password](https://agilebits.com/downloads)
- [Visual Studio Code](https://code.visualstudio.com)
