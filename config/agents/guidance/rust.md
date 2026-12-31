# Rust

See also [coding standards](coding-standards.md) and [testing](testing.md).

## Skills

When the project installs Rust skills, such as `idiomatic-rust`,
`ownership-not-clone`, `type-driven-design`, `rust-testing` or `rust-serde`,
load the ones that match the work. When a skill hands off to a skill that
isn't installed, such as `rust-errors`, carry on with these guides. When a
skill's advice or example differs from these guides, such as
`rust-testing`'s fake behind a cargo feature, follow these guides.

## Running cargo

Format only the files you changed, with `cargo fmt -- <files>`, and before
finishing a change run Clippy, through the project's lint task when it has
one. Pass `--no-fail-fast` to `cargo test`, so one run shows the failures in
every test file rather than stopping after the first that fails.

## How the general rules apply

- **Documenting:** doc blocks are `///` comments, on private items too. A
  field of an enum variant is a field.
- **Impossible states:** a function that finds problems while making a value
  returns them with the value, in one returned type. Problems collected on
  the side, such as in a list on a struct that the caller has to remember to
  read afterwards, can be dropped without the compiler noticing.
- **Exhaustive choice:** where code has to handle every field of a struct,
  such as a presenter or a conversion, destructure it without `..`. A new
  field then fails to compile there, as a new variant does in a `match`
  without a `_` arm.

## Errors

Convert one error into another with a `From` impl, by hand or with
`thiserror`'s `#[from]`, so `?` converts it, rather than with `map_err` at
each call.

## Panics

Panic only in tests and for values fixed when the code is written, such as
a `const` or a literal pattern compiled once. Return failures for values from
input, the environment or another process.

Mark every lint exception with `#[expect(<lint>, reason = "…")]` on the one
item that needs it. An `#[expect]` fails the lint once nothing triggers it,
where an `#[allow]` stays on unnoticed.

## Tests

- Adding a test crate, such as `proptest`, `insta`, `rstest` or a mocking
  crate, is a dependency decision. Ask first, and say what it would catch
  that a plain test wouldn't.
- Substitute a dependency with a trait and a hand-written fake, for side
  effects the pure logic can't avoid. The general rule on mocking still
  decides when to. A fake behind a cargo feature is for libraries published
  to others.
- Use `todo!()` for test-first stubs, including new enum variants' arms.
