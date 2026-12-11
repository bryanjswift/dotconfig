// A reporter for `node --test` that writes one JSON line per finished test:
// its full title (the titles of the groups around it, then its own, joined
// with " > "), its file, and whether it passed, failed, was skipped or was
// marked as still to do. A failed test also carries why: the start of its
// error's message and the line of the test file it failed at, so that a
// failure can be told from its report alone. gate.mjs reads these lines.

// Without it a failure seen once, on a busy machine, leaves only a title.
function why(error) {
  const cause = error?.cause ?? error;
  if (cause === undefined || cause === null) return undefined;
  const message = String(cause.message ?? cause)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 5)
    .join(' ')
    .slice(0, 240);
  // The line in the test's own file, rather than in a helper it called.
  const frames = String(cause.stack ?? '')
    .split('\n')
    .filter((line) => line.includes('/test/'));
  const frame = /([\w.-]+\.(?:ts|mjs):\d+):\d+\)?$/.exec(
    frames.find((line) => /\.test\.ts:\d+/.test(line)) ?? frames[0] ?? '',
  );
  return frame ? `${message} (${frame[1]})` : message;
}

export default async function* reporter(source) {
  const open = new Map();
  for await (const event of source) {
    const data = event.data;
    if (event.type === 'test:start') {
      const titles = open.get(data.file) ?? [];
      titles.length = data.nesting;
      titles[data.nesting] = data.name;
      open.set(data.file, titles);
      continue;
    }
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    if (data.details?.type === 'suite' && event.type === 'test:pass') continue;
    const titles = (open.get(data.file) ?? []).slice(0, data.nesting);
    titles.push(data.name);
    yield `${JSON.stringify({
      title: titles.join(' > '),
      file: data.file,
      group: data.details?.type === 'suite',
      passed: event.type === 'test:pass',
      skipped: data.skip !== undefined && data.skip !== false,
      todo: data.todo !== undefined && data.todo !== false,
      why:
        event.type === 'test:fail' && data.details?.type !== 'suite'
          ? why(data.details?.error)
          : undefined,
    })}\n`;
  }
}
