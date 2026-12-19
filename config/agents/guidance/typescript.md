# TypeScript

See also [coding standards](coding-standards.md) and [testing](testing.md).

## Type assertions

Don't use type assertions (`as SomeType`, `as unknown as SomeType`) or `any`.
`as const` is fine when it does something a type declaration or `satisfies`
constraint does not. Instead:

- narrow with `typeof`, `instanceof` or `in`;
- write a type guard (`value is SomeType`);
- restructure the code so TypeScript can infer the type.

For example, to read an optional property from a value typed as `{}`:

```ts
const description =
  'description' in schema && typeof schema.description === 'string'
    ? schema.description
    : undefined;
```

Tests may use type assertions to avoid building more of a value than the test
needs, such as a partial fixture.

## Choosing between cases

Give every `switch` over a union a `default`, which says whether the `switch`
is meant to handle every member. When it handles every member, its `default`
passes the value to an `assertNever` function, so a member left unhandled
fails the type check at the `default`, and the error names it:

```ts
switch (action.type) {
  case 'signed-out':
    return signedOut(current);
  // …every other member
  default:
    return assertNever(action);
}
```

Returning from every `case` isn't enough: it catches a missing member only
when `noImplicitReturns` is on, and catches nothing in a `switch` that doesn't
return. When the `switch` handles only some members, its `default` does what's
intended for the rest, such as `default: return state`, with a comment when
the reason isn't obvious.

## Returning a union

Write a union's members inline at each `return`, such as
`return {status: 'api-error', error}`, rather than through small helpers
such as `apiError(error)`. Every shape the function can return is then
visible where the function is read.

## Type tests

Every `@ts-expect-error` says what it rejects and why, so a reader can tell
the error is the one intended:

```ts
// @ts-expect-error: `client.guest` is read-only; the client decides who the
// guest is
client.guest = {type: 'anonymous', status: 'checked'};
```

## Names

Name fixed module-level values (numbers, strings, regular expressions) in
SCREAMING_SNAKE_CASE: `WEEK_MS`, `CONFIG_FILE`. Functions are camelCase, even
when declared with `const`.

Read a camelCase name back as words to check it can't split another way, as
`workOutStanding` reads as "work outstanding".

## Documenting functions and types

A union's discriminant field, such as `type` or `_tag`, can go without a doc
block, since the union's documentation should says what each case represents.

## Errors

Catch only the errors you mean to handle, such as
`error instanceof YAMLParseError`, and re-throw the rest.

Name a caught value `reason`, typed `unknown`, in `catch (reason)` and in
parameters that receive one. Anything can be thrown, and `error` reads as
an `Error` instance. Narrow with `instanceof Error` before reading `.name`
or `.message`.

## Tests

A test-first stub throws, such as `throw new Error('Not implemented')`, and
so does a new union member's case.

## Lint rules

Where the project's linter can enforce one of these rules but doesn't, suggest
turning it on.
