import assert from 'node:assert/strict';
import {test} from 'node:test';
import {evaluateCall, type PathContext} from '../src/evaluate-call.ts';
import type {ConstructKind} from '../src/split-call.ts';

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
  assert.deepEqual(
    evaluateCall({name: 'read', input: {path: 'old/gone'}, cwd: CWD}, paths),
    ORDINARY_READ,
  );
});

test('only pi tools collapse parent steps before resolving links', () => {
  const paths: PathContext = {
    ...PATHS,
    resolve(path) {
      if (path === '/work/project/token') {
        return {type: 'resolved', path};
      } else if (path === '/work/project/link/../token') {
        return {type: 'resolved', path: '/home/reader/.aws/token'};
      } else {
        return {type: 'unavailable', reason: 'resolution-failed'};
      }
    },
  };
  const call = {name: 'read', input: {path: 'link/../token'}, cwd: CWD};
  assert.deepEqual(evaluateCall(call, paths), ORDINARY_READ);
  for (const command of ['cat link/../token', 'wc < link/../token']) {
    assert.deepEqual(bash(command, paths), {
      decision: SENSITIVE_READ,
      gaps: [],
    });
  }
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

test('an unreadable grep root cannot hide an explicit sensitive selector', () => {
  const input = {pattern: 'url', path: 3, glob: '.env*'};
  assert.deepEqual(evaluateCall({name: 'grep', input, cwd: CWD}, PATHS), {
    decision: SENSITIVE_READ,
    gaps: [{type: 'context', reason: 'missing-input'}],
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

test('empty and comment-only Bash needs no rule coverage or path context', () => {
  for (const command of ['', ' \t\n', '# cat .env', '  # pwd\n\t# $(env)\n']) {
    const call = {name: 'bash', input: {command}};
    assert.deepEqual(evaluateCall(call, PATHS), {
      decision: {outcome: 'allow', rule: 'S4.1'},
      gaps: [],
    });
  }
  assert.deepEqual(bash('# notes\ncat .env').decision, SENSITIVE_READ);
  assert.deepEqual(bash('# notes\n[[ -r file ]]').gaps, [
    {type: 'coverage', reason: 'double-bracket'},
  ]);
  assert.deepEqual(bash('# notes\npwd |').decision, {
    outcome: 'prompt',
    rule: 'S6.2',
    concern: 'unanalyzable',
  });
});

const ALLOWED_BASH = {decision: {outcome: 'allow', rule: 'S7.1'}, gaps: []};

test('literal chains check only file operands, including the implicit ls directory', () => {
  const files = new Set([
    '/work/project/README.md',
    '/tmp/two words',
    '/work/project/.',
    '/work/project/-notes',
  ]);
  const paths: PathContext = {
    ...PATHS,
    resolve: (path) =>
      files.has(path)
        ? {type: 'resolved', path}
        : {type: 'unavailable', reason: 'resolution-failed'},
  };
  for (const command of [
    'cat README.md | wc -l',
    'pwd && ls -la || cat -- -notes',
    `head -n 3 '/tmp/two words' |& tail -c 4; wc -w README.md`,
    'pwd -P\ncat - | tail -n+2',
  ]) {
    assert.deepEqual(bash(command, paths), ALLOWED_BASH, command);
  }
  const withoutCwd = (command: string) =>
    evaluateCall({name: 'bash', input: {command}}, paths);
  assert.deepEqual(withoutCwd('pwd | wc -l'), ALLOWED_BASH);
  assert.deepEqual(withoutCwd('ls -l').gaps, [
    {type: 'context', reason: 'missing-cwd'},
  ]);
});

test('Appendix F sources prompt even when only a count would be printed', () => {
  for (const source of [
    'env',
    'printenv',
    'printenv EXAMPLE',
    'export -p',
    'declare -p',
    'declare -px',
    'set',
    'security find-generic-password -s example',
    'security find-internet-password',
  ]) {
    assert.deepEqual(
      bash(`${source} | wc -l`),
      {
        decision: {outcome: 'prompt', rule: 'S7.5', concern: 'sensitive_data'},
        gaps: [],
      },
      source,
    );
  }
  for (const command of [
    'set -e',
    'declare name',
    'export name',
    'security help',
    'env MODE=test pwd',
  ]) {
    assert.deepEqual(
      bash(command).gaps,
      [{type: 'coverage', reason: 'command'}],
      command,
    );
  }
});

test('each literal Bash read checks paths, expanding only a bare home prefix', () => {
  for (const command of [
    'ls ~/.ssh',
    'head -n 2 ~/.aws/credentials',
    'cat .env | wc -l',
    `tail 'ordinary file' '.env.local'`,
    'wc -l -- /tmp/.env',
  ]) {
    assert.deepEqual(
      bash(command),
      {decision: SENSITIVE_READ, gaps: []},
      command,
    );
  }
  assert.deepEqual(bash(`ls '~/.ssh'`), ALLOWED_BASH);
  assert.deepEqual(bash('cat ~/notes'), ALLOWED_BASH);
  const call = {name: 'bash', input: {command: 'ls'}, cwd: '/home/reader/.ssh'};
  assert.deepEqual(evaluateCall(call, PATHS).decision, SENSITIVE_READ);
});

test('a home-relative literal suffix uses the quote-removed path', () => {
  const files = new Set([
    '/home/reader/.ssh/id_rsa',
    '/home/reader/My Documents/notes',
  ]);
  const paths: PathContext = {
    ...PATHS,
    resolve: (path) =>
      files.has(path)
        ? {type: 'resolved', path}
        : {type: 'unavailable', reason: 'resolution-failed'},
  };
  assert.deepEqual(bash('cat ~/.ssh/"id_rsa"', paths), {
    decision: SENSITIVE_READ,
    gaps: [],
  });
  assert.deepEqual(bash('cat ~/My\\ Documents/notes', paths), ALLOWED_BASH);
  assert.deepEqual(bash('cat ~/.ssh/"$key"', paths).gaps, [
    {type: 'coverage', reason: 'syntax'},
  ]);
});

for (const [command, reason] of [
  ['cat "$(cat .env)"', 'command-substitution'],
  ['cat <(cat .env)', 'process-substitution'],
]) {
  test(`${reason} retains both coverage gaps when a nested read wins`, () => {
    assert.deepEqual(bash(command), {
      decision: SENSITIVE_READ,
      gaps: [
        {type: 'coverage', reason},
        {type: 'coverage', reason: 'syntax'},
      ],
    });
  });
}

test('valid unhandled syntax is a coverage gap, not a parser failure or an allowance', () => {
  for (const [command, reason] of [
    ['[[ -r .env ]] && pwd', 'double-bracket'],
    ['(( 1 ))', 'double-paren'],
    ['{ pwd; }', 'group'],
    ['(pwd)', 'subshell'],
    ['pwd &', 'background'],
    ['time pwd', 'time'],
    ['! pwd', 'negation'],
    ['coproc pwd', 'coproc'],
    ['cat "$(pwd)"', 'command-substitution'],
    ['cat <(pwd)', 'process-substitution'],
    ['git status', 'git'],
    ['command pwd', 'command'],
    ['bash -c pwd', 'command'],
    ['cat "$file"', 'syntax'],
    ['wc --files0-from=list', 'option'],
  ]) {
    const result = bash(command);
    assert.deepEqual(
      result.decision,
      {outcome: 'prompt', gap: {type: 'coverage', reason}},
      command,
    );
  }
  assert.deepEqual(bash('pwd |'), {
    decision: {outcome: 'prompt', rule: 'S6.2', concern: 'unanalyzable'},
    gaps: [],
  });
  const write = {name: 'write', input: {path: '.env'}};
  assert.deepEqual(evaluateCall(write, PATHS).gaps, [
    {type: 'coverage', reason: 'tool'},
  ]);
});

test('input files are reads and numeric duplicates need no path context', () => {
  const sensitive = {decision: SENSITIVE_READ, gaps: []};
  for (const [command, expected] of [
    ['wc -l < README.md', ALLOWED_BASH],
    ['cat 3< README.md 0<&3 2>&1', ALLOWED_BASH],
    ['wc -l < .env', sensitive],
    ['cat .env 2>&1', sensitive],
    ['cat < .env < ordinary', sensitive],
    ['cat 3< ordinary 4< .env', sensitive],
  ] as const) {
    assert.deepEqual(bash(command), expected, command);
  }
  const call = {name: 'bash', input: {command: 'cat 2>&1 <&0'}};
  assert.deepEqual(evaluateCall(call, PATHS), ALLOWED_BASH);
});

for (const [cwd, reason] of [
  [CWD, 'symlink-loop'],
  [undefined, 'missing-cwd'],
] as const) {
  test(`literal input redirection retains ${reason}`, () => {
    const call = {name: 'bash', input: {command: 'wc -l < notes'}, cwd};
    const result = evaluateCall(call, {
      ...PATHS,
      resolve: () => ({type: 'unavailable', reason: 'symlink-loop'}),
    });
    const gap = {type: 'context', reason};
    assert.deepEqual(result, {decision: {outcome: 'prompt', gap}, gaps: [gap]});
  });
}

test('unsupported redirects are separate gaps, not reads of output paths', () => {
  const gap = {type: 'coverage', reason: 'redirection'};
  for (const command of [
    'cat output.txt > .env',
    'pwd >> .env',
    'pwd &> .env',
    'pwd >& .env',
    'cat <> file',
    'cat <<< .env',
    'cat <<END\n.env\nEND',
    'cat 2>&-',
    'cat 2>&1-',
    'cat {fd}>&1',
  ]) {
    assert.deepEqual(
      bash(command),
      {decision: {outcome: 'prompt', gap}, gaps: [gap]},
      command,
    );
  }
  assert.deepEqual(bash('cat .env > output.txt'), {
    decision: SENSITIVE_READ,
    gaps: [gap],
  });
  assert.deepEqual(bash('git status > out < .env 2> err'), {
    decision: SENSITIVE_READ,
    gaps: [{type: 'coverage', reason: 'git'}, gap, gap],
  });
});

const REDIRECTED = {
  group: '{ pwd; }',
  subshell: '(pwd)',
  loop: 'for i in once; do pwd; done',
  if: 'if pwd; then pwd; fi',
  case: 'case a in a) pwd;; esac',
  function: 'f() { pwd; }',
  'double-bracket': '[[ -r notes ]]',
  'double-paren': '(( 1 ))',
} satisfies Record<ConstructKind, string>;

for (const [kind, source] of Object.entries(REDIRECTED)) {
  test(`${kind}: a sensitive redirect outranks missing coverage`, () => {
    const result = bash(`${source} 3< ordinary < .env`);
    assert.deepEqual(result.decision, SENSITIVE_READ);
    assert.ok(result.gaps.some((gap) => gap.reason === kind));
  });
}

test('nested commands and redirects contribute once even under unsupported syntax', () => {
  const result = bash('{ (git status; wc < .env) > out; } < notes');
  assert.deepEqual(result.decision, SENSITIVE_READ);
  assert.deepEqual(result.gaps.map((gap) => gap.reason).sort(), [
    'git',
    'group',
    'redirection',
    'subshell',
  ]);
  assert.deepEqual(bash('{ (pwd) < .env; } > out').decision, SENSITIVE_READ);
  assert.deepEqual(bash('(cat .env) < notes').decision, SENSITIVE_READ);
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
