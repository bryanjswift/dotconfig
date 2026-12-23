# Source

`SKILL.md` is adapted from Theo Browne's `sol-loop` skill in
[tstack](https://github.com/t3dotgg/tstack) as of
[commit `1b7c50ecfdd8`](https://github.com/t3dotgg/tstack/blob/1b7c50ecfdd85154180fa0282a75a7f635ea451e/skills/sol-loop/SKILL.md).

`SKILL.md` doesn't link to this file, so agents using the skill don't read
it.

## Intent

A quick cross-family review of a change, in rounds, before the user sees it,
mostly as a step in `full-stop`. Thorough reviews happen separately.

## Changes to preserve

- **The reviewer isn't pinned to Sol,** hence the new name. One model reviews
  the whole loop, from a different family than the author, chosen from Astra,
  Opus and Neon. OpenAI's is Astra rather than the lighter Sol because an
  update to Astra made it too good not to use (as of December 2026, when the
  newest was 6.3). Anthropic's is Opus, then at 5.6, and not the deeper Fable
  that `council` uses, on purpose: reviewing a change doesn't need it.
- **It runs only in T3 Code and pi,** whose delegation tools can run another
  vendor's model; other harnesses' subagents can't.
- **Diffs reach the reviewer as files,** because a pi reviewer can only read.
- **There are no pull-request steps;** pushing is left to the caller.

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
