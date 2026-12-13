# Source

Adapted from Theo Browne's [tstack](https://github.com/t3dotgg/tstack) as of
commit `1b7c50ecfdd8`, combining two upstream skills:

- [`full-stop/SKILL.md`](https://github.com/t3dotgg/tstack/blob/1b7c50ecfdd85154180fa0282a75a7f635ea451e/skills/full-stop/SKILL.md),
  which follows `full-send` with overrides;
- [`full-send/SKILL.md`](https://github.com/t3dotgg/tstack/blob/1b7c50ecfdd85154180fa0282a75a7f635ea451e/skills/full-send/SKILL.md),
  whose workflow `full-stop` relies on. Only `full-stop` is used here, so
  the parts of `full-send` it needs are folded into `SKILL.md` and
  `full-send` isn't kept. Upstream changes to `full-send` matter only where
  they touch those parts.

`agents/openai.yaml` is adapted from upstream's
[`full-stop/agents/openai.yaml`](https://github.com/t3dotgg/tstack/blob/1b7c50ecfdd85154180fa0282a75a7f635ea451e/skills/full-stop/agents/openai.yaml).

`SKILL.md` doesn't link to this file, so agents using the skill don't read
it.

## Intent

For work the user hands off and doesn't watch: take a change from where it
stands to proven, reviewed commits on a branch in a linked worktree, which
the user reviews and merges themselves.

## Changes to preserve

- **It ends at reviewed commits on a local branch, not a pull request ready
  to merge,** because review here doesn't go through GitHub pull requests.
  The agent never pushes.
- **It stops if it starts in the repository's main worktree,** so the user's
  checkout is never touched. In pi the session's folder can't change
  mid-run, so the user starts the session in a linked worktree; T3 Code
  threads can already run in one.
- **It reviews with `review-loop`** (adapted from upstream's `sol-loop`),
  then commits, checking each message with a child agent that follows pi's
  `commit-reviewer` profile.
- **It runs only in T3 Code and pi,** the harnesses that can delegate the
  review to another vendor's model.
- **It asks without a question tool,** which pi lacks: the agent asks, keeps
  going as far as it can, and finishes once the user replies.
- **It runs only when the user invokes it,** so "Full stop." written as
  emphasis can't start an unattended run.

## License

tstack is distributed under the MIT License, reproduced here as it requires:

```text
MIT License

Copyright (c) 2026 Theo Browne

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
