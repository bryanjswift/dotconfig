import assert from 'node:assert/strict';
import {test} from 'node:test';
import {evaluateCall, type PathContext} from '../src/evaluate-call.ts';

const CWD = '/work/project';
const PATHS: PathContext = {
  home: '/home/reader',
  resolve: (path) => ({type: 'resolved', path}),
};

/** A made-up recorded Bash request with a known working directory. */
function bash(command: string, paths = PATHS) {
  return evaluateCall({name: 'bash', input: {command}, cwd: CWD}, paths);
}

const ORDINARY_READ = {decision: {outcome: 'allow', rule: 'S7.7'}, gaps: []};

test('ordinary reads anywhere and filename discovery are allowed', () => {
  for (const [name, input] of [
    ['read', {path: '/outside/notes'}],
    ['read', {path: '~/.ssh-backup/id'}],
    ['ls', {}],
    ['grep', {pattern: '.env'}],
    ['grep', {pattern: '.env', glob: '*.ts'}],
    ['find', {pattern: '.env'}],
    ['find', {pattern: '**/.env*', path: '/outside'}],
  ] as const) {
    assert.deepEqual(
      evaluateCall({name, input, cwd: CWD}, PATHS),
      ORDINARY_READ,
      name,
    );
  }
});

const SENSITIVE_READ = {
  outcome: 'prompt',
  rule: 'S7.7',
  concern: 'sensitive_data',
};

test('Appendix C checks the named path even when a link leads elsewhere', () => {
  const paths: PathContext = {
    ...PATHS,
    resolve: () => ({type: 'resolved', path: '/ordinary'}),
  };
  for (const path of [
    '~/.ssh/key',
    '~/.aws/credentials',
    '~/.gnupg',
    '~/.kube/config',
    '/home/reader/.config/gh/hosts.yml',
    '~/.netrc',
    '~/.npmrc',
    '~/Library/Keychains/login',
    '~/.pi/agent/auth.json',
    'file:///home/reader/.pi/agent/models-store.json',
    '/other/.env.production',
    '.env',
  ]) {
    assert.deepEqual(
      evaluateCall({name: 'read', input: {path}, cwd: CWD}, paths),
      {decision: SENSITIVE_READ, gaps: []},
      path,
    );
  }
});

test('a linked home protects both its named and resolved sensitive paths', () => {
  const paths: PathContext = {
    ...PATHS,
    resolve(path) {
      if (path === '/home/reader') {
        return {type: 'resolved', path: '/volume/reader'};
      } else if (path === '/work/project/notes') {
        return {type: 'resolved', path: '/volume/reader/.ssh/key'};
      } else {
        return {type: 'resolved', path: '/ordinary'};
      }
    },
  };
  for (const path of ['notes', '~/.ssh/key']) {
    assert.deepEqual(
      evaluateCall({name: 'read', input: {path}, cwd: CWD}, paths),
      {decision: SENSITIVE_READ, gaps: []},
      path,
    );
  }
});

test('an unknown resolved home matters only for a possible home match', () => {
  const paths: PathContext = {
    ...PATHS,
    resolve: (path) =>
      path === '/home/reader'
        ? {type: 'unavailable', reason: 'permission-denied'}
        : {type: 'resolved', path},
  };
  const gap = {type: 'context', reason: 'permission-denied'};
  for (const path of ['/volume/user/.ssh/key', '/volume/user/.npmrc']) {
    assert.deepEqual(evaluateCall({name: 'read', input: {path}}, paths), {
      decision: {outcome: 'prompt', gap},
      gaps: [gap],
    });
  }
  const read = {name: 'read', input: {path: '/volume/user/notes'}};
  assert.deepEqual(evaluateCall(read, paths), ORDINARY_READ);
});

test('the supplied destination includes intermediate links and missing suffixes', () => {
  const destinations = new Map([
    ['/work/project/link/notes', '/home/reader/.ssh/notes'],
    ['/work/project/config', '/outside/.env.local'],
    ['/work/project/old/gone', '/archive/gone'],
    ['/work/project/link/../token', '/home/reader/.aws/token'],
  ]);
  const paths: PathContext = {
    ...PATHS,
    resolve(path) {
      const destination = destinations.get(path);
      return destination
        ? {type: 'resolved', path: destination}
        : {type: 'unavailable', reason: 'resolution-failed'};
    },
  };
  for (const path of ['link/notes', 'config']) {
    assert.deepEqual(
      evaluateCall({name: 'read', input: {path}, cwd: CWD}, paths),
      {decision: SENSITIVE_READ, gaps: []},
    );
  }
  assert.deepEqual(bash('cat link/../token', paths), {
    decision: SENSITIVE_READ,
    gaps: [],
  });
  assert.deepEqual(
    evaluateCall({name: 'read', input: {path: 'old/gone'}, cwd: CWD}, paths),
    ORDINARY_READ,
  );
});

test('missing context prompts only when needed and survives a sensitive prompt', () => {
  for (const [call, reason] of [
    [{input: {}}, 'missing-name'],
    [{name: 'ls', cwd: CWD}, 'missing-input'],
    [{name: 'read', input: {}}, 'missing-input'],
    [{name: 'grep', input: {pattern: 'text', path: 3}}, 'missing-input'],
    [{name: 'bash', input: {}}, 'missing-input'],
    [{name: 'ls', input: {}}, 'missing-cwd'],
    [{name: 'read', input: {path: 'notes'}}, 'missing-cwd'],
  ] as const) {
    const gap = {type: 'context', reason};
    assert.deepEqual(evaluateCall(call, PATHS), {
      decision: {outcome: 'prompt', gap},
      gaps: [gap],
    });
  }
  assert.deepEqual(
    evaluateCall({name: 'read', input: {path: '/outside/file'}}, PATHS),
    ORDINARY_READ,
  );
  assert.deepEqual(evaluateCall({name: 'read', input: {path: '.env'}}, PATHS), {
    decision: SENSITIVE_READ,
    gaps: [{type: 'context', reason: 'missing-cwd'}],
  });
  const paths: PathContext = {
    ...PATHS,
    resolve: (path) => ({
      type: 'unavailable',
      reason: path.endsWith('.env') ? 'symlink-loop' : 'permission-denied',
    }),
  };
  const denied = {type: 'context', reason: 'permission-denied'};
  assert.deepEqual(bash('cat notes', paths), {
    decision: {outcome: 'prompt', gap: denied},
    gaps: [denied],
  });
  assert.deepEqual(bash('cat notes .env | git status', paths), {
    decision: SENSITIVE_READ,
    gaps: [
      denied,
      {type: 'context', reason: 'symlink-loop'},
      {type: 'coverage', reason: 'git'},
    ],
  });
});

test('a known unsupported tool lacks coverage even without its input', () => {
  const gap = {type: 'context', reason: 'missing-input'};
  assert.deepEqual(evaluateCall({name: 'write'}, PATHS), {
    decision: {outcome: 'prompt', gap},
    gaps: [gap, {type: 'coverage', reason: 'tool'}],
  });
});

test('grep file selectors and explicit search roots can name sensitive sources', () => {
  for (const [name, input] of [
    ['grep', {pattern: 'url', glob: '.env*'}],
    ['grep', {pattern: 'url', glob: '**/.env.local'}],
    ['grep', {pattern: 'url', glob: 'config/{.env*,*.txt}'}],
    ['grep', {pattern: 'url', path: '~', glob: '.ssh/*'}],
    ['grep', {pattern: 'url', path: '~/.kube'}],
    ['find', {pattern: '*', path: '~/.aws'}],
    ['ls', {path: '~/.ssh'}],
  ] as const) {
    assert.deepEqual(
      evaluateCall({name, input, cwd: CWD}, PATHS),
      {decision: SENSITIVE_READ, gaps: []},
      name,
    );
  }
  assert.deepEqual(
    evaluateCall(
      {name: 'grep', input: {pattern: '.env', glob: '!**/.env*'}, cwd: CWD},
      PATHS,
    ),
    ORDINARY_READ,
  );
  assert.deepEqual(
    evaluateCall({name: 'grep', input: {pattern: 'url', glob: '.env*'}}, PATHS),
    {
      decision: SENSITIVE_READ,
      gaps: [{type: 'context', reason: 'missing-cwd'}],
    },
  );
});

test('an assignment prefix adds a coverage gap to an allowed command', () => {
  const gap = {type: 'coverage', reason: 'syntax'};
  assert.deepEqual(bash('x=1 cat'), {
    decision: {outcome: 'prompt', gap},
    gaps: [gap],
  });
});

test('a sensitive read decides the call without hiding missing Git coverage', () => {
  assert.deepEqual(bash('cat .env | git status'), {
    decision: SENSITIVE_READ,
    gaps: [{type: 'coverage', reason: 'git'}],
  });
});
