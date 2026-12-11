// A reporter for `node --test` that writes one JSON line per finished test:
// its full title (the titles of the groups around it, then its own, joined
// with " > "), its file, and whether it passed, failed, was skipped or was
// marked as still to do. gate.mjs reads these lines.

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
    })}\n`;
  }
}
