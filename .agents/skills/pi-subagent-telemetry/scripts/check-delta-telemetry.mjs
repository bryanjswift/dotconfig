#!/usr/bin/env node
// Checks what config/pi/extensions/delta-telemetry.ts sends, that it sends
// nothing when it shouldn't, and how long its shutdown takes, with no model,
// no pi process and no network beyond receivers on this machine
// (127.0.0.1).
//
// It feeds the extension made-up diagnostic log entries through a stand-in
// for pi: an object with `on` (for `session_start` and `session_shutdown`,
// which the check fires itself) and `events`, a bus that calls each listener
// directly and notes any that throws or returns a rejected promise, which
// pi's own bus would hide. The settings point the extension's pipeline at a
// receiver on 127.0.0.1 (A), or say metrics are off; a second receiver (B)
// must never get anything. It counts the extension's calls of the shared
// `createPipeline` by resolving the extension's import of
// lib/agento11y-pipeline.ts to a wrapper that counts them. For each case it
// prints PASS, FAIL with what failed, or INCONCLUSIVE with why it couldn't
// tell:
//
// Except where a case says otherwise, each case waits for the pipeline to
// start, as it would while a session runs, before it shuts down.
//
// - silent: metrics on, the session starts and shuts down, and nothing
//   arrives on `delta:diagnostics` (an entry on another channel does). No
//   request is sent and no pipeline is made: `createPipeline` isn't called,
//   no agento11y settings are read, no `git` runs and no export timer starts.
// - off-*: entries arrive and the settings say metrics are off (none at all;
//   an OTLP endpoint without AGENTO11Y_ENDPOINT; local mode with no receiver
//   running). A pipeline is made; no listener is left, when the case looks,
//   after the first entries were drained; and a new factory on the same bus
//   is then the only listener. No request is sent and no export timer
//   starts.
// - on: entries of every type the Delta log documents, entries of unknown
//   types or formats, malformed ones, and codes and places in and out of
//   the extension's lists. The last export holds the series this script
//   expects, worked out by hand from the entries: metric names, `pi.delta.*`
//   attributes and values, counters' sums and histograms' counts and sums.
//   Each metric has the instrument kind, unit and, for a histogram, bucket
//   bounds this script names for it. Every attribute key and value is one
//   the extension allows, as this script lists them. The request goes to
//   the endpoint's metrics path with Basic auth from the settings. No
//   listener throws, and none reads agento11y settings or runs a
//   synchronous command while an entry is being given.
// - on-local: local mode, with a stub `agento11y` that reports receiver A:
//   the stub is asked, and the metrics reach A with local mode's auth.
// - lifecycle: a session, then `/new` (the same module's factory again, on
//   the same bus, which in this stand-in doesn't drop the old listener), then
//   `/reload` (a fresh copy of the module). Each pipeline (by its
//   service.instance.id) sends only its own session's entries and there is
//   one listener on the channel after each load. After the last shutdown no
//   listener is left and every export timer was cleared.
// - transition-no-end: the old factory's log of a session has no `end` when
//   its shutdown handler runs; a new factory loads on the same bus and a new
//   `start` of the same session arrives. From there one listener records,
//   and each pipeline sends only its own entries.
// - delta-after: the Delta extension's `session_shutdown` runs after this
//   one's, so its exit entries arrive after this extension's shutdown
//   handler returned. They are still sent, an entry of another session in
//   between is not, and after the log's end no listener is left and every
//   export timer was cleared.
// - delta-after-no-end: as delta-after, but the log never ends; the
//   extension's 30 s wait (fired early by the check) shuts it down.
// - shutdown-before-drain-*: metrics on with tags that run `git`; the first
//   entries arrive and the shutdown handler runs before they are drained,
//   with the log still open (`open`) or ended (`ended`). The stand-in `git`
//   never runs, no pipeline is made, nothing is sent and no listener is
//   left, when the case looks; the handler returns within 500 ms.
// - exit-<order>-<receiver>: a worker that doesn't call process.exit loads
//   the extension, gives entries and runs the shutdown handler, with the
//   Delta extension's handler before it (`first`), after it (`after`), or
//   with no `end` (`no-end`), and receiver A in the driver answering
//   (`answers`), accepting connections and never answering (`hangs`), or
//   not listening (`none`). The worker times the handler on its own
//   performance.now(); it must return within the extension's 2 s limit
//   plus 300 ms, and, when the receiver never answers, not before the limit
//   (less a millisecond, as Node's timers can fire that early). The
//   receivers that listen count the requests each worker made, in all, by
//   its endpoint's path: at least one, or two when the Delta extension's
//   handler runs after this one's. They don't tell which part of the
//   shutdown made a request or what it carried. Nothing can observe a
//   connection refused at the port nothing listens on, so those cases
//   don't check that an export was attempted. The driver times, on its own
//   clock, from when it read the worker's line that the handler returned
//   to the worker's `exit` event, and fails a case whose `exit` it saw
//   first: within 3 s when the receiver answers. When it hangs or isn't
//   there, an export still running keeps the worker alive until the
//   exporter gives up, which the extension's 3 s request time bounds. The
//   bound is then 6 s: room for two exports still running in turn (the one
//   the handler started and the one after it), less the 2 s the handler
//   already waited, plus a margin. A case's printed result gives both
//   times when it has them.
//
// Each case runs in a worker process that the driver starts with none of
// the script's environment: HOME and XDG_CONFIG_HOME are inside its
// temporary folder, PATH holds only `git`, and the rest is git and time
// zone settings and where the stand-in `git` notes its runs. The worker
// sets the case's made-up settings itself, so no real settings or token is
// read. The worker refuses to run when its environment holds a telemetry
// variable or its HOME or XDG_CONFIG_HOME is outside its folder. The
// driver's own helper command gets the script's environment without any
// variable whose name starts with AGENTO11Y_, SIGIL_ or OTEL_. What the
// worker starts (`git`, and in local mode a stub `agento11y` that prints a
// made-up status) gets the worker's environment, with the case's made-up
// values. Output holds no folder, user or machine name.
//
// Usage: node check-delta-telemetry.mjs [--case <name>]... [--list]
// Exit: 0 every case passes, 1 a case fails, 2 inconclusive.

import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import {
  findPackageJSON,
  registerHooks,
  syncBuiltinESMExports,
} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import zlib from 'node:zlib';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '../../../..');
const PI_DIR = path.join(ROOT, 'config/pi');
const EXTENSION = path.join(PI_DIR, 'extensions/delta-telemetry.ts');
const PIPELINE = path.join(PI_DIR, 'extensions/lib/agento11y-pipeline.ts');
const CHANNEL = 'delta:diagnostics';
const INCONCLUSIVE = 2;
const PIPELINES = Symbol.for('check-delta-telemetry.pipelines');
/** What an exit case's worker prints when the handler has returned. */
const RETURNED = 'handler returned';
/** The extension's own limit on its shutdown handler. */
const HANDLER_LIMIT_MS = 2_000;
/**
 * How far past the limit a handler may return: room for a loaded machine to
 * run the limit's timer late and settle the promises after it, while a
 * handler that waits for a 3 s export request, or has a limit of 2.5 s,
 * returns later than this by a clear distance. A limit less than 300 ms too
 * long would pass.
 */
const HANDLER_MARGIN_MS = 300;
/**
 * How far below the limit a handler that waits it out may return: Node's
 * timers count whole milliseconds on the event loop's clock, read at the
 * start of a turn, so a 2 s timer can fire up to a millisecond before 2 s
 * have passed on performance.now().
 */
const TIMER_SLACK_MS = 1;
/**
 * How long the handler may take in the cases where it should wait for
 * nothing. Whether `git` ran is what those cases prove; a handler that
 * waited for something and still returned within this would pass.
 */
const AT_ONCE_MS = 500;
/** How long a worker may take to exit after the handler, by receiver. */
const EXIT_BOUND_MS = {answers: 3_000, none: 6_000, hangs: 6_000};

/** The script's environment without telemetry settings. */
const cleanEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(AGENTO11Y_|SIGIL_|OTEL_)/i.test(name),
    ),
  );

// ── Cases ───────────────────────────────────────────────────────────────────

const A = 'http://127.0.0.1:{A}';
const B = 'http://127.0.0.1:{B}';
const ON = {
  AGENTO11Y_ENDPOINT: A,
  AGENTO11Y_OTEL_EXPORTER_OTLP_ENDPOINT: `${A}/otlp`,
  AGENTO11Y_AUTH_TENANT_ID: 'tenant-1',
  AGENTO11Y_AUTH_TOKEN: 'token-1',
  AGENTO11Y_TAGS: 'team=checks',
  AGENTO11Y_AGENT_NAME: 'pi-check',
  AGENTO11Y_AGENT_VERSION: '0.0.0',
};
const ON_WITH_GIT_TAGS = {
  ...ON,
  AGENTO11Y_AUTO_CODING_AGENT_TAGS: 'true',
  AGENTO11Y_USER_ID: 'user-1',
};

const CASES = [
  {name: 'silent', env: ON, scenario: 'silent'},
  {name: 'off-nothing', env: {}, scenario: 'off'},
  {
    name: 'off-otlp-without-endpoint',
    env: {AGENTO11Y_OTEL_EXPORTER_OTLP_ENDPOINT: `${A}/otlp`},
    scenario: 'off',
  },
  {
    name: 'off-local-not-running',
    // Local mode doesn't fall back to the cloud settings, which point at B.
    env: {
      ...ON,
      AGENTO11Y_ENDPOINT: B,
      AGENTO11Y_OTEL_EXPORTER_OTLP_ENDPOINT: `${B}/otlp`,
      AGENTO11Y_LOCAL: 'true',
      AGENTO11Y_BIN: '{STUB}',
    },
    stub: {running: false, endpoint: A},
    scenario: 'off',
  },
  {name: 'on', env: ON_WITH_GIT_TAGS, scenario: 'on'},
  {
    name: 'on-local',
    env: {
      AGENTO11Y_ENDPOINT: B,
      AGENTO11Y_OTEL_EXPORTER_OTLP_ENDPOINT: `${B}/otlp`,
      AGENTO11Y_LOCAL: 'true',
      AGENTO11Y_BIN: '{STUB}',
    },
    stub: {running: true, endpoint: A},
    scenario: 'onLocal',
  },
  {name: 'lifecycle', env: ON, scenario: 'lifecycle'},
  {name: 'transition-no-end', env: ON, scenario: 'transitionNoEnd'},
  {name: 'delta-after', env: ON, scenario: 'deltaAfter'},
  {name: 'delta-after-no-end', env: ON, scenario: 'deltaAfterNoEnd'},
  {
    name: 'shutdown-before-drain-open',
    env: ON_WITH_GIT_TAGS,
    scenario: 'shutdownBeforeDrain',
    open: true,
  },
  {
    name: 'shutdown-before-drain-ended',
    env: ON_WITH_GIT_TAGS,
    scenario: 'shutdownBeforeDrain',
    open: false,
  },
];
for (const order of ['first', 'after', 'no-end']) {
  for (const receiver of ['answers', 'hangs', 'none']) {
    const name = `exit-${order}-${receiver}`;
    CASES.push({
      name,
      // The path names the worker, so the receivers can tell whose
      // requests they got.
      env: {
        ...ON,
        AGENTO11Y_OTEL_EXPORTER_OTLP_ENDPOINT: `${A}/w/${name}/otlp`,
      },
      natural: {order, receiver},
    });
  }
}

// ── Driver ──────────────────────────────────────────────────────────────────

/**
 * Whether Node can find, from the pipeline's folder, the packages it imports
 * from config/pi's dependencies: pi's own, and the OpenTelemetry SDK.
 */
function pipelineInstalled() {
  const from = pathToFileURL(PIPELINE);
  try {
    return [
      '@earendil-works/pi-coding-agent',
      '@opentelemetry/sdk-metrics',
    ].every((name) => findPackageJSON(name, from) !== undefined);
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') return false;
    throw error;
  }
}

async function driver(args) {
  const chosenNames = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--case') chosenNames.push(args[++i]);
    else if (args[i] === '--list') {
      for (const c of CASES) console.log(c.name);
      return;
    } else {
      console.error(
        'Usage: check-delta-telemetry.mjs [--case <name>]... [--list]',
      );
      process.exit(INCONCLUSIVE);
    }
  }
  const chosen = chosenNames.length
    ? chosenNames.map((name) => CASES.find((c) => c.name === name))
    : CASES;
  if (chosen.some((c) => !c)) {
    console.error('Unknown case; --list shows the names.');
    process.exit(INCONCLUSIVE);
  }
  if (!pipelineInstalled()) {
    console.error(
      "The pipeline's dependencies are missing; run npm ci at the repository root.",
    );
    process.exit(INCONCLUSIVE);
  }

  let scratch;
  const running = new Set();
  const receivers = [];
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const child of running) killGroup(child);
    for (const server of receivers) server.closeAllConnections?.();
    if (scratch) fs.rmSync(scratch, {recursive: true, force: true});
  };
  process.on('exit', cleanup);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      cleanup();
      process.exit(INCONCLUSIVE);
    });
  }

  let code;
  try {
    try {
      scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-telemetry-'));
    } catch (error) {
      // The error's message names the folder; its code doesn't.
      throw new Error(
        `couldn't make a temporary folder (${error?.code ?? 'unknown error'})`,
      );
    }
    code = await runAll(chosen, scratch, running, receivers);
  } catch (error) {
    console.log(`INCONCLUSIVE: ${scrubText(String(error?.message ?? error))}`);
    code = INCONCLUSIVE;
  } finally {
    for (const server of receivers) {
      server.closeAllConnections?.();
      server.close();
    }
  }
  cleanup();
  process.exit(code);
}

async function runAll(chosen, scratch, running, receivers) {
  const bin = makeTools(scratch);
  const results = [];
  for (const c of chosen.filter((x) => !x.natural)) {
    results.push([c, await runWorker(c, scratch, bin, running)]);
  }
  const natural = chosen.filter((x) => x.natural);
  if (natural.length > 0) {
    const {ports, got} = await naturalReceivers(receivers);
    const done = await Promise.all(
      natural.map((c) =>
        runWorker(c, scratch, bin, running, ports[c.natural.receiver]),
      ),
    );
    natural.forEach((c, i) => {
      results.push([c, judgeNatural(c, done[i], got.get(c.name) ?? 0)]);
    });
  }

  let failed = 0;
  let inconclusive = 0;
  for (const [c, result] of results) {
    if (findLeak(JSON.stringify(result))) {
      inconclusive++;
      console.log(
        `INCONCLUSIVE  ${c.name}: its output names this machine or its user, so it isn't printed.`,
      );
      continue;
    }
    if (result.status !== 'ok') {
      inconclusive++;
      console.log(`INCONCLUSIVE  ${c.name}: ${result.message}`);
      continue;
    }
    const failures = result.checks.filter((check) => !check.ok);
    const summary = result.note
      ? `(${result.checks.length} checks, ${result.note})`
      : `(${result.checks.length} checks, ${result.requests} request${result.requests === 1 ? '' : 's'})`;
    if (failures.length === 0) {
      console.log(`PASS          ${c.name}  ${summary}`);
    } else {
      failed++;
      console.log(`FAIL          ${c.name}  ${summary}`);
      for (const f of failures) {
        console.log(`    ${f.name}${f.detail ? `: ${f.detail}` : ''}`);
      }
    }
  }
  console.log();
  if (inconclusive > 0) {
    console.log(`INCONCLUSIVE: ${inconclusive} of ${results.length} cases.`);
    return INCONCLUSIVE;
  }
  if (failed > 0) {
    console.log(`FAIL: ${failed} of ${results.length} cases.`);
    return 1;
  }
  console.log(`PASS: ${results.length} cases.`);
  return 0;
}

/**
 * Receivers for the exit cases, in the driver so that they don't keep a
 * worker alive: one that answers, one that accepts connections and never
 * answers, and a port nothing listens on. The two that listen count the
 * requests each worker sent them, by the worker's path; nothing can see a
 * connection refused at the third.
 */
async function naturalReceivers(receivers) {
  const got = new Map();
  const listen = async (handler) => {
    const server = http.createServer((req, res) => {
      const name = /^\/w\/([^/]+)\//.exec(req.url ?? '')?.[1] ?? '?';
      got.set(name, (got.get(name) ?? 0) + 1);
      handler(req, res);
    });
    receivers.push(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return server.address().port;
  };
  const answers = await listen((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end('{}');
    });
  });
  const hangs = await listen((req) => {
    req.resume();
  });
  const unused = http.createServer();
  await new Promise((resolve) => unused.listen(0, '127.0.0.1', resolve));
  const none = unused.address().port;
  await new Promise((resolve) => unused.close(resolve));
  return {ports: {answers, hangs, none}, got};
}

/**
 * The exit cases' verdict. The handler's time is the worker's, on its
 * performance.now(); the time to exit is the driver's, on its own, from the
 * worker's note that the handler returned to its `exit` event.
 */
function judgeNatural(c, result, requests) {
  if (result.status !== 'ok') return result;
  const checks = [...result.checks];
  const {order, receiver} = c.natural;
  const handlerMs = result.handlerMs;
  const check = (name, ok, detail) => checks.push({name, ok: !!ok, detail});
  const most = HANDLER_LIMIT_MS + HANDLER_MARGIN_MS;
  if (receiver === 'hangs') {
    const least = HANDLER_LIMIT_MS - TIMER_SLACK_MS;
    check(
      `the shutdown handler waited out its ${HANDLER_LIMIT_MS} ms limit and returned within ${HANDLER_MARGIN_MS} ms after it`,
      handlerMs >= least && handlerMs <= most,
      `${handlerMs.toFixed(1)} ms`,
    );
  } else {
    check(
      `the shutdown handler returned within ${HANDLER_LIMIT_MS} ms plus ${HANDLER_MARGIN_MS} ms`,
      handlerMs <= most,
      `${handlerMs.toFixed(1)} ms`,
    );
  }
  if (receiver !== 'none') {
    // The requests the worker made in all, whatever part of it made them and
    // whatever they carried: at least one, or two when the Delta extension's
    // handler runs after this one's.
    const expected = order === 'after' ? 2 : 1;
    check(
      `the worker sent at least ${expected} request(s)`,
      requests >= expected,
      `${requests}`,
    );
  }
  // From when the driver read the worker's line that the handler returned
  // to the worker's `exit` event, both on the driver's clock.
  const bound = EXIT_BOUND_MS[receiver];
  const returned = result.handlerReturnedAt;
  const exitMs =
    returned === undefined ? undefined : result.exitedAt - returned;
  check(
    "the driver read the worker's line that the handler returned before its exit",
    result.lineBeforeExit === true && exitMs !== undefined && exitMs >= 0,
    `line ${result.lineBeforeExit ? 'before' : 'not before'} exit, ${exitMs === undefined ? '?' : Math.round(exitMs)} ms`,
  );
  check(
    `the worker exited by itself within ${bound} ms of the driver reading that line`,
    result.exitCode === 0 &&
      exitMs !== undefined &&
      exitMs >= 0 &&
      exitMs <= bound,
    `exit ${result.exitCode} after ${exitMs === undefined ? '?' : Math.round(exitMs)} ms`,
  );
  return {
    ...result,
    checks,
    requests,
    note: `handler ${handlerMs.toFixed(1)} ms, exit ${exitMs === undefined ? '?' : Math.round(exitMs)} ms after it, ${receiver === 'none' ? 'requests not observable' : `${requests} request(s)`}`,
  };
}

/** A bin folder with the one command the pipeline's tags run, `git`. */
function makeTools(scratch) {
  const git = spawnSync('sh', ['-c', 'command -v git'], {
    encoding: 'utf8',
    env: cleanEnv(),
  });
  if (git.status !== 0) throw new Error('git is needed and was not found.');
  const bin = path.join(scratch, 'bin');
  fs.mkdirSync(bin);
  // It notes each run where the worker says, so a case can tell whether
  // the extension ran git.
  fs.writeFileSync(
    path.join(bin, 'git'),
    `#!/bin/sh\n[ -n "$CHECK_GIT_LOG" ] && echo run >> "$CHECK_GIT_LOG"\nexec '${git.stdout.trim()}' "$@"\n`,
    {mode: 0o755},
  );
  return bin;
}

/** Kills a worker and anything it started. */
function killGroup(child) {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

function runWorker(c, scratch, bin, running, port) {
  const work = path.join(scratch, c.name);
  fs.mkdirSync(work);
  const out = path.join(work, 'result.json');
  const env = {
    PATH: bin,
    HOME: path.join(work, 'home'),
    XDG_CONFIG_HOME: path.join(work, 'xdg'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    CHECK_GIT_LOG: path.join(work, 'git-runs.log'),
    TZ: 'UTC',
  };
  const args = [SELF, '--worker', c.name, work];
  if (port !== undefined) args.push(String(port));
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      running.delete(child);
      resolve(result);
    };
    let child;
    try {
      child = spawn(process.execPath, args, {
        env,
        cwd: work,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
    } catch (error) {
      resolve({
        status: 'unusable',
        message: `the worker didn't start: ${scrubText(String(error?.message ?? error))}`,
      });
      return;
    }
    running.add(child);
    let stderr = '';
    let stdout = '';
    let exitedAt;
    let handlerReturnedAt;
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    // An exit case's worker notes on its stdout when the handler returned.
    child.stdout.on('data', (d) => {
      stdout += d;
      if (handlerReturnedAt === undefined && stdout.includes(RETURNED))
        handlerReturnedAt = performance.now();
    });
    const timer = setTimeout(() => killGroup(child), 120_000);
    child.on('error', (error) =>
      finish({
        status: 'unusable',
        message: `the worker didn't start: ${scrubText(String(error?.message ?? error))}`,
      }),
    );
    let lineBeforeExit = false;
    child.on('exit', () => {
      exitedAt = performance.now();
      lineBeforeExit = handlerReturnedAt !== undefined;
    });
    child.on('close', (code, signal) => {
      const why = signal ? `killed by ${signal}` : `exit ${code}`;
      const tail = scrubText(stderr.trim().split('\n').slice(-3).join(' | '));
      if (code !== 0 || !fs.existsSync(out)) {
        finish({
          status: 'unusable',
          message: `the worker failed (${why})${tail ? `: ${tail}` : ''}`,
        });
        return;
      }
      try {
        const result = JSON.parse(fs.readFileSync(out, 'utf8'));
        if (!Array.isArray(result.checks)) throw new Error('no checks');
        finish({
          status: 'ok',
          ...result,
          exitedAt,
          handlerReturnedAt,
          lineBeforeExit,
          exitCode: code,
        });
      } catch (error) {
        finish({
          status: 'unusable',
          message: `the worker's result isn't readable (${scrubText(String(error?.message ?? error))})`,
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
  return sensitiveWords().some((word) => lower.includes(word.toLowerCase()));
}

function scrubText(text) {
  let out = text;
  for (const word of sensitiveWords().sort((a, b) => b.length - a.length)) {
    out = out.split(word).join('<local>');
  }
  return out;
}

// ── Entries and what they should give ───────────────────────────────────────
//
// Each step is an entry (given to the bus as a frozen object, as the Delta
// extension gives it) and the measurements expected from it, as
// [metric, pi.delta.* attributes besides the role, value]. `role` is
// `session` unless the entry has `subagent`.

const S = 'session';
const SUB = 'subagent';
let entryNumber = 0;

function entry(type, fields = {}, {session = 'sess-1', subagent} = {}) {
  return {
    v: 1,
    n: ++entryNumber,
    time: '2026-01-01T00:00:00.000Z',
    pid: 4242,
    session,
    ...(subagent ? {subagent} : {}),
    type,
    ...fields,
  };
}

const counted = (type, role = S) => [
  'pi.delta.entries',
  {'pi.delta.role': role, 'pi.delta.entry.type': type},
  1,
];
const m = (metric, attrs, value, role = S) => [
  metric,
  {'pi.delta.role': role, ...attrs},
  value,
];
const queued = (at, value, role = S) =>
  m('pi.delta.records.queued', {'pi.delta.records.noted_at': at}, value, role);
const command = (name, ok, extra, seconds, role = S) =>
  m(
    'pi.delta.command.duration',
    {'pi.delta.command': name, 'pi.delta.command.ok': ok, ...extra},
    seconds,
    role,
  );
const change = (from, to, role = S) =>
  m(
    'pi.delta.connection.changes',
    {'pi.delta.connection.from': from, 'pi.delta.connection.to': to},
    1,
    role,
  );

/** Every documented type, for one session and one subagent. */
function documentedSteps() {
  const sub = {subagent: 'sub-1'};
  return [
    [
      entry('start', {
        role: 'session',
        thread: 'th-1',
        paused: false,
        recovered: false,
        orphans: 0,
        queued: 3,
        acked: 5,
        handed: 8,
      }),
      [
        counted('start'),
        m('pi.delta.starts', {'pi.delta.start.recovered': false}, 1),
        queued('start', 3),
      ],
    ],
    [
      entry('mode', {mode: 'private', from: 'settings', mountable: true}),
      [counted('mode')],
    ],
    [
      entry('state', {
        shown: 'connecting',
        conn: 'connecting',
        paused: false,
        pausing: false,
        files: 'off',
        error: false,
        queued: 3,
      }),
      [counted('state'), change('none', 'connecting'), queued('state', 3)],
    ],
    [
      entry('state', {shown: 'connected', conn: 'connected', error: false}),
      [counted('state'), change('connecting', 'connected')],
    ],
    [
      entry('state', {
        shown: 'connected',
        conn: 'connected',
        files: 'mounted',
        error: false,
        queued: 0,
      }),
      [counted('state'), queued('state', 0)],
    ],
    [
      entry('state', {
        shown: 'offline',
        conn: 'offline',
        error: true,
        errorCode: 'disconnected',
        queued: 4,
      }),
      [
        counted('state'),
        change('connected', 'offline'),
        m('pi.delta.state.errors', {'pi.delta.error.code': 'disconnected'}, 1),
        queued('state', 4),
      ],
    ],
    [
      entry('state', {
        shown: 'offline',
        conn: 'offline',
        files: 'failed',
        error: true,
        errorCode: 'disconnected',
        queued: 5,
      }),
      [counted('state'), queued('state', 5)],
    ],
    [
      entry('retry', {what: 'connect', ms: 2000, attempt: 1}),
      [
        counted('retry'),
        m('pi.delta.retry.wait', {'pi.delta.retry.what': 'connect'}, 2),
      ],
    ],
    [
      entry('retry', {what: 'mount_restart', ms: 500, attempt: 2}),
      [
        counted('retry'),
        m('pi.delta.retry.wait', {'pi.delta.retry.what': 'mount_restart'}, 0.5),
      ],
    ],
    [
      entry('state', {shown: 'connected', conn: 'connected', error: false}),
      [counted('state'), change('offline', 'connected')],
    ],
    [
      entry('state', {
        shown: 'error',
        conn: 'error',
        error: true,
        errorCode: 'auth_unknown',
      }),
      [
        counted('state'),
        change('connected', 'error'),
        m('pi.delta.state.errors', {'pi.delta.error.code': 'auth_unknown'}, 1),
      ],
    ],
    [
      entry('state', {shown: 'error', conn: 'error', error: true}),
      [
        counted('state'),
        m('pi.delta.state.errors', {'pi.delta.error.code': 'none'}, 1),
      ],
    ],
    [
      entry('command', {command: 'thread create', ms: 120, ok: true}),
      [counted('command'), command('thread create', true, {}, 0.12)],
    ],
    [
      entry('command', {
        command: 'thread share',
        ms: 340,
        ok: false,
        code: 'not_visible',
        retryable: false,
      }),
      [
        counted('command'),
        command(
          'thread share',
          false,
          {
            'pi.delta.error.code': 'not_visible',
            'pi.delta.error.retryable': false,
          },
          0.34,
        ),
      ],
    ],
    [
      entry('command', {
        command: 'thread status',
        ms: 50,
        ok: false,
        code: 'rate_limited',
        retryable: true,
      }),
      [
        counted('command'),
        command(
          'thread status',
          false,
          {
            // Not a code the extension keeps.
            'pi.delta.error.code': 'other',
            'pi.delta.error.retryable': true,
          },
          0.05,
        ),
      ],
    ],
    [
      entry('command', {command: 'thread fly', ms: 10, ok: false}),
      [
        counted('command'),
        command('other', false, {'pi.delta.error.code': 'none'}, 0.01),
      ],
    ],
    [
      entry('process', {
        process: 'watch',
        event: 'start',
        childPid: 123,
        thread: 'th-1',
      }),
      [counted('process')],
    ],
    [
      entry('process', {
        process: 'watch',
        event: 'error',
        childPid: 123,
        code: 'internal',
        retryable: true,
      }),
      [
        counted('process'),
        m(
          'pi.delta.process.errors',
          {
            'pi.delta.process': 'watch',
            'pi.delta.error.code': 'internal',
            'pi.delta.error.retryable': true,
          },
          1,
        ),
      ],
    ],
    [
      entry('process', {
        process: 'watch',
        event: 'exit',
        childPid: 123,
        exitCode: 1,
        ms: 65_000,
        asked: false,
        answeredThrough: 7,
      }),
      [
        counted('process'),
        m(
          'pi.delta.process.duration',
          {
            'pi.delta.process': 'watch',
            'pi.delta.process.asked': false,
            'pi.delta.process.status': 'exit_nonzero',
            'pi.delta.error.code': 'none',
          },
          65,
        ),
      ],
    ],
    [
      entry('process', {
        process: 'append',
        event: 'stop',
        childPid: 124,
        how: 'end_input',
      }),
      [counted('process')],
    ],
    [
      entry('process', {
        process: 'append',
        event: 'exit',
        childPid: 124,
        exitCode: 0,
        ms: 1_200_000,
        asked: true,
        receipts: {recorded: 4, duplicate: 0, fenced: 1, other: 0},
        answeredThrough: 9,
      }),
      [
        counted('process'),
        m(
          'pi.delta.process.duration',
          {
            'pi.delta.process': 'append',
            'pi.delta.process.asked': true,
            'pi.delta.process.status': 'exit_zero',
            'pi.delta.error.code': 'none',
          },
          1200,
        ),
      ],
    ],
    [
      entry('process', {
        process: 'mount',
        event: 'exit',
        childPid: 125,
        signal: 'SIGKILL',
        ms: 500,
        asked: false,
      }),
      [
        counted('process'),
        m(
          'pi.delta.process.duration',
          {
            'pi.delta.process': 'mount',
            'pi.delta.process.asked': false,
            'pi.delta.process.status': 'signal',
            'pi.delta.error.code': 'none',
          },
          0.5,
        ),
      ],
    ],
    [
      entry('process', {
        process: 'mount',
        event: 'exit',
        code: 'ENOENT',
        ms: 3,
        asked: false,
      }),
      [
        counted('process'),
        m(
          'pi.delta.process.duration',
          {
            'pi.delta.process': 'mount',
            'pi.delta.process.asked': false,
            'pi.delta.process.status': 'none',
            'pi.delta.error.code': 'ENOENT',
          },
          0.003,
        ),
      ],
    ],
    [
      entry('refused', {sequence: 9, turn: 3}),
      [counted('refused'), m('pi.delta.records.refused', {}, 1)],
    ],
    [
      entry('caught', {
        where: 'journal-write',
        name: 'Error',
        code: 'EACCES',
        at: 'journal.ts:12',
      }),
      [
        counted('caught'),
        m(
          'pi.delta.errors.caught',
          {
            'pi.delta.caught.where': 'journal-write',
            'pi.delta.error.code': 'EACCES',
          },
          1,
        ),
      ],
    ],
    [
      entry('caught', {where: 'delta-connect-failed', name: 'TypeError'}),
      [
        counted('caught'),
        m(
          'pi.delta.errors.caught',
          {
            'pi.delta.caught.where': 'delta-connect-failed',
            'pi.delta.error.code': 'none',
          },
          1,
        ),
      ],
    ],
    [
      entry('caught', {where: 'Has Spaces', code: 'bad code!'}),
      [
        counted('caught'),
        m(
          'pi.delta.errors.caught',
          {'pi.delta.caught.where': 'other', 'pi.delta.error.code': 'other'},
          1,
        ),
      ],
    ],
    [
      entry('turn_wait', {event: 'set', from: 10}),
      [
        counted('turn_wait'),
        m(
          'pi.delta.turn_waits',
          {
            'pi.delta.turn_wait.event': 'set',
            'pi.delta.turn_wait.reason': 'none',
          },
          1,
        ),
      ],
    ],
    [
      entry('turn_wait', {event: 'end', from: 10, reason: 'idle'}),
      [
        counted('turn_wait'),
        m(
          'pi.delta.turn_waits',
          {
            'pi.delta.turn_wait.event': 'end',
            'pi.delta.turn_wait.reason': 'idle',
          },
          1,
        ),
      ],
    ],
    [
      entry('takeover', {by: 'self', turn: 4}),
      [
        counted('takeover'),
        m('pi.delta.takeovers', {'pi.delta.takeover.by': 'self'}, 1),
      ],
    ],
    [
      entry('takeover', {by: 'other', turn: 5}),
      [
        counted('takeover'),
        m('pi.delta.takeovers', {'pi.delta.takeover.by': 'other'}, 1),
      ],
    ],
    [
      entry('rerecord', {from: 11, records: 6, marked: 2}),
      [counted('rerecord'), m('pi.delta.rerecord.records', {}, 6)],
    ],
    [
      entry('generation', {generation: 2, reason: 'sequence_gap'}),
      [
        counted('generation'),
        m(
          'pi.delta.thread.moves',
          {'pi.delta.thread.move.reason': 'sequence_gap'},
          1,
        ),
      ],
    ],
    [
      entry('pause', {event: 'asked'}),
      [
        counted('pause'),
        m('pi.delta.pauses', {'pi.delta.pause.event': 'asked'}, 1),
      ],
    ],
    [
      entry('pause', {event: 'sending_stopped', left: 3}),
      [
        counted('pause'),
        m('pi.delta.pauses', {'pi.delta.pause.event': 'sending_stopped'}, 1),
      ],
    ],
    [
      entry('orphans', {
        of: 'own',
        found: 2,
        exited: 1,
        notDelta: 0,
        unknown: 0,
        stopped: 1,
        killed: 0,
        running: 0,
      }),
      [
        counted('orphans'),
        m('pi.delta.orphans.found', {'pi.delta.orphans.of': 'own'}, 2),
        m(
          'pi.delta.orphans',
          {'pi.delta.orphans.of': 'own', 'pi.delta.orphans.outcome': 'exited'},
          1,
        ),
        m(
          'pi.delta.orphans',
          {'pi.delta.orphans.of': 'own', 'pi.delta.orphans.outcome': 'stopped'},
          1,
        ),
      ],
    ],
    [
      entry('log', {dropped: 7}),
      [counted('log'), m('pi.delta.log.dropped', {}, 7)],
    ],
    [entry('log', {rotated: true}), [counted('log')]],
    // A recorded subagent's entries, counted apart by role.
    [
      entry(
        'start',
        {role: 'subagent', thread: 'th-2', recovered: true, queued: 0},
        sub,
      ),
      [
        counted('start', SUB),
        m('pi.delta.starts', {'pi.delta.start.recovered': true}, 1, SUB),
        queued('start', 0, SUB),
      ],
    ],
    [
      entry(
        'state',
        {shown: 'connected', conn: 'connected', error: false, queued: 1},
        sub,
      ),
      [
        counted('state', SUB),
        change('none', 'connected', SUB),
        queued('state', 1, SUB),
      ],
    ],
    [
      entry(
        'command',
        {
          command: 'thread create',
          ms: 80,
          ok: false,
          code: 'not_visible',
          retryable: false,
          child: true,
        },
        sub,
      ),
      [
        counted('command', SUB),
        command(
          'thread create',
          false,
          {
            'pi.delta.error.code': 'not_visible',
            'pi.delta.error.retryable': false,
          },
          0.08,
          SUB,
        ),
      ],
    ],
    [
      entry('exit', {step: 'begin', waitMs: 3000, queued: 1}, sub),
      [counted('exit', SUB), queued('exit_begin', 1, SUB)],
    ],
    [
      entry('exit', {step: 'end', ms: 2, totalMs: 10, queued: 0}, sub),
      [
        counted('exit', SUB),
        m(
          'pi.delta.exit.step.duration',
          {'pi.delta.exit.step': 'end'},
          0.002,
          SUB,
        ),
        m('pi.delta.exit.duration', {}, 0.01, SUB),
        queued('exit_end', 0, SUB),
      ],
    ],
  ];
}

/**
 * Codes and places in and out of the extension's fixed lists: those out of
 * them, including ones shaped like a code or a place, are `other`.
 */
function vocabularySteps() {
  const failed = (code, kept) => [
    entry('command', {command: 'worktree list', ms: 1, ok: false, code}),
    [
      counted('command'),
      command(
        'worktree list',
        false,
        {'pi.delta.error.code': kept ? code : 'other'},
        0.001,
      ),
    ],
  ];
  const caught = (where, kept) => [
    entry('caught', {where, code: 'EPIPE'}),
    [
      counted('caught'),
      m(
        'pi.delta.errors.caught',
        {
          'pi.delta.caught.where': kept ? where : 'other',
          'pi.delta.error.code': 'EPIPE',
        },
        1,
      ),
    ],
  ];
  return [
    failed('worktree_conflict', true),
    failed('ENOSPC', true),
    failed('sess_42', false),
    failed('thread_abc123', false),
    failed('stopped', true),
    failed('cloud_request_failed', true),
    failed('app_unavailable', true),
    caught('fence-mark', true),
    caught('delta-journal-write-failed', true),
    caught('session-1234', false),
  ];
}

/** Entries of a shape the extension doesn't expect. */
function malformedSteps() {
  const unknown = [counted('unknown')];
  const throwing = new Proxy(
    {},
    {
      get() {
        throw new Error('a getter that throws');
      },
      has() {
        throw new Error('a trap that throws');
      },
    },
  );
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const getterOnType = {v: 1, session: 'sess-1'};
  Object.defineProperty(getterOnType, 'type', {
    get() {
      throw new Error('type getter throws');
    },
    enumerable: true,
  });
  return [
    [null, unknown],
    [undefined, unknown],
    [42, unknown],
    ['state', unknown],
    [['state'], unknown],
    [{}, unknown],
    [{...entry('state', {conn: 'offline'}), v: 2}, unknown],
    [{...entry('state', {conn: 'offline'}), v: '1'}, unknown],
    [entry('nonsense'), unknown],
    [{...entry('state'), type: 7}, unknown],
    [throwing, []],
    [revoked.proxy, []],
    [getterOnType, []],
    [
      entry('command', {command: 'thread create', ms: '12', ok: false}),
      [counted('command')],
    ],
    [
      entry('command', {command: 'thread create', ms: 5, ok: 'no'}),
      [counted('command')],
    ],
    [entry('retry', {what: 'connect', ms: -5}), [counted('retry')]],
    [
      entry('retry', {what: '<script>', ms: 1000}),
      [
        counted('retry'),
        m('pi.delta.retry.wait', {'pi.delta.retry.what': 'other'}, 1),
      ],
    ],
    [
      entry('exit', {step: 'flush', ms: Number.NaN, left: 'many'}),
      [counted('exit')],
    ],
    [
      entry('process', {process: 'append', event: 'exit', asked: 'yes', ms: 5}),
      [counted('process')],
    ],
    [
      entry('process', {process: 'telnet', event: 'boom'}),
      [counted('process')],
    ],
    [
      entry('rerecord', {records: Number.POSITIVE_INFINITY}),
      [counted('rerecord')],
    ],
    [
      entry('orphans', {of: 'aliens', found: -1, killed: 'x'}),
      [counted('orphans')],
    ],
    [entry('log', {dropped: 0}), [counted('log')]],
    [
      entry('takeover', {by: {nested: true}}),
      [
        counted('takeover'),
        m('pi.delta.takeovers', {'pi.delta.takeover.by': 'other'}, 1),
      ],
    ],
    // An unknown connection state is `other`, and a change from the last.
    [
      entry('state', {conn: 'weird_state'}),
      [counted('state'), change('error', 'other')],
    ],
    // Without IDs, a state entry changes no controller's state.
    [entry('state', {conn: 'offline', subagent: 123}), [counted('state')]],
    [
      {...entry('state', {conn: 'offline'}), session: 'x'.repeat(129)},
      [counted('state')],
    ],
  ];
}

/** pi's exit, as the Delta extension notes it for the session. */
function exitSteps(session = 'sess-1') {
  const step = (name, ms) =>
    m('pi.delta.exit.step.duration', {'pi.delta.exit.step': name}, ms);
  const e = (fields) => entry('exit', fields, {session});
  return [
    [
      e({step: 'begin', waitMs: 3000, queued: 2}),
      [counted('exit'), queued('exit_begin', 2)],
    ],
    [e({step: 'captures', ms: 5}), [counted('exit'), step('captures', 0.005)]],
    [
      e({step: 'flush', ms: 1500, left: 2, owed: true}),
      [
        counted('exit'),
        step('flush', 1.5),
        m('pi.delta.exit.records_left', {'pi.delta.exit.owed': true}, 2),
      ],
    ],
    [e({step: 'commands', ms: 30}), [counted('exit'), step('commands', 0.03)]],
    [e({step: 'teardown', ms: 4}), [counted('exit'), step('teardown', 0.004)]],
    [e({step: 'stopping', ms: 200}), [counted('exit'), step('stopping', 0.2)]],
    [e({step: 'reads', ms: 1}), [counted('exit'), step('reads', 0.001)]],
    [
      e({step: 'end', ms: 1, totalMs: 1741, queued: 2}),
      [
        counted('exit'),
        step('end', 0.001),
        m('pi.delta.exit.duration', {}, 1.741),
        queued('exit_end', 2),
      ],
    ],
  ];
}

// What the extension allows: each metric's pi.delta.* attribute
// keys and their values. The codes and places are copied from the
// extension's lists on purpose: a value added there must be added here too.
const ROLE = ['session', 'subagent'];
const CODE = [
  ...['append_exited', 'append_start_failed', 'auth_unknown', 'cwd_missing'],
  ...['failed', 'mount_timeout', 'no_producer_state', 'not_installed'],
  ...['spawn_failed', 'stopped', 'timeout', 'unexpected_output', 'unknown'],
  ...['unparsable', 'watch_exited', 'watch_timeout', 'invalid_reference'],
  ...['not_shared', 'not_visible', 'reload_required', 'sequence_gap'],
  ...['unknown_command', 'checkout_inactive', 'disconnected'],
  ...['identity_mismatch', 'internal', 'invalid_record', 'invalid_request'],
  ...['not_permitted', 'worktree_conflict', 'app_unavailable'],
  ...['cloud_request_failed', 'EACCES', 'EAGAIN', 'EBUSY'],
  ...['ECONNRESET', 'EDQUOT', 'EEXIST', 'EIO', 'EISDIR', 'EMFILE'],
  ...['ENAMETOOLONG', 'ENFILE', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'EPERM'],
  ...['EPIPE', 'EROFS', 'ETIMEDOUT', 'none', 'other'],
];
const WHERE = [
  ...['delta-cleanup-failed', 'delta-connect-failed'],
  ...['delta-could-not-start-a-new-thread', 'delta-extension-error'],
  ...['delta-journal-compaction-failed', 'delta-journal-write-failed'],
  ...['delta-mount-failed', 'delta-pause-failed', 'delta-reconnect-failed'],
  ...['delta-setup-failed', 'delta-state-write-failed'],
  ...['delta-teardown-failed', 'delta-thread-creation-failed'],
  ...['delta-watch-failed', 'delta-worktree-attach-failed', 'fence-mark'],
  ...['journal-write', 'other'],
];
const BOOL = [true, false];
const TYPES = [
  'start',
  'mode',
  'state',
  'command',
  'process',
  'refused',
  'caught',
  'exit',
  'retry',
  'turn_wait',
  'takeover',
  'rerecord',
  'generation',
  'pause',
  'orphans',
  'log',
];
const CONN = [
  'starting',
  'manual',
  'idle',
  'connecting',
  'connected',
  'offline',
  'paused',
  'signed_out',
  'incompatible',
  'error',
  'not_installed',
  'inactive',
  'stopped',
  'other',
];
const COMMANDS = [
  'thread contract',
  'auth status',
  'org current',
  'thread create',
  'thread status',
  'thread share',
  'thread unshare',
  'thread invite',
  'worktree list',
  'worktree create',
  'worktree attach',
  'worktree detach',
  'thread capture start',
  'thread capture stop',
  'other',
];
const PROC = ['append', 'watch', 'mount', 'other'];
const ALLOWED = {
  'pi.delta.entries': {'pi.delta.entry.type': [...TYPES, 'unknown']},
  'pi.delta.connection.changes': {
    'pi.delta.connection.from': [...CONN, 'none'],
    'pi.delta.connection.to': CONN,
  },
  'pi.delta.retry.wait': {
    'pi.delta.retry.what': [
      'connect',
      'watch',
      'send',
      'mount',
      'mount_restart',
      'other',
    ],
  },
  'pi.delta.state.errors': {'pi.delta.error.code': CODE},
  'pi.delta.command.duration': {
    'pi.delta.command': COMMANDS,
    'pi.delta.command.ok': BOOL,
    'pi.delta.error.code': CODE,
    'pi.delta.error.retryable': BOOL,
  },
  'pi.delta.records.queued': {
    'pi.delta.records.noted_at': ['start', 'state', 'exit_begin', 'exit_end'],
  },
  'pi.delta.exit.step.duration': {
    'pi.delta.exit.step': [
      'captures',
      'flush',
      'commands',
      'teardown',
      'stopping',
      'reads',
      'end',
      'other',
    ],
  },
  'pi.delta.exit.duration': {},
  'pi.delta.exit.records_left': {'pi.delta.exit.owed': BOOL},
  'pi.delta.process.duration': {
    'pi.delta.process': PROC,
    'pi.delta.process.asked': BOOL,
    'pi.delta.process.status': ['exit_zero', 'exit_nonzero', 'signal', 'none'],
    'pi.delta.error.code': CODE,
  },
  'pi.delta.process.errors': {
    'pi.delta.process': PROC,
    'pi.delta.error.code': CODE,
    'pi.delta.error.retryable': BOOL,
  },
  'pi.delta.records.refused': {},
  'pi.delta.errors.caught': {
    'pi.delta.caught.where': WHERE,
    'pi.delta.error.code': CODE,
  },
  'pi.delta.starts': {'pi.delta.start.recovered': BOOL},
  'pi.delta.takeovers': {'pi.delta.takeover.by': ['self', 'other']},
  'pi.delta.rerecord.records': {},
  'pi.delta.thread.moves': {
    'pi.delta.thread.move.reason': [
      'journal_lost',
      'state_lost',
      'sequence_gap',
      'other',
    ],
  },
  'pi.delta.turn_waits': {
    'pi.delta.turn_wait.event': ['set', 'end', 'other'],
    'pi.delta.turn_wait.reason': [
      'idle',
      'own_run',
      'new_thread',
      'none',
      'other',
    ],
  },
  'pi.delta.pauses': {
    'pi.delta.pause.event': [
      'asked',
      'takes_effect',
      'sending_stopped',
      'resumed',
      'other',
    ],
  },
  'pi.delta.orphans.found': {'pi.delta.orphans.of': ['own', 'others', 'other']},
  'pi.delta.orphans': {
    'pi.delta.orphans.of': ['own', 'others', 'other'],
    'pi.delta.orphans.outcome': [
      'exited',
      'not_delta',
      'unknown',
      'stopped',
      'killed',
      'running',
    ],
  },
  'pi.delta.log.dropped': {},
};

// ── Worker ──────────────────────────────────────────────────────────────────

// Each metric's instrument kind (as OTLP has it), unit and, for
// histograms, bucket bounds, named here rather than read from what arrives.
const SECONDS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120,
];
const WAITS = [0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600, 1800, 3600];
const LIFETIMES = [
  0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10, 30, 60, 300, 600, 1800, 3600, 7200,
  14400, 28800, 86400,
];
const RECORDS = [0, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000];
const SPEC = {
  'pi.delta.entries': ['sum', '{entry}'],
  'pi.delta.connection.changes': ['sum', '{change}'],
  'pi.delta.retry.wait': ['histogram', 's', WAITS],
  'pi.delta.state.errors': ['sum', '{error}'],
  'pi.delta.command.duration': ['histogram', 's', SECONDS],
  'pi.delta.records.queued': ['histogram', '{record}', RECORDS],
  'pi.delta.exit.step.duration': ['histogram', 's', SECONDS],
  'pi.delta.exit.duration': ['histogram', 's', SECONDS],
  'pi.delta.exit.records_left': ['histogram', '{record}', RECORDS],
  'pi.delta.process.duration': ['histogram', 's', LIFETIMES],
  'pi.delta.process.errors': ['sum', '{error}'],
  'pi.delta.records.refused': ['sum', '{record}'],
  'pi.delta.errors.caught': ['sum', '{error}'],
  'pi.delta.starts': ['sum', '{start}'],
  'pi.delta.takeovers': ['sum', '{takeover}'],
  'pi.delta.rerecord.records': ['histogram', '{record}', RECORDS],
  'pi.delta.thread.moves': ['sum', '{move}'],
  'pi.delta.turn_waits': ['sum', '{event}'],
  'pi.delta.pauses': ['sum', '{event}'],
  'pi.delta.orphans.found': ['sum', '{process}'],
  'pi.delta.orphans': ['sum', '{process}'],
  'pi.delta.log.dropped': ['sum', '{entry}'],
};

/**
 * The worker reads settings from wherever HOME and XDG_CONFIG_HOME point and
 * would use any AGENTO11Y_*, SIGIL_* or OTEL_* variable it finds, so it only
 * runs in the environment the driver makes. Reports names, never values.
 */
function refuseUnlessIsolated(work) {
  const problems = [];
  const inside = (p) => {
    if (!p || !path.isAbsolute(p)) return false;
    const rel = path.relative(path.resolve(work), path.resolve(p));
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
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
      `The worker refuses to run: ${problems.join('; ')}. Run check-delta-telemetry.mjs without --worker.`,
    );
    process.exit(INCONCLUSIVE);
  }
}

/** Sets the case's made-up settings, with {A}, {B} and {STUB} filled in. */
function applySettings(c, ports, stubPath) {
  const sub = (text) =>
    text
      .replaceAll('{A}', String(ports.A))
      .replaceAll('{B}', String(ports.B))
      .replaceAll('{STUB}', stubPath);
  for (const [key, value] of Object.entries(c.env)) {
    process.env[key] = sub(value);
  }
  return sub;
}

/**
 * Resolves the extension's import of the shared pipeline to a wrapper that
 * counts `createPipeline` calls in globalThis[PIPELINES].
 */
function countPipelines(work) {
  const wrapper = path.join(work, 'pipeline-wrapper.mjs');
  fs.writeFileSync(
    wrapper,
    [
      `import {createPipeline as real} from ${JSON.stringify(pathToFileURL(PIPELINE).href)};`,
      `const key = Symbol.for('check-delta-telemetry.pipelines');`,
      'export function createPipeline(...args) {',
      '  globalThis[key] = (globalThis[key] ?? 0) + 1;',
      '  return real(...args);',
      '}',
      '',
    ].join('\n'),
  );
  const extension = pathToFileURL(EXTENSION).href;
  registerHooks({
    resolve(specifier, context, next) {
      if (
        specifier === './lib/agento11y-pipeline.ts' &&
        context.parentURL?.startsWith(extension)
      ) {
        return {url: pathToFileURL(wrapper).href, shortCircuit: true};
      }
      return next(specifier, context);
    },
  });
  globalThis[PIPELINES] = 0;
  return () => globalThis[PIPELINES];
}

/** The stand-in for pi's `on`, around one load of the extension. */
async function loadExtension(bus, copy, cwd) {
  const url = `${pathToFileURL(EXTENSION).href}?copy=${copy}`;
  const factory = (await import(url)).default;
  const handlers = new Map();
  const unexpected = new Set();
  const api = {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    },
    events: {on: bus.on, emit: bus.emit},
  };
  const pi = new Proxy(api, {
    get(target, key) {
      if (!(key in target)) unexpected.add(String(key));
      return target[key];
    },
  });
  await factory(pi);
  return {
    unexpected,
    fire: async (event, payload) => {
      for (const handler of handlers.get(event) ?? []) {
        await handler(payload, {cwd});
      }
    },
  };
}

/** A bus that calls listeners directly and notes any that throws. */
function makeBus(state) {
  const listeners = new Map();
  return {
    on(channel, fn) {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel).add(fn);
      return () => listeners.get(channel)?.delete(fn);
    },
    emit(channel, data) {
      for (const fn of [...(listeners.get(channel) ?? [])]) {
        state.inListener = true;
        try {
          const result = fn(data);
          if (result && typeof result.then === 'function') {
            result.then(undefined, (error) =>
              state.listenerProblems.push(
                `rejected: ${error?.message ?? error}`,
              ),
            );
          }
        } catch (error) {
          state.listenerProblems.push(`threw: ${error?.message ?? error}`);
        } finally {
          state.inListener = false;
        }
      }
    },
    count: (channel) => listeners.get(channel)?.size ?? 0,
  };
}

/**
 * An exit case: no receiver here and no process.exit, so the process ends
 * when the extension leaves nothing running. The only thing it changes is
 * setInterval, which it watches, unchanged, for the pipeline's export timer:
 * that timer is what shows the pipeline has started.
 */
async function naturalWorker(c, work, port) {
  applySettings(c, {A: port, B: port}, '');
  process.chdir(work);
  let pipelineStarted = false;
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms, ...rest) => {
    if (ms >= 5_000) pipelineStarted = true;
    return realSetInterval(fn, ms, ...rest);
  };
  const state = {inListener: false, listenerProblems: []};
  const bus = makeBus(state);
  const ext = await loadExtension(bus, 1, work);
  await ext.fire('session_start', {reason: 'startup'});
  const give = (steps) => {
    for (const [data] of steps) bus.emit(CHANNEL, deepFreeze(data));
  };
  give(documentedSteps());
  // The pipeline starts and records, as it would during a session.
  const waited = performance.now();
  while (!pipelineStarted && performance.now() - waited < 60_000)
    await new Promise((resolve) => setTimeout(resolve, 20));
  const checks = [
    {
      name: 'the pipeline started before shutdown',
      ok: pipelineStarted,
      detail: 'no export timer after 60 s',
    },
  ];
  const exit = exitSteps();
  const {order} = c.natural;
  if (order === 'first') give(exit);
  // A fresh turn of the event loop, so its clock is current when the
  // handler sets its timer.
  await new Promise((resolve) => setImmediate(resolve));
  const started = performance.now();
  await ext.fire('session_shutdown', {reason: 'quit'});
  const handlerMs = performance.now() - started;
  fs.writeSync(1, `${RETURNED}\n`);
  if (order === 'after') give(exit);
  if (order === 'no-end') give(exit.slice(0, 3));
  checks.push({
    name: 'no listener threw or rejected',
    ok: state.listenerProblems.length === 0,
    detail: state.listenerProblems.slice(0, 3).join('; '),
  });
  fs.writeFileSync(
    path.join(work, 'result.json'),
    JSON.stringify({checks, handlerMs}),
  );
}

async function worker([caseName, work, port]) {
  refuseUnlessIsolated(work);
  const c = CASES.find((x) => x.name === caseName);
  if (!c) {
    console.error(`Unknown case ${caseName}.`);
    process.exit(INCONCLUSIVE);
  }
  if (c.natural) {
    await naturalWorker(c, work, Number(port));
    return;
  }
  const checks = [];
  const check = (name, ok, detail) =>
    checks.push({name, ok: !!ok, ...(ok ? {} : {detail})});

  // Receivers: A gets what the settings point at; B must stay empty.
  const requests = [];
  const receive = (name) =>
    http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (d) => chunks.push(d));
      req.on('end', () => {
        let body;
        try {
          let raw = Buffer.concat(chunks);
          if (req.headers['content-encoding'] === 'gzip')
            raw = zlib.gunzipSync(raw);
          body = JSON.parse(raw.toString('utf8'));
        } catch {
          body = undefined;
        }
        requests.push({
          to: name,
          path: req.url,
          authorization: req.headers.authorization,
          body,
        });
        res.writeHead(200, {'content-type': 'application/json'});
        res.end('{}');
      });
    });
  const servers = {A: receive('A'), B: receive('B')};
  try {
    const ports = {};
    for (const [name, server] of Object.entries(servers)) {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      ports[name] = server.address().port;
    }
    await runCase(c, work, ports, requests, check);
  } catch (error) {
    check('scenario ran', false, scrubText(String(error?.stack ?? error)));
  } finally {
    for (const server of Object.values(servers)) {
      server.closeAllConnections();
      server.close();
    }
  }
  fs.writeFileSync(
    path.join(work, 'result.json'),
    JSON.stringify({checks, requests: requests.length}),
  );
  process.exit(0);
}

async function runCase(c, work, ports, requests, check) {
  const stubPath = path.join(work, 'agento11y-stub');
  const stubLog = path.join(work, 'stub.log');
  const sub = applySettings(c, ports, stubPath);
  fs.writeFileSync(
    stubPath,
    `#!/bin/sh\necho "$*" >> '${stubLog}'\nprintf '%s\\n' '${sub(JSON.stringify(c.stub ?? {running: false}))}'\n`,
    {mode: 0o755},
  );
  const stubCalls = () =>
    fs.existsSync(stubLog)
      ? fs.readFileSync(stubLog, 'utf8').split('\n').filter(Boolean)
      : [];

  // A git repository for the repo and branch tags.
  const repo = path.join(work, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) =>
    spawnSync(
      'git',
      [
        '-c',
        'user.name=check',
        '-c',
        'user.email=check@example.invalid',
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
  const pipelines = countPipelines(work);

  // What the extension does: settings it reads, commands it runs, timers it
  // starts and clears, and whether any of that happens while an entry is
  // being given.
  const state = {inListener: false, listenerProblems: []};
  const seen = {settingsReads: 0, commands: 0, duringListener: []};
  const realReadFileSync = fs.readFileSync;
  fs.readFileSync = function (file, ...rest) {
    if (String(file).endsWith('config.env')) {
      seen.settingsReads++;
      if (state.inListener) seen.duringListener.push('read agento11y settings');
    }
    return realReadFileSync.call(this, file, ...rest);
  };
  const childProcess = await import('node:child_process');
  for (const name of ['execFileSync', 'spawnSync', 'execSync']) {
    const real = childProcess.default[name];
    childProcess.default[name] = function (...args) {
      seen.commands++;
      if (state.inListener) seen.duringListener.push(`ran a command (${name})`);
      return real.apply(this, args);
    };
  }
  syncBuiltinESMExports();
  const longTimers = [];
  const intervals = new Map();
  for (const name of ['setInterval', 'setTimeout']) {
    const original = globalThis[name];
    globalThis[name] = (fn, ms, ...rest) => {
      const handle = original(fn, ms, ...rest);
      if (ms >= 5_000) longTimers.push({name, ms, fn});
      if (name === 'setInterval' && ms >= 5_000)
        intervals.set(handle, {cleared: false});
      return handle;
    };
  }
  const realClearInterval = globalThis.clearInterval;
  globalThis.clearInterval = (handle) => {
    const known = intervals.get(handle);
    if (known) known.cleared = true;
    return realClearInterval(handle);
  };
  const realSetTimeout = globalThis.setTimeout;
  const sleep = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));
  const problems = [];
  for (const event of ['unhandledRejection', 'uncaughtException']) {
    process.on(event, (error) => {
      problems.push(`${event}: ${error?.message ?? error}`);
    });
  }

  const bus = makeBus(state);
  const unexpectedApi = new Set();
  let copies = 0;
  const load = async ({fresh}) => {
    if (fresh) copies++;
    const ext = await loadExtension(bus, copies, repo);
    return {
      fire: async (event, payload) => {
        await ext.fire(event, payload);
        for (const key of ext.unexpected) unexpectedApi.add(key);
      },
    };
  };
  const give = (steps) => {
    for (const [data] of steps) bus.emit(CHANNEL, deepFreeze(data));
  };

  /** Each instance's last export, and how many exports it sent. */
  const exported = () => {
    const byInstance = new Map();
    for (const r of requests) {
      for (const rm of r.body?.resourceMetrics ?? []) {
        const instance = (rm.resource?.attributes ?? []).find(
          (a) => a.key === 'service.instance.id',
        )?.value?.stringValue;
        const before = byInstance.get(instance);
        byInstance.set(instance, {
          request: r,
          resourceMetrics: rm,
          exports: (before?.exports ?? 0) + 1,
        });
      }
    }
    return byInstance;
  };
  /** Waits for `predicate`, up to a generous watchdog. */
  const waitFor = async (predicate, ms = 60_000) => {
    const started = performance.now();
    while (!predicate() && performance.now() - started < ms) await sleep(20);
    return predicate();
  };
  /**
   * Waits until `n` pipelines have started (each starts an export timer),
   * as they would while a session runs, before anything shuts down.
   */
  const pipelinesStarted = async (n, label) => {
    const ok = await waitFor(() => intervals.size >= n);
    check(`${label}: the pipeline started`, ok, `${intervals.size} of ${n}`);
  };
  /** How many times the stand-in `git` ran. */
  const gitRuns = () => {
    const log = process.env.CHECK_GIT_LOG;
    return log && fs.existsSync(log)
      ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length
      : 0;
  };
  const nothingLeft = (label) => {
    check(
      `${label}: no listener left on the channel`,
      bus.count(CHANNEL) === 0,
      `${bus.count(CHANNEL)}`,
    );
    const live = [...intervals.values()].filter((i) => !i.cleared).length;
    check(
      `${label}: every export timer cleared`,
      intervals.size > 0 && live === 0,
      `${live} of ${intervals.size} still set`,
    );
  };

  const expectSeries = (label, resourceMetrics, steps) => {
    const expected = new Map();
    for (const [, measurements] of steps) {
      for (const [metric, attrs, value] of measurements) {
        const key = seriesKey(metric, attrs);
        const e = expected.get(key) ?? {metric, count: 0, sum: 0};
        e.count++;
        e.sum += value;
        expected.set(key, e);
      }
    }
    const actual = new Map();
    for (const point of pointsOf(resourceMetrics)) {
      const own = Object.fromEntries(
        Object.entries(point.attrs).filter(([k]) => k.startsWith('pi.delta.')),
      );
      actual.set(seriesKey(point.metric, own), point);
    }
    const missing = [...expected.keys()].filter((k) => !actual.has(k));
    const extra = [...actual.keys()].filter((k) => !expected.has(k));
    check(
      `${label}: every expected series arrived`,
      missing.length === 0,
      missing.slice(0, 5).join(' ; '),
    );
    check(
      `${label}: no series arrived that wasn't expected`,
      extra.length === 0,
      extra.slice(0, 5).join(' ; '),
    );
    const wrong = [];
    const close = (x, y) => typeof x === 'number' && Math.abs(x - y) < 1e-9;
    for (const [key, e] of expected) {
      const a = actual.get(key);
      if (!a) continue;
      const [kind, unit, bounds] = SPEC[e.metric] ?? [];
      if (a.kind !== kind) {
        wrong.push(`${key} is a ${a.kind}, not a ${kind}`);
      } else if (a.unit !== unit) {
        wrong.push(`${key} has unit ${a.unit}, not ${unit}`);
      } else if (kind === 'sum' && (!close(a.value, e.sum) || !a.monotonic)) {
        wrong.push(`${key} got ${a.value}, monotonic ${a.monotonic}`);
      } else if (kind === 'histogram' && a.count !== e.count) {
        wrong.push(`${key} count ${a.count}, expected ${e.count}`);
      } else if (kind === 'histogram' && !close(a.sum, e.sum)) {
        wrong.push(`${key} sum ${a.sum}, expected ${e.sum}`);
      } else if (
        kind === 'histogram' &&
        JSON.stringify(a.bounds) !== JSON.stringify(bounds)
      ) {
        wrong.push(`${key} has bucket bounds ${JSON.stringify(a.bounds)}`);
      }
    }
    check(
      `${label}: every kind, unit and value as expected`,
      wrong.length === 0,
      wrong.slice(0, 5).join(' ; '),
    );
  };

  const commonChecks = () => {
    check(
      'no listener threw or rejected',
      state.listenerProblems.length === 0,
      state.listenerProblems.slice(0, 5).join('; '),
    );
    check(
      'no settings read and no command run while an entry is given',
      seen.duringListener.length === 0,
      [...new Set(seen.duringListener)].join('; '),
    );
    check(
      'nothing but `on` and `events` used of pi',
      unexpectedApi.size === 0,
      [...unexpectedApi].join(', '),
    );
    check(
      'nothing reached decoy receiver B',
      requests.filter((r) => r.to === 'B').length === 0,
      `${requests.filter((r) => r.to === 'B').length} request(s)`,
    );
    check('no uncaught error', problems.length === 0, problems.join('; '));
  };

  const scenarios = {
    async silent() {
      const ext = await load({fresh: true});
      await ext.fire('session_start', {reason: 'startup'});
      check(
        'listening to the channel',
        bus.count(CHANNEL) === 1,
        `${bus.count(CHANNEL)}`,
      );
      bus.emit('another:channel', deepFreeze(entry('start')));
      await ext.fire('session_shutdown', {reason: 'quit'});
      check('no request sent', requests.length === 0, `${requests.length}`);
      check(
        'createPipeline not called (no pipeline made)',
        pipelines() === 0,
        `${pipelines()} call(s)`,
      );
      check(
        'no agento11y settings read',
        seen.settingsReads === 0,
        `${seen.settingsReads} read(s)`,
      );
      check('no command run', seen.commands === 0, `${seen.commands}`);
      check(
        'no export timer started',
        longTimers.length === 0,
        longTimers.map((t) => `${t.name} ${t.ms}`).join(', '),
      );
      check(
        'not listening after shutdown',
        bus.count(CHANNEL) === 0,
        `${bus.count(CHANNEL)} listener(s) left`,
      );
    },

    async off() {
      const ext = await load({fresh: true});
      await ext.fire('session_start', {reason: 'startup'});
      give([...documentedSteps(), ...malformedSteps()]);
      const gone = await waitFor(() => bus.count(CHANNEL) === 0);
      check(
        'no listener was left, when the case looked, after the first entries were drained',
        gone,
        `${bus.count(CHANNEL)}`,
      );
      check(
        'a pipeline was made (createPipeline called once)',
        pipelines() === 1,
        `${pipelines()}`,
      );
      // The session's next controller, on the same bus.
      const next = await load({fresh: false});
      await next.fire('session_start', {reason: 'startup'});
      give(documentedSteps().slice(0, 1));
      check(
        "the new factory's listener is the only one",
        bus.count(CHANNEL) === 1,
        `${bus.count(CHANNEL)}`,
      );
      give(exitSteps());
      await ext.fire('session_shutdown', {reason: 'quit'});
      await next.fire('session_shutdown', {reason: 'quit'});
      check('no request sent', requests.length === 0, `${requests.length}`);
      check(
        'no export timer started',
        intervals.size === 0,
        longTimers.map((t) => `${t.name} ${t.ms}`).join(', '),
      );
    },

    async on() {
      const ext = await load({fresh: true});
      await ext.fire('session_start', {reason: 'startup'});
      const steps = [
        ...documentedSteps(),
        ...malformedSteps(),
        ...vocabularySteps(),
      ];
      give(steps);
      await pipelinesStarted(1, 'entries');
      // The Delta extension's session_shutdown handler runs first.
      const exit = exitSteps();
      give(exit);
      await ext.fire('session_shutdown', {reason: 'quit'});
      const instances = exported();
      check('one pipeline sent', instances.size === 1, `${instances.size}`);
      check('createPipeline called once', pipelines() === 1, `${pipelines()}`);
      const [only] = instances.values();
      if (!only) return;
      expectSeries('entries', only.resourceMetrics, [...steps, ...exit]);
      const metrics = metricsOf(only.resourceMetrics);
      const names = [...new Set(metrics.map((x) => x.name))].sort();
      const chosen = Object.keys(SPEC).sort();
      check(
        'exactly the chosen metrics arrived',
        JSON.stringify(names) === JSON.stringify(chosen),
        `got ${names.join(', ')}`,
      );
      const badMeta = metrics
        .filter((x) => {
          const [kind, unit] = SPEC[x.name] ?? [];
          const actualKind = x.sum
            ? 'sum'
            : x.histogram
              ? 'histogram'
              : 'other';
          return actualKind !== kind || x.unit !== unit || !x.description;
        })
        .map((x) => x.name);
      check(
        'every metric has its kind, unit and a description',
        badMeta.length === 0,
        badMeta.join(', '),
      );
      const identity = new Set([
        'gen_ai.agent.name',
        'gen_ai.agent.version',
        'agento11y.tag.team',
        'agento11y.tag.user',
        'agento11y.tag.repo',
        'agento11y.tag.git.branch',
      ]);
      const bad = [];
      for (const point of pointsOf(only.resourceMetrics)) {
        const allowed = ALLOWED[point.metric] ?? {};
        for (const [key, value] of Object.entries(point.attrs)) {
          if (key === 'pi.delta.role') {
            if (!ROLE.includes(value)) bad.push(`${key}=${value}`);
            continue;
          }
          if (identity.has(key)) continue;
          const rule = allowed[key];
          if (!Array.isArray(rule) || !rule.includes(value)) {
            bad.push(`${point.metric} ${key}=${JSON.stringify(value)}`);
          }
        }
        if (!('pi.delta.role' in point.attrs))
          bad.push(`${point.metric} has no role`);
      }
      check(
        'only allowed attribute keys and values',
        bad.length === 0,
        bad.slice(0, 5).join(' ; '),
      );
      const identityBad = pointsOf(only.resourceMetrics).filter(
        (p) =>
          p.attrs['gen_ai.agent.name'] !== 'pi-check' ||
          p.attrs['gen_ai.agent.version'] !== '0.0.0' ||
          p.attrs['agento11y.tag.team'] !== 'checks' ||
          p.attrs['agento11y.tag.user'] !== 'user-1' ||
          p.attrs['agento11y.tag.repo'] !== 'acme/widgets' ||
          p.attrs['agento11y.tag.git.branch'] !== 'main',
      );
      check(
        'every point has the identity and tags of the settings',
        identityBad.length === 0,
        `${identityBad.length} point(s)`,
      );
      const resource = Object.fromEntries(
        (only.resourceMetrics.resource?.attributes ?? []).map((a) => [
          a.key,
          a.value?.stringValue,
        ]),
      );
      const scopes = (only.resourceMetrics.scopeMetrics ?? []).map(
        (s) => s.scope?.name,
      );
      check(
        "agento11y-pi's resource and scope",
        resource['service.name'] === 'sigil-pi' &&
          scopes.length === 1 &&
          scopes[0] === 'sigil-pi',
        `${resource['service.name']} / ${scopes.join(',')}`,
      );
      const r = only.request;
      check(
        'sent to the endpoint from the settings, with its Basic auth',
        r.to === 'A' &&
          r.path === '/otlp/v1/metrics' &&
          r.authorization ===
            `Basic ${Buffer.from('tenant-1:token-1').toString('base64')}`,
        `${r.to} ${r.path}`,
      );
      check(
        'git ran for the tags, outside the listener',
        seen.commands > 0,
        `${seen.commands}`,
      );
      nothingLeft('after shutdown');
    },

    async onLocal() {
      const ext = await load({fresh: true});
      await ext.fire('session_start', {reason: 'startup'});
      const steps = documentedSteps().slice(0, 3);
      give(steps);
      await pipelinesStarted(1, 'local');
      await ext.fire('session_shutdown', {reason: 'quit'});
      check(
        'the stub agento11y was asked where its receiver is',
        stubCalls().includes('local status --json'),
        stubCalls().join(' / ') || 'not called',
      );
      const [only] = exported().values();
      check('a pipeline sent', only, 'nothing');
      if (!only) return;
      const r = only.request;
      check(
        "sent to the stub's receiver, with local mode's auth",
        r.to === 'A' &&
          r.path === '/otlp/v1/metrics' &&
          r.authorization ===
            `Basic ${Buffer.from('local:local').toString('base64')}`,
        `${r.to} ${r.path}`,
      );
      expectSeries('local', only.resourceMetrics, steps);
    },

    async lifecycle() {
      const ok = (session, ms) => [
        entry('command', {command: 'thread create', ms, ok: true}, {session}),
        [counted('command'), command('thread create', true, {}, ms / 1000)],
      ];
      const start = (session) => [
        entry('start', {role: 'session', queued: 0}, {session}),
        [
          counted('start'),
          m('pi.delta.starts', {'pi.delta.start.recovered': false}, 1),
          queued('start', 0),
        ],
      ];
      const end = (session) => [
        entry('exit', {step: 'end', ms: 1, totalMs: 2}, {session}),
        [
          counted('exit'),
          m(
            'pi.delta.exit.step.duration',
            {'pi.delta.exit.step': 'end'},
            0.001,
          ),
          m('pi.delta.exit.duration', {}, 0.002),
        ],
      ];
      const sessions = [
        {
          label: 'first',
          fresh: true,
          steps: [start('sess-1'), ok('sess-1', 100)],
          end: end('sess-1'),
        },
        // /new: pi runs the cached factory again, with the same module.
        {
          label: '/new',
          fresh: false,
          steps: [start('sess-2'), ok('sess-2', 200), ok('sess-2', 300)],
          end: end('sess-2'),
        },
        // /reload: pi loads the files again, and keeps the session.
        {
          label: '/reload',
          fresh: true,
          steps: [start('sess-2'), ok('sess-2', 400)],
          end: end('sess-2'),
        },
      ];
      const seenInstances = new Set();
      for (const [i, s] of sessions.entries()) {
        const ext = await load({fresh: s.fresh});
        check(
          `${s.label}: one listener on the channel after loading`,
          bus.count(CHANNEL) === 1,
          `${bus.count(CHANNEL)}`,
        );
        await ext.fire('session_start', {reason: 'startup'});
        give(s.steps);
        await pipelinesStarted(i + 1, s.label);
        give([s.end]);
        await ext.fire('session_shutdown', {
          reason: s.label === '/reload' ? 'quit' : 'new',
        });
        const fresh = [...exported().entries()].filter(
          ([id]) => !seenInstances.has(id),
        );
        check(
          `${s.label}: one new pipeline sent`,
          fresh.length === 1,
          `${fresh.length}`,
        );
        for (const [id] of fresh) seenInstances.add(id);
        if (fresh[0])
          expectSeries(s.label, fresh[0][1].resourceMetrics, [
            ...s.steps,
            s.end,
          ]);
      }
      check(
        'createPipeline called 3 times',
        pipelines() === 3,
        `${pipelines()}`,
      );
      nothingLeft('after the last shutdown');
    },

    async transitionNoEnd() {
      const okStep = (ms) => [
        entry('command', {command: 'thread create', ms, ok: true}),
        [counted('command'), command('thread create', true, {}, ms / 1000)],
      ];
      const startStep = () => [
        entry('start', {role: 'session', queued: 0}),
        [
          counted('start'),
          m('pi.delta.starts', {'pi.delta.start.recovered': false}, 1),
          queued('start', 0),
        ],
      ];
      const old = await load({fresh: true});
      await old.fire('session_start', {reason: 'startup'});
      const oldSteps = [startStep(), okStep(100)];
      give(oldSteps);
      await pipelinesStarted(1, 'old');
      // Its log has no end when its handler runs.
      await old.fire('session_shutdown', {reason: 'reload'});
      const next = await load({fresh: false});
      await next.fire('session_start', {reason: 'startup'});
      const newSteps = [startStep(), okStep(200), okStep(300)];
      give(newSteps.slice(0, 1));
      check(
        "one listener once the session's new log began",
        bus.count(CHANNEL) === 1,
        `${bus.count(CHANNEL)}`,
      );
      give(newSteps.slice(1));
      await pipelinesStarted(2, 'new');
      const endSteps = exitSteps().slice(-1);
      give(endSteps);
      await next.fire('session_shutdown', {reason: 'quit'});
      const both = await waitFor(() => exported().size === 2);
      check('both pipelines sent', both, `${exported().size}`);
      const [first, second] = [...exported().values()];
      if (first) expectSeries('old pipeline', first.resourceMetrics, oldSteps);
      if (second)
        expectSeries('new pipeline', second.resourceMetrics, [
          ...newSteps,
          ...endSteps,
        ]);
      nothingLeft('after both shut down');
    },

    async deltaAfter() {
      const ext = await load({fresh: true});
      await ext.fire('session_start', {reason: 'startup'});
      const documented = documentedSteps();
      give(documented);
      await pipelinesStarted(1, 'entries');
      // This extension's session_shutdown runs first; the Delta
      // extension's, which notes pi's exit, after.
      await ext.fire('session_shutdown', {reason: 'quit'});
      check(
        'what was there is sent at shutdown',
        requests.length >= 1,
        `${requests.length}`,
      );
      // Another session's entries aren't this one's to count.
      bus.emit(
        CHANNEL,
        deepFreeze(
          entry('refused', {sequence: 1, turn: 1}, {session: 'sess-x'}),
        ),
      );
      const exit = exitSteps();
      give(exit);
      const sent = await waitFor(() => {
        const [only] = exported().values();
        return only?.exports >= 2;
      });
      check('a second export after the log ends', sent, 'timed out');
      const instances = exported();
      check('one pipeline sent', instances.size === 1, `${instances.size}`);
      const [only] = instances.values();
      if (only)
        expectSeries('final export', only.resourceMetrics, [
          ...documented,
          ...exit,
        ]);
      nothingLeft('after the log ended');
    },

    async deltaAfterNoEnd() {
      const ext = await load({fresh: true});
      await ext.fire('session_start', {reason: 'startup'});
      const documented = documentedSteps();
      give(documented);
      await pipelinesStarted(1, 'entries');
      await ext.fire('session_shutdown', {reason: 'new'});
      const exit = exitSteps().slice(0, 3);
      give(exit);
      const wait = longTimers.find(
        (t) => t.name === 'setTimeout' && t.ms === 30_000,
      );
      check('a 30 s wait for the log to end was started', wait, 'none');
      wait?.fn();
      const sent = await waitFor(() => {
        const [only] = exported().values();
        return only?.exports >= 2;
      });
      check('a second export once the wait ran out', sent, 'timed out');
      const [only] = exported().values();
      if (only)
        expectSeries('final export', only.resourceMetrics, [
          ...documented,
          ...exit,
        ]);
      nothingLeft('after the wait ran out');
    },

    async shutdownBeforeDrain() {
      const ext = await load({fresh: true});
      await ext.fire('session_start', {reason: 'startup'});
      const before = gitRuns();
      // The first entries arrive and the session shuts down before they
      // are drained, with the log still open or already ended.
      const start = [entry('start', {role: 'session', queued: 0}), []];
      give([start, ...(c.open ? exitSteps().slice(0, 3) : exitSteps())]);
      const started = performance.now();
      await ext.fire('session_shutdown', {reason: 'quit'});
      const handlerMs = performance.now() - started;
      // The drain the listener scheduled, and what it starts, run first.
      for (let i = 0; i < 2; i++)
        await new Promise((resolve) => setImmediate(resolve));
      check(
        `the handler returned within ${AT_ONCE_MS} ms`,
        handlerMs <= AT_ONCE_MS,
        `${handlerMs.toFixed(1)} ms`,
      );
      check(
        'git never ran',
        gitRuns() === before && seen.commands === 0,
        `${gitRuns() - before} run(s), ${seen.commands} command(s)`,
      );
      check(
        'createPipeline not called (no pipeline made)',
        pipelines() === 0,
        `${pipelines()} call(s)`,
      );
      check(
        'no listener left',
        bus.count(CHANNEL) === 0,
        `${bus.count(CHANNEL)}`,
      );
      check('no request sent', requests.length === 0, `${requests.length}`);
      check(
        'no export timer started',
        longTimers.length === 0,
        longTimers.map((t) => `${t.name} ${t.ms}`).join(', '),
      );
    },
  };

  await scenarios[c.scenario]();
  commonChecks();
}

function deepFreeze(value) {
  if (
    value &&
    typeof value === 'object' &&
    !hasTraps(value) &&
    !Object.isFrozen(value)
  ) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

/** The check's own throwing objects are given as they are. */
function hasTraps(value) {
  try {
    Object.keys(value);
    return Object.getOwnPropertyNames(value).some((name) => {
      const d = Object.getOwnPropertyDescriptor(value, name);
      return d && typeof d.get === 'function';
    });
  } catch {
    return true;
  }
}

function seriesKey(metric, attrs) {
  const parts = Object.keys(attrs)
    .sort()
    .map((k) => `${k}=${JSON.stringify(attrs[k])}`);
  return `${metric}{${parts.join(',')}}`;
}

function metricsOf(resourceMetrics) {
  return (resourceMetrics?.scopeMetrics ?? []).flatMap((s) => s.metrics ?? []);
}

const attributeValue = (v) => {
  if (!v) return undefined;
  if ('stringValue' in v) return v.stringValue;
  if ('boolValue' in v) return v.boolValue;
  if ('intValue' in v) return Number(v.intValue);
  if ('doubleValue' in v) return v.doubleValue;
  return JSON.stringify(v);
};

function pointsOf(resourceMetrics) {
  const points = [];
  for (const metric of metricsOf(resourceMetrics)) {
    const kind = metric.sum ? 'sum' : metric.histogram ? 'histogram' : 'other';
    for (const dp of (metric.sum ?? metric.histogram ?? metric.gauge)
      ?.dataPoints ?? []) {
      points.push({
        metric: metric.name,
        kind,
        unit: metric.unit,
        monotonic: metric.sum?.isMonotonic === true,
        attrs: Object.fromEntries(
          (dp.attributes ?? []).map((a) => [a.key, attributeValue(a.value)]),
        ),
        value: dp.asDouble ?? Number(dp.asInt ?? Number.NaN),
        count: Number(dp.count ?? 0),
        sum: dp.sum,
        bounds: dp.explicitBounds,
      });
    }
  }
  return points;
}

// ── Entry point ─────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
if (argv[0] === '--worker') {
  await worker(argv.slice(1));
} else {
  await driver(argv);
}
