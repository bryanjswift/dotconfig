#!/usr/bin/env node
// Compares the metrics subagents export with the ones the parent pi session
// exports through @grafana/agento11y-pi.
//
// Runs one `pi -p --no-session` with the user's pi setup, in the current
// directory (it must be a git repository: one task uses a worktree). The
// environment points agento11y-pi and subagent-telemetry.ts at a local HTTP
// endpoint this script starts, so nothing reaches Grafana or the agento11y
// local receiver. The parent dispatches four small tasks: plain with a tool
// call, with the commit-reviewer profile, in a worktree, and in the
// background.
//
// Nothing here names agento11y-pi's metrics or attributes. It takes the
// parent's points as the reference and reports where the children's differ.
//
// Usage: node compare-metrics.mjs [--model provider/id]
// Exit: 0 no differences, 1 differences, 2 inconclusive.
// Writes requests.jsonl and report.txt to a new folder under the temp dir.

import {spawn} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const modelIndex = args.indexOf('--model');
const model =
  modelIndex >= 0 ? args[modelIndex + 1] : 'claude-sdk/claude-haiku-5-5';
const PROFILE = 'commit-reviewer';
const SUBAGENT_PREFIX = 'pi.subagent.';
const RUN_METRIC = 'pi.subagent.run.duration';

const outDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'subagent-telemetry-check-'),
);
const requestsFile = path.join(outDir, 'requests.jsonl');
const report = [];
const say = (line = '') => {
  report.push(line);
  console.log(line);
};
function finish(code) {
  fs.writeFileSync(path.join(outDir, 'report.txt'), report.join('\n') + '\n');
  console.log(`\nRun folder: ${outDir}`);
  process.exit(code);
}

// ── Recording endpoint ──────────────────────────────────────────────────────

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const type = String(req.headers['content-type'] ?? '');
    const body = Buffer.concat(chunks);
    fs.appendFileSync(
      requestsFile,
      JSON.stringify({
        url: req.url,
        type,
        body: body.toString(type.includes('json') ? 'utf8' : 'base64'),
      }) + '\n',
    );
    res.writeHead(200, {'content-type': 'application/json'});
    res.end('{}');
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

// ── One pi run ──────────────────────────────────────────────────────────────

const tasks = [
  {
    agent: 'plain',
    tools: ['ls'],
    task: 'Use the ls tool on the current directory, then reply with only the number of entries.',
  },
  {
    agent: 'profile',
    profile: PROFILE,
    task: 'Telemetry check: there is no diff and no draft in this task. Do not read any files. Reply only: nothing to review.',
  },
  {
    agent: 'worktree',
    worktree: true,
    tools: ['ls'],
    task: 'Telemetry check (worktree): use the ls tool on the current directory, then reply with only the number of entries.',
  },
  {
    agent: 'background',
    background: true,
    tools: [],
    task: 'Telemetry check (background): reply only: background done.',
  },
];
const prompt =
  `Call the dispatch tool exactly once with exactly these tasks and nothing else: ${JSON.stringify(tasks)}. ` +
  "After dispatch returns, wait for the background task's result message, then reply with all four results.";

const env = {...process.env};
for (const brand of ['AGENTO11Y', 'SIGIL']) {
  env[`${brand}_LOCAL`] = 'false';
  env[`${brand}_ENDPOINT`] = base;
  env[`${brand}_OTEL_EXPORTER_OTLP_ENDPOINT`] = `${base}/otlp`;
}

console.log(`Running pi with ${model}; this takes a minute or two.`);
const exitCode = await new Promise((resolve) => {
  const child = spawn('pi', ['-p', '--no-session', '--model', model, prompt], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const timer = setTimeout(() => child.kill('SIGTERM'), 10 * 60_000);
  child.on('close', (code) => {
    clearTimeout(timer);
    fs.writeFileSync(path.join(outDir, 'pi-output.txt'), output);
    resolve(code);
  });
});
await new Promise((resolve) => setTimeout(resolve, 2_000));
server.close();

say(`pi exited with ${exitCode}; its output is in pi-output.txt.`);

// ── Read the metric points ──────────────────────────────────────────────────

const value = (v) =>
  v?.stringValue ??
  v?.boolValue ??
  v?.intValue ??
  v?.doubleValue ??
  JSON.stringify(v);
const toObject = (attrs = []) =>
  Object.fromEntries(attrs.map((a) => [a.key, value(a.value)]));

const requests = fs.existsSync(requestsFile)
  ? fs
      .readFileSync(requestsFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
  : [];
const metricRequests = requests.filter((r) => r.url.endsWith('/v1/metrics'));
if (metricRequests.some((r) => !r.type.includes('json'))) {
  say(
    "INCONCLUSIVE: some metrics arrived as protobuf, which this script doesn't decode.",
  );
  finish(2);
}

// Cumulative exports repeat each series; keep its latest point.
const series = new Map();
for (const request of metricRequests) {
  for (const rm of JSON.parse(request.body).resourceMetrics ?? []) {
    const resource = toObject(rm.resource?.attributes);
    for (const sm of rm.scopeMetrics ?? []) {
      for (const m of sm.metrics ?? []) {
        const kind = ['histogram', 'exponentialHistogram', 'sum', 'gauge'].find(
          (k) => m[k],
        );
        for (const dp of m[kind]?.dataPoints ?? []) {
          const attrs = toObject(dp.attributes);
          const side = Object.keys(attrs).some((k) =>
            k.startsWith(SUBAGENT_PREFIX),
          )
            ? 'child'
            : 'parent';
          const id = JSON.stringify([
            m.name,
            resource['service.instance.id'],
            Object.entries(attrs).sort(),
          ]);
          series.set(id, {
            side,
            metric: m.name,
            unit: m.unit,
            scope: sm.scope?.name,
            resource,
            attrs,
            count: Number(dp.count ?? 1),
          });
        }
      }
    }
  }
}
const points = [...series.values()];
const parent = points.filter((p) => p.side === 'parent');
const child = points.filter((p) => p.side === 'child');

if (parent.length === 0) {
  say(
    "INCONCLUSIVE: the parent sent no metrics, so agento11y-pi isn't exporting them with this setup.",
  );
  finish(2);
}
if (child.length === 0) {
  say('DIFFERENCE: the children sent no metrics.');
  finish(1);
}

// ── Compare ─────────────────────────────────────────────────────────────────

const differences = [];
const differ = (line) => differences.push(line);
const byMetric = (list) => {
  const map = new Map();
  for (const p of list) map.set(p.metric, [...(map.get(p.metric) ?? []), p]);
  return map;
};
const parentMetrics = byMetric(parent);
const childMetrics = byMetric(child);
const keysOf = (list, pick) =>
  new Set(list.flatMap((p) => Object.keys(pick(p))));
const shared = (keys) =>
  [...keys].filter((k) => !k.startsWith(SUBAGENT_PREFIX));

for (const [metric, ps] of parentMetrics) {
  const cs = childMetrics.get(metric);
  if (!cs) {
    differ(`${metric}: the parent records it; the children don't.`);
    continue;
  }
  const pKeys = keysOf(ps, (p) => p.attrs);
  const cKeys = new Set(shared(keysOf(cs, (p) => p.attrs)));
  for (const k of pKeys)
    if (!cKeys.has(k))
      differ(
        `${metric}: attribute ${k} is on the parent's points, not the children's.`,
      );
  for (const k of cKeys)
    if (!pKeys.has(k))
      differ(
        `${metric}: attribute ${k} is on the children's points, not the parent's.`,
      );
  // A value every parent point shares (agent name and version, tags) is
  // session-level; the children should report the same one.
  for (const k of pKeys) {
    const values = new Set(ps.map((p) => p.attrs[k]));
    if (values.size !== 1 || !cKeys.has(k)) continue;
    const [expected] = values;
    const others = new Set(
      cs.map((p) => p.attrs[k]).filter((v) => v !== expected),
    );
    if (others.size > 0)
      differ(
        `${metric}: ${k} is ${JSON.stringify(expected)} on every parent point; children have ${[...others].map((v) => JSON.stringify(v)).join(', ')}.`,
      );
  }
  const units = new Set([...ps, ...cs].map((p) => p.unit));
  if (units.size > 1)
    differ(`${metric}: units differ: ${[...units].join(', ')}.`);
  const scopes = new Set([...ps, ...cs].map((p) => p.scope));
  if (scopes.size > 1)
    differ(
      `${metric}: instrumentation scopes differ: ${[...scopes].join(', ')}.`,
    );
}

const resourceKeys = (list) =>
  [...keysOf(list, (p) => p.resource)].sort().join(', ');
if (resourceKeys(parent) !== resourceKeys(child)) {
  differ(
    `resource attributes differ: parent [${resourceKeys(parent)}], children [${resourceKeys(child)}].`,
  );
}
const services = new Set(points.map((p) => p.resource['service.name']));
if (services.size > 1)
  differ(`service.name differs: ${[...services].join(', ')}.`);

// ── Subagent attributes ─────────────────────────────────────────────────────

const subagentFacts = [];
const childValues = (key) => new Set(child.map((p) => p.attrs[key]));
if ([...childValues('pi.subagent.origin')].some((v) => v !== 'dispatch')) {
  differ(
    `pi.subagent.origin: expected "dispatch" on every point; saw ${[...childValues('pi.subagent.origin')].join(', ')}.`,
  );
}
if (!childValues('pi.subagent.profile').has(PROFILE))
  differ(`pi.subagent.profile: no point names ${PROFILE}.`);
if (!childValues('pi.subagent.worktree').has(true))
  differ('pi.subagent.worktree: no point is true.');
if (!childValues('pi.subagent.background').has(true))
  differ('pi.subagent.background: no point is true.');
const runs = child.filter((p) => p.metric === RUN_METRIC);
const runCount = runs.reduce((sum, p) => sum + p.count, 0);
if (runCount !== tasks.length)
  differ(`${RUN_METRIC}: expected ${tasks.length} runs; recorded ${runCount}.`);
for (const p of runs) {
  subagentFacts.push(
    `  run: ${Object.entries(p.attrs)
      .filter(([k]) => k.startsWith(SUBAGENT_PREFIX))
      .map(([k, v]) => `${k.slice(SUBAGENT_PREFIX.length)}=${v}`)
      .join(' ')} count=${p.count}`,
  );
}

// ── Report ──────────────────────────────────────────────────────────────────

say(`Parent metrics: ${[...parentMetrics.keys()].sort().join(', ')}`);
say(`Children's metrics: ${[...childMetrics.keys()].sort().join(', ')}`);
say("Children's runs:");
for (const line of subagentFacts) say(line);
say();
if (differences.length === 0) {
  say('PASS: no differences.');
  finish(0);
}
say(`DIFFERENCES (${differences.length}):`);
for (const line of differences) say(`- ${line}`);
finish(1);
