# Testing

These rules apply in every language. A project's guidance adds where its
tests live and how to run them.

- Test pure functions and observable behaviour. Don't write tests that mostly
  mock out the database, S3 or other dependencies and assert the mocks were
  called. If the only way to test a change is through heavy mocking, test the
  pure logic that feeds into the change instead.
- Prefer the test framework's own assertions to custom assertion helpers.
- Make up test data: identifiers, names, emails (at `example.com`), tokens,
  secrets, and error text from other services. Never copy data from a
  deployed environment or a real person.
- **Starting test-first.** Before the first test of a new function, give it
  a failing stub with the intended signature. Give a new union case a failing
  branch. Red means the test builds, its imports resolve and it fails on an
  assertion or the stub. Replace every stub before finishing the change.
- **Checking the assertion.** See each test fail on its intended assertion
  when the behaviour breaks, then pass when it's right. If you've only seen
  the stub fail, or the test passed on its first run, temporarily break the
  behaviour to check the assertion, then restore the code and rerun the test.
  Pin anything that could hide the break, such as the time zone for code
  that reads local times.
- Take a run's result from the test command's own exit code and its count of
  tests that ran. Send long output to a file and read the file: a pipeline
  such as `test-command | tail` exits with its last command's code, so a failed
  run looks like a pass. A run whose filter matched no test passed nothing,
  so check how many tests executed.
