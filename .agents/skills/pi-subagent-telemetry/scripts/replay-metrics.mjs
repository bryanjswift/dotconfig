#!/usr/bin/env node
// Checks that a change to subagent-telemetry or its shared code leaves
// what it sends, and when it sends it, unchanged.
//
// It loads the extension from a git revision (--baseline, default HEAD) and
// from the working tree, each through pi's own extension loader, plays the
// same fixed sequence of events through both, and compares what a receiver on
// 127.0.0.1 got, for a list of settings cases (--list shows them). Nothing
// needs a model, the network, pi or agento11y:
//
// - Each run is a separate worker process that the driver starts with an
//   empty environment, an empty XDG_CONFIG_HOME and HOME inside the run's
//   temporary folder, and made-up settings, so no real settings, config.env
//   or token is read and nothing leaves the machine. A worker started any
//   other way (`--worker` is the driver's, not an entry point) refuses to
//   run unless HOME and XDG_CONFIG_HOME are inside its work folder and the
//   environment holds no variable whose name starts with AGENTO11Y_, SIGIL_
//   or OTEL_. The `agento11y` the local-mode cases call is a stub script that
//   prints a made-up status.
// - Date.now is faked, so durations are exact however busy the machine is.
// - The output is each request's path, headers and decoded metrics, in
//   order, tagged with the step that was running when it arrived, plus the
//   stub's calls and the long timers (export interval and timeout) that
//   were started. Timestamps are replaced by a placeholder (a timestamp that
//   goes missing still shows) and each service.instance.id by a number in
//   order of appearance. A body that isn't JSON can't be normalised, so the
//   case is inconclusive (its length and SHA-256 are printed). Nothing in the
//   output names the user, the machine or a folder, judged by a fixed list
//   of words (the home folder, the user and machine names, the temporary
//   and repository folders); the script stops if it finds one. The driver
//   also prints the --baseline argument as given.
// - Each case says whether it should send. A case where the baseline doesn't
//   (nothing reaches receiver A, or anything reaches the decoy receiver B) is
//   inconclusive, so a harness fault that stops both trees sending can't print
//   PASS. So are a baseline whose scenario failed or whose extension didn't
//   load.
// - What the check compares is what the explicit flushes (at each child run's
//   end), one call of the export interval's own callback, and the shutdown
//   send, and which timers the pipeline registers with what delay. The
//   interval itself never runs on its own: the callback is called by the
//   check, at a step of its own, and the real 15 s timer never fires.
// - When --baseline has the same subagent-telemetry and shared packages as
//   the working tree (the default HEAD on a clean checkout), there is nothing
//   to compare, so the script exits 2 instead of printing PASS.
//
// It loads pi's loader by path (dist/core/extensions/loader.js in the
// @earendil-works/pi-coding-agent that config/pi resolves), which pi doesn't
// export. When pi moves it, the script says so and exits 2.
//
// Usage: node replay-metrics.mjs [--baseline <rev>] [--case <name>]... [--list]
//        [--print]  (also prints what the working tree sent, for each case)
// Exit: 0 no differences, 1 differences, 2 inconclusive.

import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import {findPackageJSON} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import zlib from 'node:zlib';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '../../../..');
const EXTENSION = 'packages/subagent-telemetry';
const SHARED = 'packages/shared';
const CHILD_EXTENSION = 'dotconfig-subagent-telemetry';
const PI_CODING_AGENT = '@earendil-works/pi-coding-agent';
/** pi's core modules, relative to its package folder. */
const LOADER = 'dist/core';
const INCONCLUSIVE = 2;

// ── Cases ───────────────────────────────────────────────────────────────────
//
// `env` is set on top of an empty environment. {A} and {B} stand for the ports
// of two receivers (B should only ever get requests when a case expects the
// settings to point there), {STUB} for the stub agento11y and {SCRATCH} for
// the run's temporary folder. `xdg` and `home` are files to write under
// XDG_CONFIG_HOME and HOME. `stub` is the JSON the stub prints. `sends: false`
// says the case's settings mean nothing is exported; otherwise receiver A must
// get at least `minRequests` (default 1) requests, and B none.

const A = 'http://127.0.0.1:{A}';
const B = 'http://127.0.0.1:{B}';
const cloud = {
  AGENTO11Y_ENDPOINT: A,
  AGENTO11Y_OTEL_EXPORTER_OTLP_ENDPOINT: `${A}/otlp`,
  AGENTO11Y_AUTH_TENANT_ID: 'tenant-1',
  AGENTO11Y_AUTH_TOKEN: 'token-1',
};

const CASES = [
  {
    name: 'cloud',
    env: {
      ...cloud,
      AGENTO11Y_OTEL_EXPORTER_OTLP_ENDPOINT: `${A}/otlp/`,
      AGENTO11Y_TAGS: 'team=platform,empty=,env=test',
      AGENTO11Y_AUTO_CODING_AGENT_TAGS: 'true',
      AGENTO11Y_USER_ID: 'user-1',
      AGENTO11Y_AGENT_NAME: 'pi-test',
      AGENTO11Y_AGENT_VERSION: '9.9.9',
    },
  },
  {
    name: 'cloud-defaults',
    env: {
      AGENTO11Y_ENDPOINT: A,
      AGENTO11Y_OTEL_EXPORTER_OTLP_ENDPOINT: `${A}/otlp`,
      AGENTO11Y_AUTH_TENANT_ID: 'tenant-1',
      AGENTO11Y_OTEL_AUTH_TOKEN: 'otel-token-1',
    },
  },
  {
    name: 'cloud-plain-otlp-endpoint',
    env: {
      AGENTO11Y_ENDPOINT: A,
      OTEL_EXPORTER_OTLP_ENDPOINT: `${A}/plain`,
      AGENTO11Y_AUTH_TENANT_ID: 'tenant-1',
      AGENTO11Y_AUTH_TOKEN: 'token-1',
    },
  },
  {
    name: 'cloud-own-headers',
    env: {
      ...cloud,
      OTEL_EXPORTER_OTLP_HEADERS:
        'Authorization=Bearer abc, x-scope=one,bad,=x',
    },
  },
  {
    name: 'cloud-extra-headers',
    env: {...cloud, OTEL_EXPORTER_OTLP_HEADERS: 'x-scope=two'},
  },
  {
    name: 'sigil-names',
    env: {
      SIGIL_ENDPOINT: A,
      SIGIL_OTEL_EXPORTER_OTLP_ENDPOINT: `${A}/otlp`,
      SIGIL_AUTH_TENANT_ID: 'sigil-tenant',
      SIGIL_AUTH_TOKEN: 'sigil-token',
      SIGIL_TAGS: 'a=b',
      SIGIL_AUTO_CODING_AGENT_TAGS: '1',
      SIGIL_AUTO_CODING_AGENT_TAGS_NAMES: 'repo, user',
      SIGIL_USER_ID: 'sigil-user',
      SIGIL_AGENT_NAME: 'sigil-agent',
    },
  },
  {
    name: 'agento11y-over-sigil',
    env: {
      ...cloud,
      AGENTO11Y_AUTH_TENANT_ID: 'agento-tenant',
      SIGIL_AUTH_TENANT_ID: 'sigil-tenant',
      SIGIL_AUTH_TOKEN: 'sigil-token',
    },
  },
  {
    name: 'configenv-only',
    env: {},
    xdg: {
      'agento11y/config.env': [
        '# a comment',
        `export AGENTO11Y_ENDPOINT="${A}"`,
        `AGENTO11Y_OTEL_EXPORTER_OTLP_ENDPOINT='${A}/file'`,
        'AGENTO11Y_AUTH_TENANT_ID=file-tenant',
        'AGENTO11Y_AUTH_TOKEN = file-token',
        'AGENTO11Y_TAGS=team=files',
        'no-equals-here',
        '',
      ].join('\n'),
    },
  },
  {
    name: 'env-over-configenv',
    env: {
      AGENTO11Y_ENDPOINT: A,
      AGENTO11Y_OTEL_EXPORTER_OTLP_ENDPOINT: `${A}/env`,
      AGENTO11Y_AUTH_TENANT_ID: 'env-tenant',
      AGENTO11Y_AUTH_TOKEN: '',
      AGENTO11Y_TAGS: 'from=env',
    },
    xdg: {
      'agento11y/config.env': [
        `AGENTO11Y_ENDPOINT=${B}`,
        `AGENTO11Y_OTEL_EXPORTER_OTLP_ENDPOINT=${B}/file`,
        'AGENTO11Y_AUTH_TENANT_ID=file-tenant',
        'AGENTO11Y_AUTH_TOKEN=file-token',
        'AGENTO11Y_TAGS=from=file',
        '',
      ].join('\n'),
    },
  },
  {
    name: 'agento11y-file-over-sigil-env',
    env: {
      AGENTO11Y_ENDPOINT: A,
      AGENTO11Y_OTEL_EXPORTER_OTLP_ENDPOINT: `${A}/otlp`,
      AGENTO11Y_AUTH_TOKEN: 'token-1',
      SIGIL_AUTH_TENANT_ID: 'sigil-env-tenant',
    },
    xdg: {
      'agento11y/config.env': 'AGENTO11Y_AUTH_TENANT_ID=file-tenant\n',
    },
  },
  {
    name: 'sigil-configenv-only',
    env: {},
    xdg: {
      'sigil/config.env': [
        `SIGIL_ENDPOINT=${A}`,
        `SIGIL_OTEL_EXPORTER_OTLP_ENDPOINT=${A}/sigil`,
        'SIGIL_AUTH_TENANT_ID=sigil-file-tenant',
        'SIGIL_AUTH_TOKEN=sigil-file-token',
        '',
      ].join('\n'),
    },
  },
  {
    name: 'agento11y-configenv-hides-sigil',
    env: {},
    xdg: {
      'agento11y/config.env': [
        `AGENTO11Y_ENDPOINT=${A}`,
        `AGENTO11Y_OTEL_EXPORTER_OTLP_ENDPOINT=${A}/agento11y`,
        '',
      ].join('\n'),
      'sigil/config.env': [
        `SIGIL_ENDPOINT=${B}`,
        `SIGIL_OTEL_EXPORTER_OTLP_ENDPOINT=${B}/sigil`,
        'SIGIL_AUTH_TENANT_ID=sigil-file-tenant',
        '',
      ].join('\n'),
    },
  },
  {
    name: 'relative-xdg-uses-home',
    env: {XDG_CONFIG_HOME: 'relative'},
    home: {
      '.config/agento11y/config.env': [
        `AGENTO11Y_ENDPOINT=${A}`,
        `AGENTO11Y_OTEL_EXPORTER_OTLP_ENDPOINT=${A}/home`,
        '',
      ].join('\n'),
    },
  },
  {
    name: 'local',
    env: {AGENTO11Y_LOCAL: 'yes', AGENTO11Y_BIN: '{STUB}'},
    stub: {running: true, endpoint: `${A}/`},
  },
  {
    name: 'local-tenant-token',
    env: {
      AGENTO11Y_LOCAL: 'on',
      AGENTO11Y_BIN: '{STUB}',
      AGENTO11Y_AUTH_TENANT_ID: 'tenant-2',
      AGENTO11Y_OTEL_AUTH_TOKEN: 'token-2',
      AGENTO11Y_ENDPOINT: B,
    },
    stub: {running: true, endpoint: A},
  },
  {
    name: 'local-not-running',
    sends: false,
    env: {AGENTO11Y_LOCAL: 'true', AGENTO11Y_BIN: '{STUB}'},
    stub: {running: false, endpoint: A},
  },
  {
    name: 'local-not-loopback',
    sends: false,
    env: {AGENTO11Y_LOCAL: '1', AGENTO11Y_BIN: '{STUB}', ...cloud},
    stub: {running: true, endpoint: 'http://example.invalid:4318'},
  },
  {
    name: 'local-missing-binary',
    sends: false,
    env: {AGENTO11Y_LOCAL: 'true', AGENTO11Y_BIN: '{SCRATCH}/nope', ...cloud},
  },
  {
    name: 'local-false-uses-cloud',
    env: {...cloud, AGENTO11Y_LOCAL: 'false', AGENTO11Y_BIN: '{STUB}'},
    stub: {running: true, endpoint: B},
  },
  {name: 'nothing', sends: false, env: {}},
  {
    name: 'endpoint-without-otlp-endpoint',
    sends: false,
    env: {AGENTO11Y_ENDPOINT: A, AGENTO11Y_AUTH_TENANT_ID: 'tenant-1'},
  },
  {
    name: 'otlp-endpoint-without-endpoint',
    sends: false,
    env: {AGENTO11Y_OTEL_EXPORTER_OTLP_ENDPOINT: `${B}/otlp`},
  },
  {
    name: 'tags-all',
    env: {
      ...cloud,
      AGENTO11Y_AUTO_CODING_AGENT_TAGS: 'yes',
      AGENTO11Y_USER_ID: 'user-2',
    },
  },
  {
    name: 'tags-branch-only',
    env: {
      ...cloud,
      AGENTO11Y_AUTO_CODING_AGENT_TAGS: 'on',
      AGENTO11Y_AUTO_CODING_AGENT_TAGS_NAMES: 'branch',
    },
  },
  {
    name: 'tags-explicit-wins',
    env: {
      ...cloud,
      AGENTO11Y_TAGS: 'repo=custom, empty=,=nokey',
      AGENTO11Y_AUTO_CODING_AGENT_TAGS: 'true',
      AGENTO11Y_AUTO_CODING_AGENT_TAGS_NAMES: 'all',
      AGENTO11Y_USER_ID: 'user-3',
    },
  },
  {name: 'lifecycle', env: cloud, scenario: 'lifecycle', minRequests: 3},
  {
    name: 'lifecycle-nothing',
    sends: false,
    env: {},
    scenario: 'lifecycle',
  },
];

// ── Driver ──────────────────────────────────────────────────────────────────

async function driver(args) {
  const opts = {baseline: 'HEAD', cases: [], list: false, print: false};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--baseline') opts.baseline = args[++i];
    else if (args[i] === '--case') opts.cases.push(args[++i]);
    else if (args[i] === '--list') opts.list = true;
    else if (args[i] === '--print') opts.print = true;
    else {
      console.error(
        'Usage: replay-metrics.mjs [--baseline <rev>] [--case <name>]... [--list] [--print]',
      );
      process.exit(INCONCLUSIVE);
    }
  }
  if (opts.list) {
    for (const c of CASES) console.log(c.name);
    return;
  }
  const chosen = opts.cases.length
    ? opts.cases.map((name) => CASES.find((c) => c.name === name))
    : CASES;
  if (chosen.some((c) => !c)) {
    console.error('Unknown case; --list shows the names.');
    process.exit(INCONCLUSIVE);
  }

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-metrics-'));
  const running = new Set();
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const child of running) child.kill('SIGKILL');
    fs.rmSync(scratch, {recursive: true, force: true});
  };
  process.on('exit', cleanup);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      cleanup();
      process.exit(INCONCLUSIVE);
    });
  }

  const code = await compareAll(opts, chosen, scratch, running).catch(
    (error) => {
      console.error(
        `INCONCLUSIVE: ${scrubText(String(error.message ?? error))}`,
      );
      return INCONCLUSIVE;
    },
  );
  cleanup();
  process.exit(code);
}

async function compareAll(opts, chosen, scratch, running) {
  if (piCodingAgentDir(ROOT) === undefined) {
    throw new Error(
      `${PI_CODING_AGENT} is missing; run npm ci at the repository root.`,
    );
  }
  const baseline = exportRevision(opts.baseline, scratch);
  if (
    fs.existsSync(path.join(baseline, EXTENSION)) &&
    [EXTENSION, SHARED].every((pkg) =>
      sameTree(path.join(baseline, pkg), path.join(ROOT, pkg)),
    )
  ) {
    console.log(
      `INCONCLUSIVE: ${opts.baseline} has the same subagent-telemetry and shared packages as the working tree, so there is nothing to compare. Run with --baseline <the revision before your change>; a pass here would show nothing.`,
    );
    return INCONCLUSIVE;
  }
  const tools = makeTools(scratch);

  const sides = [
    ['baseline', baseline],
    ['current', ROOT],
  ];
  const results = [];
  for (const c of chosen) {
    const outputs = {};
    for (const [side, dir] of sides) {
      outputs[side] = await runWorker(c, side, dir, scratch, tools, running);
    }
    results.push({case: c, ...outputs});
  }

  // Never print anything that names the user, the machine or a folder.
  for (const r of results) {
    for (const side of ['baseline', 'current']) {
      const leak = findLeak(r[side].text);
      if (leak) {
        throw new Error(
          `the output of case ${r.case.name} contains ${leak}, so it isn't printed.`,
        );
      }
    }
  }

  if (opts.print) {
    for (const r of results) {
      console.log(`===== ${r.case.name} (working tree)\n${r.current.text}`);
    }
  }
  let differing = 0;
  let inconclusive = 0;
  for (const r of results) {
    const {baseline: b, current: c} = r;
    const problem = problemOf(b.text);
    const unmet = unmetExpectation(r.case, b.text);
    if (b.status !== 'ok') {
      inconclusive++;
      console.log(`INCONCLUSIVE  ${r.case.name}: baseline: ${b.message}`);
    } else if (problem) {
      inconclusive++;
      console.log(`INCONCLUSIVE  ${r.case.name}: baseline: ${problem}`);
    } else if (unmet) {
      inconclusive++;
      console.log(
        `INCONCLUSIVE  ${r.case.name}: baseline: ${unmet}; the setup may be at fault, not the code.`,
      );
    } else if (c.status === 'unusable') {
      inconclusive++;
      console.log(`INCONCLUSIVE  ${r.case.name}: ${c.message}`);
    } else if (b.text === c.text) {
      console.log(`same          ${r.case.name}${summary(c.text)}`);
    } else {
      differing++;
      console.log(`DIFFERENT     ${r.case.name}`);
      const currentUnmet =
        problemOf(c.text) ?? unmetExpectation(r.case, c.text);
      if (currentUnmet) console.log(`    working tree: ${currentUnmet}`);
      console.log(indent(unifiedDiff(b.text, c.text, scratch), '    '));
    }
  }
  console.log();
  if (inconclusive > 0) {
    console.log(`INCONCLUSIVE: ${inconclusive} of ${results.length} cases.`);
    return INCONCLUSIVE;
  }
  if (differing > 0) {
    console.log(
      `DIFFERENCES: ${differing} of ${results.length} cases differ from ${opts.baseline}.`,
    );
    return 1;
  }
  console.log(
    `PASS: ${results.length} cases send the same as ${opts.baseline}.`,
  );
  return 0;
}

/** The first thing in a worker's output that says the run itself went wrong. */
function problemOf(text) {
  const found = text.match(/^\[[^\]]*\] PROBLEM: (.*)$/m);
  return found?.[1].slice(0, 300);
}

/** Why a case's output doesn't show the requests its settings call for. */
function unmetExpectation(c, text) {
  const found = text.match(/^\[end\] receivers: A=(\d+) B=(\d+)$/m);
  if (!found) return 'the run did not finish';
  const [a, b] = [Number(found[1]), Number(found[2])];
  if (b !== 0) return `decoy receiver B got ${b} request(s)`;
  if (c.sends === false) {
    return a === 0 ? undefined : `expected no requests, receiver A got ${a}`;
  }
  const min = c.minRequests ?? 1;
  return a >= min
    ? undefined
    : `expected at least ${min} request(s) at receiver A, got ${a}`;
}

function listFiles(dir, base = dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(full, base));
    else files.push(path.relative(base, full));
  }
  return files.sort();
}

function sameTree(a, b) {
  const [filesA, filesB] = [listFiles(a), listFiles(b)];
  if (filesA.join('\n') !== filesB.join('\n')) return false;
  return filesA.every((f) =>
    fs.readFileSync(path.join(a, f)).equals(fs.readFileSync(path.join(b, f))),
  );
}

/** "  (3 requests)" for the case line, from the worker's own count. */
function summary(text) {
  const requests = (text.match(/^\[[^\]]+\] request /gm) ?? []).length;
  return `  (${requests} request${requests === 1 ? '' : 's'})`;
}

const indent = (text, prefix) =>
  text
    .split('\n')
    .map((line) => `${prefix}${line}`)
    .join('\n');

/** Unpack either layout with its own code and installed external dependencies. */
function exportRevision(rev, scratch) {
  const dir = path.join(scratch, 'baseline');
  const workspace =
    spawnSync('git', ['-C', ROOT, 'cat-file', '-e', `${rev}:${EXTENSION}`])
      .status === 0;
  const archive = spawnSync(
    'git',
    [
      '-C',
      ROOT,
      'archive',
      rev,
      '--',
      'config/pi/package.json',
      ...(workspace ? [EXTENSION, SHARED] : ['config/pi/extensions']),
    ],
    {maxBuffer: 64 * 1024 * 1024},
  );
  if (archive.status !== 0) {
    throw new Error(`git can't export ${rev}: ${archive.stderr}`.trim());
  }
  fs.mkdirSync(dir);
  const untar = spawnSync('tar', ['-x', '-C', dir], {input: archive.stdout});
  if (untar.status !== 0) throw new Error("tar can't unpack the baseline.");
  // Linking node_modules wholesale would load the working tree's shared code.
  const installed = path.join(ROOT, 'node_modules');
  const modules = path.join(dir, 'node_modules');
  fs.mkdirSync(modules);
  for (const name of fs.readdirSync(installed)) {
    if (name === '@dotconfig') continue;
    fs.symlinkSync(path.join(installed, name), path.join(modules, name));
  }
  if (workspace) {
    const scope = path.join(modules, '@dotconfig');
    fs.mkdirSync(scope);
    fs.symlinkSync(path.join(dir, SHARED), path.join(scope, 'shared'));
  }
  const nested = 'config/pi/node_modules';
  if (fs.existsSync(path.join(ROOT, nested))) {
    fs.symlinkSync(path.join(ROOT, nested), path.join(dir, nested));
  }
  return dir;
}

/** A bin folder with the one command the extension runs, `git`. */
function makeTools(scratch) {
  const git = spawnSync('sh', ['-c', 'command -v git'], {encoding: 'utf8'});
  if (git.status !== 0) {
    throw new Error('git is needed and was not found.');
  }
  const bin = path.join(scratch, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'git'),
    `#!/bin/sh\nexec '${git.stdout.trim()}' "$@"\n`,
    {mode: 0o755},
  );
  return bin;
}

function runWorker(c, side, root, scratch, bin, running) {
  const work = path.join(scratch, `${c.name}.${side}`);
  fs.mkdirSync(work);
  const out = path.join(work, 'out.txt');
  const env = {
    PATH: bin,
    HOME: path.join(work, 'home'),
    XDG_CONFIG_HOME: path.join(work, 'xdg'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    TZ: 'UTC',
  };
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [SELF, '--worker', c.name, root, work],
      {env, cwd: work, stdio: ['ignore', 'ignore', 'pipe']},
    );
    running.add(child);
    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      running.delete(child);
      const text = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '';
      if (code === 0) resolve({status: 'ok', text});
      else if (code === INCONCLUSIVE) {
        resolve({status: 'unusable', text, message: scrubText(stderr.trim())});
      } else {
        const why = signal ? `killed by ${signal}` : `exit ${code}`;
        resolve({
          status: 'unusable',
          text,
          message: `the replay failed (${why}): ${scrubText(stderr.trim().split('\n').slice(-3).join(' | '))}`,
        });
      }
    });
  });
}

// Words a report must not contain: who is running it, where, on what.
function sensitiveWords() {
  const words = new Set([os.homedir(), os.hostname(), ROOT, os.tmpdir()]);
  try {
    words.add(os.userInfo().username);
  } catch {
    // No user name to hide.
  }
  return [...words].filter((w) => w && w.length >= 3 && w !== '/tmp');
}

function findLeak(text) {
  const lower = text.toLowerCase();
  for (const word of sensitiveWords()) {
    if (lower.includes(word.toLowerCase()))
      return 'text that names this machine or its user';
  }
  return undefined;
}

/** Makes an error message safe to print: no folders, user or host names. */
function scrubText(text) {
  let out = text;
  for (const word of sensitiveWords().sort((a, b) => b.length - a.length)) {
    out = out.split(word).join('<local>');
  }
  return out;
}

function unifiedDiff(before, after, scratch) {
  const a = path.join(scratch, 'diff.baseline');
  const b = path.join(scratch, 'diff.current');
  fs.writeFileSync(a, before);
  fs.writeFileSync(b, after);
  const diff = spawnSync(
    'diff',
    ['-U2', '--label', 'baseline', '--label', 'current', a, b],
    {encoding: 'utf8'},
  );
  const lines = shortenChanged((diff.stdout ?? '').split('\n'));
  const shown = lines.slice(0, 40);
  if (lines.length > 40) shown.push(`… ${lines.length - 40} more lines`);
  return shown.join('\n');
}

/**
 * Points are long lines that differ in one place, so a changed line that is
 * paired with its replacement is cut to the part that differs.
 */
function shortenChanged(lines) {
  const out = [...lines];
  const context = 70;
  let i = 0;
  while (i < out.length) {
    const removed = [];
    while (out[i]?.startsWith('-') && !out[i].startsWith('---')) {
      removed.push(i++);
    }
    const added = [];
    while (removed.length && out[i]?.startsWith('+')) added.push(i++);
    for (let k = 0; k < Math.min(removed.length, added.length); k++) {
      const x = out[removed[k]].slice(1);
      const y = out[added[k]].slice(1);
      if (Math.max(x.length, y.length) <= 2 * context) continue;
      let head = 0;
      while (head < x.length && head < y.length && x[head] === y[head]) head++;
      let tail = 0;
      while (
        tail < x.length - head &&
        tail < y.length - head &&
        x[x.length - 1 - tail] === y[y.length - 1 - tail]
      ) {
        tail++;
      }
      const cut = (text) =>
        `${head > context ? '…' : ''}${text.slice(Math.max(0, head - context), text.length - tail + Math.min(tail, context))}${tail > context ? '…' : ''}`;
      out[removed[k]] = `-${cut(x)}`;
      out[added[k]] = `+${cut(y)}`;
    }
    if (!removed.length) i++;
  }
  return out.map((l) => (l.length > 400 ? `${l.slice(0, 400)} …` : l));
}

// ── Worker: one case, one tree ──────────────────────────────────────────────

/**
 * The worker reads settings from wherever HOME and XDG_CONFIG_HOME point and
 * would use any AGENTO11Y_*, SIGIL_* or OTEL_* variable it finds, so it only
 * runs in the environment the driver makes. Reports names, never values.
 */
function refuseUnlessIsolated(work) {
  const problems = [];
  const resolved = path.resolve(work ?? '');
  const inside = (p) => {
    if (!p || !path.isAbsolute(p)) return false;
    const within = (outer, inner) => {
      const rel = path.relative(outer, inner);
      return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    };
    if (!within(resolved, path.resolve(p))) return false;
    try {
      return within(fs.realpathSync(resolved), fs.realpathSync(p));
    } catch {
      return true; // Not created yet; the lexical check is all there is.
    }
  };
  if (!work || !path.isAbsolute(work) || !fs.existsSync(work)) {
    problems.push('the work folder is not an existing absolute path');
  }
  if (!inside(process.env.HOME))
    problems.push('HOME is not inside the work folder');
  if (!inside(process.env.XDG_CONFIG_HOME)) {
    problems.push('XDG_CONFIG_HOME is not inside the work folder');
  }
  const names = Object.keys(process.env).filter((name) =>
    /^(AGENTO11Y_|SIGIL_|OTEL_)/i.test(name),
  );
  if (names.length > 0) {
    problems.push(`the environment has variables named ${names.join(', ')}`);
  }
  if (problems.length > 0) {
    console.error(
      `The replay worker refuses to run: ${problems.join('; ')}. The worker is started by the driver, in an environment it makes; run replay-metrics.mjs without --worker.`,
    );
    process.exit(INCONCLUSIVE);
  }
}

/**
 * The folder of the pi-coding-agent that config/pi/package.json resolves, or
 * undefined when it resolves none.
 */
function piCodingAgentDir(root) {
  try {
    const packageJson = findPackageJSON(
      PI_CODING_AGENT,
      pathToFileURL(path.join(root, 'config/pi/package.json')),
    );
    return packageJson === undefined ? undefined : path.dirname(packageJson);
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') return undefined;
    throw error;
  }
}

async function worker([caseName, root, work]) {
  refuseUnlessIsolated(work);
  const c = CASES.find((x) => x.name === caseName);
  if (!c) {
    console.error(`Unknown case ${caseName}.`);
    process.exit(INCONCLUSIVE);
  }
  const out = [];
  let step = 'setup';
  const line = (text) => out.push(`[${step}] ${text}`);
  const finish = (code) => {
    fs.writeFileSync(path.join(work, 'out.txt'), `${out.join('\n')}\n`);
    process.exit(code);
  };
  const giveUp = (message) => {
    console.error(message);
    finish(INCONCLUSIVE);
  };

  // Receivers: A gets what the settings point at; B should stay empty.
  const instances = new Map();
  const receive = (name) =>
    http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (d) => chunks.push(d));
      req.on('end', () => {
        try {
          reportRequest(name, req, Buffer.concat(chunks));
        } catch (error) {
          line(`PROBLEM: request to ${name} unreadable (${error.message})`);
        }
        res.writeHead(200, {'content-type': 'application/json'});
        res.end('{}');
      });
    });
  const servers = {A: receive('A'), B: receive('B')};
  const ports = {};
  for (const [name, server] of Object.entries(servers)) {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    ports[name] = server.address().port;
  }
  let requestNumber = 0;
  const received = {A: 0, B: 0};
  const reportRequest = (name, req, raw) => {
    requestNumber++;
    received[name]++;
    const skip = new Set([
      'host',
      'connection',
      'content-length',
      'transfer-encoding',
      'keep-alive',
      'date',
    ]);
    const headers = Object.entries(req.headers)
      .filter(([k]) => !skip.has(k))
      .map(([k, v]) => `${k}: ${v}`)
      .join(' | ');
    line(`request ${requestNumber} to ${name}: ${req.method} ${req.url}`);
    line(`  headers: ${headers}`);
    let body = raw;
    if (req.headers['content-encoding'] === 'gzip') body = zlib.gunzipSync(raw);
    if (!String(req.headers['content-type']).includes('json')) {
      const hash = createHash('sha256').update(body).digest('hex');
      line(
        `  body: ${body.length} bytes of ${req.headers['content-type']}, sha256 ${hash}`,
      );
      line(
        'PROBLEM: a body that is not JSON can not be normalised, so it can not be compared',
      );
      return;
    }
    const decoded = maskTimes(JSON.parse(body.toString('utf8')));
    for (const text of describeMetrics(decoded)) {
      line(`  ${text}`);
    }
  };

  const showValue = (v) => {
    const [kind] = Object.keys(v ?? {});
    return kind
      ? `${kind.replace('Value', '')}:${JSON.stringify(v[kind])}`
      : JSON.stringify(v);
  };
  const showAttributes = (attributes = []) =>
    attributes.map((a) => `${a.key}=${showValue(a.value)}`).join(' ');
  const UUID =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const instanceNumber = (id) => {
    if (!UUID.test(id)) return `NOT-A-UUID(${id})`;
    if (!instances.has(id)) instances.set(id, instances.size + 1);
    return `instance-${instances.get(id)}`;
  };
  // A timestamp's value changes from run to run; that it is there must not.
  const maskTimes = (value) => {
    if (Array.isArray(value)) return value.map(maskTimes);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [
          k,
          /^(start)?[tT]imeUnixNano$/.test(k) ? '<time>' : maskTimes(v),
        ]),
      );
    }
    return value;
  };
  const describeMetrics = (body) => {
    const lines = [];
    for (const rm of body.resourceMetrics ?? []) {
      const {attributes, ...resource} = rm.resource ?? {};
      const shown = (attributes ?? []).map((a) =>
        a.key === 'service.instance.id'
          ? `${a.key}=${instanceNumber(a.value?.stringValue)}`
          : `${a.key}=${showValue(a.value)}`,
      );
      lines.push(`resource: ${shown.join(' ')} ${JSON.stringify(resource)}`);
      const {scopeMetrics, ...others} = rm;
      delete others.resource;
      if (Object.keys(others).length) {
        lines.push(`resourceMetrics other: ${JSON.stringify(others)}`);
      }
      for (const sm of scopeMetrics ?? []) {
        const {metrics, ...scope} = sm;
        lines.push(`scope: ${JSON.stringify(scope)}`);
        for (const m of metrics ?? []) {
          const points = [];
          const head = {};
          for (const [k, v] of Object.entries(m)) {
            if (v && typeof v === 'object' && Array.isArray(v.dataPoints)) {
              const {dataPoints, ...kindRest} = v;
              head[k] = kindRest;
              points.push(...dataPoints);
            } else head[k] = v;
          }
          lines.push(`  metric: ${JSON.stringify(head)}`);
          for (const dp of points) {
            const {attributes: pa, ...rest} = dp;
            lines.push(
              `    point: ${showAttributes(pa)} | ${JSON.stringify(rest)}`,
            );
          }
        }
      }
    }
    return lines;
  };

  // Settings: made up, on top of an empty environment.
  const stubPath = path.join(work, 'agento11y-stub');
  const sub = (text) =>
    text
      .replaceAll('{A}', String(ports.A))
      .replaceAll('{B}', String(ports.B))
      .replaceAll('{STUB}', stubPath)
      .replaceAll('{SCRATCH}', work);
  for (const [key, value] of Object.entries(c.env)) {
    process.env[key] = sub(value);
  }
  const writeFile = (file, text) => {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, sub(text));
  };
  for (const [file, text] of Object.entries(c.xdg ?? {})) {
    writeFile(path.join(process.env.XDG_CONFIG_HOME, file), text);
  }
  for (const [file, text] of Object.entries(c.home ?? {})) {
    writeFile(path.join(process.env.HOME, file), text);
  }
  const stubLog = path.join(work, 'stub.log');
  fs.writeFileSync(stubLog, '');
  fs.writeFileSync(
    stubPath,
    `#!/bin/sh\necho "$*" >> '${stubLog}'\nprintf '%s\\n' '${sub(JSON.stringify(c.stub ?? {running: false}))}'\n`,
    {mode: 0o755},
  );
  let stubSeen = 0;
  const reportStub = () => {
    const calls = fs.readFileSync(stubLog, 'utf8').split('\n').filter(Boolean);
    for (const call of calls.slice(stubSeen))
      line(`agento11y stub called with: ${call}`);
    stubSeen = calls.length;
  };

  // A git repository for the repo and branch tags.
  const repo = path.join(work, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) =>
    spawnSync(
      'git',
      [
        '-c',
        'user.name=replay',
        '-c',
        'user.email=replay@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      {cwd: repo, env: process.env, encoding: 'utf8'},
    );
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'https://example.invalid/acme/widgets.git');
  git('commit', '-q', '--allow-empty', '-m', 'start');
  process.chdir(repo);
  process.env.PI_SUBAGENTS_DIR = path.join(work, 'subagents');
  fs.mkdirSync(path.join(process.env.PI_SUBAGENTS_DIR, 'worktrees', 'task-b'), {
    recursive: true,
  });

  // A fixed clock, and a record of the long timers the pipeline starts.
  let now = 1_700_000_000_000;
  Date.now = () => now;
  const at = (ms) => {
    now = 1_700_000_000_000 + ms;
  };
  const intervalCallbacks = [];
  for (const name of ['setInterval', 'setTimeout']) {
    const original = globalThis[name];
    globalThis[name] = (fn, ms, ...rest) => {
      if (ms >= 5_000) line(`timer: ${name} ${ms} ms`);
      if (name === 'setInterval' && ms >= 5_000) intervalCallbacks.push(fn);
      return original(fn, ms, ...rest);
    };
  }
  const realSetTimeout = globalThis.setTimeout;
  // Calls the export interval's own callback, as its timer would at 15 s, and
  // waits (in real time, whatever Date.now says) for the export it starts.
  const fireIntervals = async () => {
    if (intervalCallbacks.length === 0) {
      line('periodic export: no interval was registered');
      return;
    }
    const before = requestNumber;
    for (const callback of intervalCallbacks) callback();
    const started = performance.now();
    while (requestNumber === before && performance.now() - started < 5_000) {
      await new Promise((resolve) => realSetTimeout(resolve, 20));
    }
    line(`periodic export: ${requestNumber - before} request(s)`);
  };
  for (const event of ['unhandledRejection', 'uncaughtException']) {
    process.on(event, (error) => {
      line(`${event}: ${error?.message ?? error}`);
    });
  }

  // pi's own loader and the dispatch context used by subagents.
  const agentDir = piCodingAgentDir(root);
  if (agentDir === undefined) {
    giveUp(`${PI_CODING_AGENT} is missing; run npm ci at the repository root.`);
  }
  const core = path.join(agentDir, LOADER);
  let loader;
  let eventBusModule;
  try {
    loader = await import(
      pathToFileURL(path.join(core, 'extensions/loader.js')).href
    );
    eventBusModule = await import(
      pathToFileURL(path.join(core, 'event-bus.js')).href
    );
  } catch (error) {
    giveUp(
      `pi's extension loader isn't where this check expects it (${PI_CODING_AGENT}/${LOADER}/extensions/loader.js): ${error.message}`,
    );
  }
  for (const name of [
    'loadExtensionsCached',
    'clearExtensionCache',
    'createExtensionRuntime',
    'loadExtensionFromFactory',
  ]) {
    if (typeof loader[name] !== 'function') {
      giveUp(
        `pi's extension loader no longer exports ${name}; update this check.`,
      );
    }
  }
  if (typeof eventBusModule.createEventBus !== 'function') {
    giveUp(
      "pi's event bus module no longer exports createEventBus; update this check.",
    );
  }
  const workspace = fs.existsSync(path.join(root, EXTENSION));
  const extensionFile = workspace
    ? path.join(root, EXTENSION, 'src/index.ts')
    : path.join(root, 'config/pi/extensions/subagent-telemetry.ts');
  const dispatchFile = workspace
    ? path.join(root, SHARED, 'src/dispatch-context.ts')
    : path.join(root, 'config/pi/extensions/lib/dispatch-context.ts');
  const dispatch = await import(pathToFileURL(dispatchFile).href);
  const childFactories = () =>
    globalThis[Symbol.for('@nicknisi/pi-shared/child-extensions')];

  const bus = eventBusModule.createEventBus();
  const runtime = loader.createExtensionRuntime();

  const fire = async (extension, event, payload, ctx = {cwd: repo}) => {
    const results = [];
    for (const handler of extension.handlers.get(event) ?? []) {
      results.push(await handler(payload, ctx));
    }
    return results;
  };
  const handlerNames = (extension) =>
    [...extension.handlers.keys()].sort().join(', ');

  const loadParent = async () => {
    const result = await loader.loadExtensionsCached(
      [extensionFile],
      repo,
      bus,
      runtime,
    );
    if (result.errors.length > 0) {
      line(
        `PROBLEM: extension load failed: ${scrubText(result.errors.map((e) => e.error).join('; '))}`,
      );
      finish(0);
    }
    const [extension] = result.extensions;
    line(`parent handlers: ${handlerNames(extension)}`);
    line(
      `child factory registered: ${typeof childFactories()?.get(CHILD_EXTENSION)}`,
    );
    return extension;
  };
  const makeChild = async (name) => {
    const factory = childFactories()?.get(CHILD_EXTENSION);
    if (typeof factory !== 'function') {
      line(`${name}: no child factory`);
      return undefined;
    }
    const extension = await loader.loadExtensionFromFactory(
      factory,
      repo,
      bus,
      runtime,
    );
    line(`${name} handlers: ${handlerNames(extension)}`);
    return extension;
  };
  const assistant = (extra = {}) => ({
    role: 'assistant',
    provider: ' prov ',
    model: 'model-1 ',
    content: [{type: 'text'}, {type: 'toolCall'}, {type: 'toolCall'}],
    usage: {input: 120, output: 30, cacheRead: 7, cacheWrite: 3, reasoning: 5},
    stopReason: 'toolUse',
    timestamp: 1_700_000_000_000 + 90_000,
    ...extra,
  });
  const afterStep = () => reportStub();
  const next = (label) => {
    afterStep();
    step = label;
  };

  // One model call, tools and the run's end, for one child.
  const modelCall = async (child, message, from, ctx) => {
    at(from);
    await fire(child, 'agent_start', {}, ctx);
    await fire(child, 'turn_start', {}, ctx);
    at(from + 300);
    await fire(child, 'message_update', {message}, ctx);
    at(from + 900);
    await fire(child, 'message_end', {message}, ctx);
    await fire(child, 'turn_end', {message}, ctx);
  };
  const tool = async (child, id, name, from, to, isError, ctx) => {
    at(from);
    await fire(
      child,
      'tool_execution_start',
      {toolCallId: id, toolName: name},
      ctx,
    );
    at(to);
    await fire(
      child,
      'tool_execution_end',
      {toolCallId: id, toolName: ` ${name} `, isError},
      ctx,
    );
  };

  const scenarios = {
    async main() {
      step = 'load';
      const parent = await loadParent();
      next('session_start');
      await fire(parent, 'session_start', {reason: 'startup'});

      next('create-children');
      const calls = {
        tasks: [
          {task: 'task A', profile: 'builder', background: true},
          {task: 'task B', background: false},
        ],
      };
      let a;
      let b;
      await dispatch.runInDispatch(calls, async () => {
        a = await makeChild('child A');
        b = await makeChild('child B');
      });
      const c2 = await makeChild('child C');
      const ctxA = {cwd: repo};
      const worktree = path.join(
        process.env.PI_SUBAGENTS_DIR,
        'worktrees',
        'task-b',
      );
      const ctxB = {cwd: worktree};

      next('A-input');
      line(
        `input: ${JSON.stringify(await fire(a, 'input', {text: 'task A'}, ctxA))}`,
      );

      next('A-run');
      await modelCall(a, assistant(), 1_000, ctxA);
      await tool(a, 'a1', 'read', 2_100, 2_600, false, ctxA);
      await tool(a, 'a2', 'bash', 2_700, 2_800, true, ctxA);
      await tool(a, 'a3', 'never-started', 2_900, 2_950, false, ctxA);
      at(3_000);
      await fire(
        a,
        'tool_execution_end',
        {toolCallId: 'unknown', toolName: 'x', isError: false},
        ctxA,
      );

      next('A-settled');
      at(4_000);
      await fire(a, 'agent_settled', {aborted: false}, ctxA);

      next('B-input');
      await fire(b, 'input', {text: 'task B'}, ctxB);
      await fire(b, 'input', {text: 'a follow-up'}, ctxB);

      next('B-run');
      await modelCall(
        b,
        assistant({
          errorMessage: 'HTTP 429 too many requests',
          stopReason: 'error',
          usage: {input: 10, output: 0},
          content: [{type: 'text'}],
        }),
        10_000,
        ctxB,
      );

      next('B-settled');
      at(20_000);
      await fire(b, 'agent_settled', {aborted: true}, ctxB);

      next('C-input');
      await fire(c2, 'input', {text: 'task A'}, ctxA);

      next('C-run');
      at(30_000);
      await fire(c2, 'agent_start', {}, ctxA);
      await fire(c2, 'turn_start', {}, ctxA);
      at(31_000);
      const failed = assistant({
        errorMessage: 'upstream timeout after 60s',
        stopReason: 'error',
        usage: undefined,
        content: [],
        timestamp: 1_700_000_000_000 + 31_000,
      });
      await fire(c2, 'message_end', {message: failed}, ctxA);
      await fire(c2, 'turn_end', {message: failed}, ctxA);
      await fire(c2, 'turn_end', {message: {role: 'user'}}, ctxA);
      // A turn with no message_end: its own timestamp ends the call.
      at(31_500);
      await fire(c2, 'turn_start', {}, ctxA);
      await fire(
        c2,
        'turn_end',
        {message: assistant({timestamp: 1_700_000_000_000 + 31_900})},
        ctxA,
      );

      next('C-settled');
      at(32_000);
      await fire(c2, 'agent_settled', {aborted: false}, ctxA);
      await fire(c2, 'agent_settled', {aborted: false}, ctxA);

      next('interval-export');
      await fireIntervals();

      next('session_shutdown');
      await fire(parent, 'session_shutdown', {reason: 'quit'});
      line(
        `child factory registered: ${typeof childFactories()?.get(CHILD_EXTENSION)}`,
      );

      next('after-shutdown');
      at(40_000);
      await modelCall(a, assistant(), 40_000, ctxA);
      at(41_000);
      await fire(a, 'agent_start', {}, ctxA);
      await fire(a, 'agent_settled', {aborted: false}, ctxA);
    },

    async lifecycle() {
      const oneSession = async (label) => {
        step = `${label}-load`;
        const parent = await loadParent();
        next(`${label}-session_start`);
        await fire(parent, 'session_start', {reason: 'startup'});
        next(`${label}-child`);
        const child = await makeChild('child');
        await fire(child, 'input', {text: 'work'});
        await modelCall(child, assistant(), 1_000, {cwd: repo});
        at(2_000);
        next(`${label}-settled`);
        await fire(child, 'agent_settled', {aborted: false});
        next(`${label}-session_shutdown`);
        await fire(parent, 'session_shutdown', {reason: 'quit'});
      };
      await oneSession('first');
      // Session replacement: pi runs the cached factory again.
      await oneSession('replaced');
      // /reload: pi clears the cache and loads the files again.
      loader.clearExtensionCache();
      await oneSession('reloaded');
    },
  };

  try {
    await scenarios[c.scenario ?? 'main']();
  } catch (error) {
    line(
      `PROBLEM: scenario failed: ${scrubText(String(error.stack ?? error))}`,
    );
  }
  next('end');
  line(`receivers: A=${received.A} B=${received.B}`);
  for (const server of Object.values(servers)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  finish(0);
}

// ── Entry point ─────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
if (argv[0] === '--worker') {
  await worker(argv.slice(1));
} else {
  await driver(argv);
}
