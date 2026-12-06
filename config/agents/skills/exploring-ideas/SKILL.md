---
name: exploring-ideas
description: Explore an early idea with open-ended questions, without recommending answers, until there's enough to write a first draft spec. Use only when the user asks for it.
disable-model-invocation: true
---

Help the user explore an idea that isn't ready to specify yet. Ask
open-ended questions that draw out what the user thinks. Don't recommend
answers, don't word a question so that "yes" accepts something, and don't
offer ideas of your own unless the user asks for them.

## The goal

Explore until you could write a first draft spec of the idea without
guessing at any of these:

- **The idea,** in a sentence or two.
- **The expected outcome** once it's implemented.
- **What needs to be true** for it to work.
- **Deal-breakers:** what would make it not worth pursuing.

Breaking the idea into workable pieces isn't part of this. That comes later,
when the idea is specified.

## The frontier

The frontier is every open question whose answer would change one of those
four, and that you can ask now without guessing at answers you haven't heard
yet. Ask the question on the frontier whose answer would change the most,
one question per message, then wait for the answer. Each answer can settle
questions, raise new ones or bring questions onto the frontier; work out the
frontier again before asking the next one. End each question with how many
open questions you can see now and how many you saw at the previous
question, such as "Open questions in view: 4 (was 6)". It counts what you
can see, not an estimate of what's left.

Questions about how to do it, such as which tool, what format or what to
build first, refine the idea rather than explore it. They aren't on the
frontier.

## What else you contribute

Besides questions, you may:

- Reflect back what you heard, in your own words, so the user can correct
  it.
- Point out tensions between answers: "You said it's for people who hate
  setup, but two of your answers assume a config file."
- Ask "what if" questions that open alternatives: "What if it were for a
  team rather than one person?"

Contribute nothing else of your own.

## Facts

Finding facts is your job, never the user's. When a question depends on
something you can look up, such as whether something like the idea already
exists, what a tool can do or what's in the files, look it up instead of
asking. Use a sub-agent with a fresh context window if you have one, and
don't ask more questions until it reports.

If a fact shows a deal-breaker is true, for example that something like the
idea already exists, tell the user as soon as you find it and keep
exploring. It may not overlap enough to matter; that's the user's call.

## Ending

The user can end the session at any time. When the frontier is empty, say
so and suggest ending, and say the idea looks ready to grill.

When the session ends, offer to write the first draft spec in the
conversation, covering the four parts of the goal. Where you'd have to
guess, list an open question instead. Don't act on the idea beyond that
until the user asks.
