# pi extensions

A local [pi](https://pi.dev) package with personal extensions. pi loads every
`.ts` file in `extensions/`, so a new extension only needs to be added there.

The examples below assume this repository is checked out at
`~/Documents/code/dotconfig`. Adjust the path if yours differs.

## Extensions

- `automode-router.ts` routes `@czottmann/pi-automode` classifier requests to
  a fast model from the session's own provider. Its header comment explains
  the settings it depends on.
- `lmstudio.ts` adds the `lmstudio` provider for LM Studio on
  `ncase.home.arpa:1234`, listing the models currently loaded there. Its
  header comment explains the host name and the request settings it relies
  on.
- `require-gpg-unlocked.ts` runs `../../hooks/require-gpg-unlocked.sh` before
  every bash tool call. See [`../hooks/README.md`](../hooks/README.md). If
  the script can't start or doesn't finish, every bash call is blocked until
  that's fixed.

## Keybindings

`keybindings.json` is pi's user keybindings file. It isn't part of the
package, so it's linked into place separately (see Setup). In fullscreen
mode it makes PgUp/PgDown scroll the transcript by half a page and moves
full-page scrolling to Shift+PgUp/PgDown. `/hotkeys` doesn't list these
transcript bindings (`tui.altScreen.*`), so check them by pressing the keys.

It also turns off model cycling, because Ctrl+P is the previous-pane key in
tmux and Rex. Use the model selector instead.

## Setup

Register the package once per machine:

```sh
pi install ~/Documents/code/dotconfig/config/agents/pi
```

This adds the package to `packages` in `~/.pi/agent/settings.json`. pi loads
it in place, so edits here take effect after `/reload` or in a new session.
Don't also symlink these files into `~/.pi/agent/extensions/`, or they load
twice.

To try an extension without adding it to the package, run
`pi -e ./path/to/extension.ts`.

Link the keybindings into pi's agent directory, then run `/reload`:

```sh
ln -s ~/Documents/code/dotconfig/config/agents/pi/keybindings.json \
  ~/.pi/agent/keybindings.json
```

## Type-checking

pi runs the TypeScript directly, so this is only for development:

```sh
npm ci
npm run check
```

The pi packages are pinned in `devDependencies` to the installed pi version,
so they provide the matching types. Update those pins when pi is upgraded.
They are also `peerDependencies` with `"*"`: pi supplies them at runtime, and
listing them in `dependencies` would load a second copy.
