#!/usr/bin/env node
// The merge gate for the Delta extension. README.md beside this file says
// what it is for, who may change it and how it is used.
//
//   node gate.mjs check --pr <number> --issue <number> [--runs 3] [--post]
//   node gate.mjs check --ref <commit> --issue <number>
//   node gate.mjs land --pr <number>
//
// `check` decides whether a change may be merged into the `delta-extension`
// branch. It tests the tree the merge would produce, compares it with the
// branch as it is now, and exits 0 only when no check failed. `land` stages
// that merge in the current checkout once `check` has passed for exactly the
// same commits.

import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const BASE_BRANCH = 'delta-extension';
const PKG = 'config/pi';
const EXT = `${PKG}/extensions/delta`;
const GATE = `${EXT}/gate`;
const TESTS = `${EXT}/test`;
const SPEC = `${EXT}/SPEC.md`;
const TEST_GLOB = 'extensions/delta/test/*.test.ts';

// A change may touch these without its contract saying so.
const ALLOWED = [`${EXT}/`, `${PKG}/README.md`];
// Inside the allowed paths, these need the contract to name them.
const LOCKED = [`${EXT}/tsconfig.json`];
// Files this long may grow by only a little, and no file may become this long.
const LONG_FILE = 1000;
const LONG_FILE_GROWTH = 40;
// Whether the owner has commit signing turned on. An unsigned commit passes
// only while this says off and the repository's own `commit.gpgsign` is off
// too, so turning signing back on in git is enough to require it again.
const SIGNING = false;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPORTER = path.join(HERE, 'reporter.mjs');
const BUFFER = 256 * 1024 * 1024;

class GateError extends Error {}

function sh(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    encoding: 'utf8',
    maxBuffer: BUFFER,
    ...options,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function must(cmd, args, options = {}) {
  const result = sh(cmd, args, options);
  if (result.status !== 0) {
    throw new GateError(
      `${cmd} ${args.join(' ')} failed:\n${result.stderr || result.stdout}`,
    );
  }
  return result.stdout.trim();
}

const ROOT = must('git', ['rev-parse', '--show-toplevel']);
const git = (...args) => must('git', args, {cwd: ROOT});
const gitIn = (dir, ...args) => must('git', args, {cwd: dir});
const tail = (text, lines = 25) =>
  text.trim().split('\n').slice(-lines).join('\n');
const hash = (text) => createHash('sha256').update(text).digest('hex');
const squash = (text) => text.replace(/\s+/g, ' ').trim();
const reason = (value) => typeof value === 'string' && value.trim() !== '';
// The gate's own tree on a commit, or "none" where the commit has no gate.
const gateTree = (commit) =>
  sh('git', ['rev-parse', '-q', '--verify', `${commit}:${GATE}`], {
    cwd: ROOT,
  }).stdout.trim() || 'none';

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {command, runs: 3};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--pr') options.pr = Number(rest[++i]);
    else if (arg === '--ref') options.ref = rest[++i];
    else if (arg === '--issue') options.issue = Number(rest[++i]);
    else if (arg === '--runs') options.runs = Number(rest[++i]);
    else if (arg === '--post') options.post = true;
    else if (arg === '--keep') options.keep = true;
    else if (arg === '--allow-local-gate') options.localGate = true;
    else throw new GateError(`Unknown argument: ${arg}`);
  }
  return options;
}

// ---------------------------------------------------------------------------
// The specification

// Splits SPEC.md into its numbered sections. In each, an entry is a list item
// that starts with a bold identifier, such as "- **S6.2** ...". Everything
// else is the section's prose. Section 16's entries can name several
// requirements, so they are known by their whole text.
function parseSpec(text) {
  const sections = new Map();
  const start = (number) => {
    const section = {entries: new Map(), prose: [], raw: []};
    sections.set(number, section);
    return section;
  };
  let section = start('0');
  let entry = null;
  const close = () => {
    if (!entry) return;
    const body = squash(entry.lines.join('\n'));
    if (section.number === '16') section.entries.set(body, body);
    else if (/^[A-Z]\d+(\.\d+)?$/.test(entry.id)) {
      section.entries.set(entry.id, body);
    } else section.prose.push(body);
    entry = null;
  };
  for (const line of text.split('\n')) {
    const heading = /^## (\d+)\./.exec(line);
    const bullet = /^- \*\*([^*]+)\*\*/.exec(line);
    if (heading) {
      close();
      section = start(heading[1]);
      section.number = heading[1];
      section.prose.push(line);
    }
    section.raw.push(line);
    if (heading) continue;
    if (bullet) {
      close();
      entry = {id: bullet[1].trim(), lines: [line]};
    } else if (entry && (line === '' || /^\s/.test(line))) {
      entry.lines.push(line);
    } else {
      close();
      section.prose.push(line);
    }
  }
  close();
  for (const each of sections.values()) {
    each.prose = squash(each.prose.join(' '));
    each.raw = squash(each.raw.join(' '));
  }
  return sections;
}

// What the merged specification gives up compared with the base's. Returns
// the problems, notes for the reader, and the section 16 entries that are
// gone (which claim a defect is fixed).
function compareSpecs(baseText, mergedText, waive) {
  const base = parseSpec(baseText);
  const merged = parseSpec(mergedText);
  const problems = [];
  const notes = [];
  const fixed = [];
  const waived = (key) => reason(waive[key]);
  const limits = (number) => number === '14' || number === '15';

  for (const [number, before] of base) {
    const after = merged.get(number);
    if (!after) {
      problems.push(`Section ${number} is gone.`);
      continue;
    }
    if (number === '17') continue;
    if (number === '16') {
      for (const text of before.entries.keys()) {
        if (!after.entries.has(text)) fixed.push(text);
      }
      for (const text of after.entries.keys()) {
        if (!before.entries.has(text) && !waived('16:added')) {
          problems.push(
            `Section 16 lists a defect it didn't before (waiver "16:added"): ${text.slice(0, 160)}`,
          );
        }
      }
      continue;
    }
    if (before.prose !== after.prose && !waived(`${number}:prose`)) {
      problems.push(
        `Section ${number}'s text outside its numbered entries changed (waiver "${number}:prose").`,
      );
    }
    for (const [id, text] of before.entries) {
      if (!after.entries.has(id)) {
        if (limits(number)) notes.push(`${id} is gone from section ${number}.`);
        else if (!waived(id))
          problems.push(`${id} was removed (waiver "${id}").`);
      } else if (after.entries.get(id) !== text && !waived(id)) {
        problems.push(`${id} was reworded (waiver "${id}").`);
      }
    }
    for (const id of after.entries.keys()) {
      if (before.entries.has(id)) continue;
      if (!limits(number)) notes.push(`${id} is new.`);
      else if (!waived(id)) {
        problems.push(
          `${id} is a new limit or exclusion in section ${number} (waiver "${id}").`,
        );
      }
    }
  }
  for (const number of merged.keys()) {
    if (!base.has(number) && !waived(`${number}:prose`)) {
      problems.push(`Section ${number} is new (waiver "${number}:prose").`);
    }
  }
  return {problems, notes, fixed, base, merged};
}

// ---------------------------------------------------------------------------
// Tests

function runTests(dir, out) {
  fs.rmSync(out, {force: true});
  const result = sh(
    process.execPath,
    [
      '--test',
      `--test-reporter=${REPORTER}`,
      `--test-reporter-destination=${out}`,
      TEST_GLOB,
    ],
    {cwd: path.join(dir, PKG), timeout: 20 * 60 * 1000},
  );
  const results = fs.existsSync(out)
    ? fs
        .readFileSync(out, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  return {status: result.status, results, output: result.stderr};
}

// Title -> how many tests have it, for the tests that ran and passed.
function passing(results) {
  const counts = new Map();
  for (const each of results) {
    if (each.group || !each.passed || each.skipped || each.todo) continue;
    counts.set(each.title, (counts.get(each.title) ?? 0) + 1);
  }
  return counts;
}

const failures = (results) =>
  results.filter((each) => !each.passed).map((each) => each.title);
// A failed test's title with why it failed, where the reporter could say.
// The home folder is cut out, since a message may quote a path and the
// report may be posted.
function explained(results) {
  const reasons = new Map(
    results
      .filter((each) => !each.passed && each.why)
      .map((each) => [each.title, each.why]),
  );
  return (title) =>
    reasons.has(title)
      ? `${title}: ${reasons.get(title).split(os.homedir()).join('~')}`
      : title;
}
const unrun = (results) =>
  results.filter((each) => each.skipped || each.todo).map((each) => each.title);

// The requirements and limits a title names at its end: "... (S6.5, L15.1)".
function labels(title) {
  const match = /\(([^()]*)\)\s*$/.exec(title);
  if (!match) return [];
  return match[1]
    .split(',')
    .map((each) => each.trim())
    .filter((each) => /^[SL]\d+\.\d+$/.test(each));
}

function labelCounts(counts) {
  const totals = new Map();
  for (const [title, count] of counts) {
    for (const label of labels(title)) {
      totals.set(label, (totals.get(label) ?? 0) + count);
    }
  }
  return totals;
}

// ---------------------------------------------------------------------------
// The check

// The tests depend on timing, so two runs of the gate at once can fail each
// other. This waits until no other run, in any checkout of the repository,
// holds the turn, and returns what to remove when this run is over.
function takeTurn(cacheDir) {
  const lock = path.join(cacheDir, 'turn');
  const owner = path.join(lock, 'pid');
  let said = false;
  for (let waited = 0; ; waited += 5) {
    try {
      fs.mkdirSync(lock);
      fs.writeFileSync(owner, String(process.pid));
      return lock;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const pid = Number(
      fs.existsSync(owner) ? fs.readFileSync(owner, 'utf8') : 0,
    );
    let alive = pid > 0;
    try {
      if (alive) process.kill(pid, 0);
    } catch (error) {
      alive = error.code === 'EPERM';
    }
    if (!alive && waited > 0) {
      fs.rmSync(lock, {recursive: true, force: true});
      continue;
    }
    if (waited >= 90 * 60) {
      throw new GateError(
        `Another run of the gate (process ${pid}) has held the turn for 90 minutes.`,
      );
    }
    if (!said)
      console.log(
        `note: waiting for another run of the gate (process ${pid}) to finish.\n`,
      );
    said = true;
    spawnSync('sleep', ['5']);
  }
}

function check(options) {
  if (!options.issue) throw new GateError('Give the issue: --issue <number>.');
  if (!options.pr === !options.ref) {
    throw new GateError('Give either --pr <number> or --ref <commit>.');
  }
  const checks = [];
  const add = (name, problems, notes = []) => {
    checks.push({
      name,
      state: problems.length ? 'fail' : 'pass',
      problems,
      notes,
    });
    const mark = problems.length ? 'FAIL' : 'ok  ';
    console.log(`${mark}  ${name}`);
    for (const each of problems) console.log(`        ${each}`);
    for (const each of notes) console.log(`        note: ${each}`);
  };

  // What is being compared.
  git(
    'fetch',
    '-q',
    'origin',
    `+refs/heads/${BASE_BRANCH}:refs/remotes/origin/${BASE_BRANCH}`,
  );
  const base = git('rev-parse', `origin/${BASE_BRANCH}`);
  let head;
  let prText = '';
  if (options.pr) {
    const pr = JSON.parse(
      must(
        'gh',
        [
          'pr',
          'view',
          String(options.pr),
          '--json',
          'baseRefName,headRefOid,title,body,state',
        ],
        {cwd: ROOT},
      ),
    );
    if (pr.baseRefName !== BASE_BRANCH) {
      throw new GateError(
        `#${options.pr} targets ${pr.baseRefName}, not ${BASE_BRANCH}.`,
      );
    }
    if (pr.state !== 'OPEN')
      throw new GateError(`#${options.pr} is ${pr.state}.`);
    git('fetch', '-q', 'origin', `refs/pull/${options.pr}/head`);
    head = pr.headRefOid;
    prText = `${pr.title}\n${pr.body}`;
  } else {
    head = git('rev-parse', `${options.ref}^{commit}`);
    if (git('status', '--porcelain') !== '') {
      console.log(
        'note: uncommitted changes here are not part of what is checked.\n',
      );
    }
  }
  const fork = git('merge-base', base, head);
  console.log(`base  ${base}  (origin/${BASE_BRANCH})`);
  console.log(
    `head  ${head}  (${options.pr ? `#${options.pr}` : options.ref})\n`,
  );

  // Without --allow-local-gate, what runs here is the base branch's gate.
  const gateDiffers = options.localGate === true && localGateDiffers(base);
  const contractPath = path.join(HERE, 'contracts', `${options.issue}.json`);
  if (!fs.existsSync(contractPath)) {
    throw new GateError(
      `There is no contract for issue ${options.issue} (${contractPath}).`,
    );
  }
  const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  const waive = {tests: {}, labels: {}, spec: {}, size: {}, ...contract.waive};
  const require_ = contract.require ?? {};
  const evidence = contract.evidence ?? {};

  const cacheDir = path.join(
    git('rev-parse', '--path-format=absolute', '--git-common-dir'),
    'delta-gate',
  );
  fs.mkdirSync(cacheDir, {recursive: true});
  const lock = takeTurn(cacheDir);
  const scratch = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'delta-gate-')),
  );
  const worktrees = [];
  const worktree = (name, commit) => {
    const dir = path.join(scratch, name);
    git('worktree', 'add', '-q', '--detach', dir, commit);
    worktrees.push(dir);
    return dir;
  };
  const install = (dir) => {
    const result = sh('npm', ['ci', '--no-audit', '--no-fund'], {
      cwd: path.join(dir, PKG),
    });
    if (result.status !== 0) {
      throw new GateError(`npm ci failed:\n${tail(result.stderr)}`);
    }
  };
  const strays = () => {
    for (let i = 0; i < 10; i += 1) {
      const found = sh('pgrep', ['-f', path.basename(scratch)]).stdout.trim();
      if (found === '') return [];
      if (i === 9) return found.split('\n');
      spawnSync('sleep', ['1']);
    }
    return [];
  };

  let failed = true;
  try {
    // -- Scope ------------------------------------------------------------
    const changed = git('diff', '--no-renames', '--name-only', fork, head)
      .split('\n')
      .filter(Boolean);
    const named = contract.allow ?? [];
    const allowed = (file) => {
      if (file.startsWith(`${GATE}/`)) return false;
      if (
        named.some(
          (each) =>
            file === each || (each.endsWith('/') && file.startsWith(each)),
        )
      ) {
        return true;
      }
      if (LOCKED.includes(file)) return false;
      return ALLOWED.some((each) => file === each || file.startsWith(each));
    };
    add(
      'Touches only what its contract allows, and never the gate',
      changed
        .filter((file) => !allowed(file))
        .map((file) => `${file} is outside what may change.`),
      changed.length ? [] : ['The change is empty.'],
    );

    const commits = git('log', '--format=%H%x09%G?%x09%s', `${fork}..${head}`)
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\t'));
    const unsigned =
      !SIGNING &&
      sh('git', ['config', '--type=bool', '--get', 'commit.gpgsign'], {
        cwd: ROOT,
      }).stdout.trim() === 'false';
    const signedWell = unsigned ? ['G', 'U', 'N'] : ['G', 'U'];
    add(
      unsigned
        ? 'No commit has a signature that fails (signing is turned off)'
        : 'Every commit is signed',
      commits
        .filter(([, signed]) => !signedWell.includes(signed))
        .map(
          ([sha, signed, subject]) =>
            `${sha.slice(0, 7)} (${signed}) ${subject}`,
        ),
    );

    const added = git('diff', '-U0', '--no-renames', fork, head)
      .split('\n')
      .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
      .join('\n');
    const messages = git('log', '--format=%B', `${fork}..${head}`);
    const published = `${added}\n${messages}\n${prText}`;
    const emails = (
      published.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/g) ??
      []
    ).filter(
      (each) =>
        !/@example\.(com|org|net|invalid)$/.test(each) &&
        !/\.(test|invalid)$/.test(each) &&
        each !== 'noreply@anthropic.com' &&
        each !== 'git@github.com',
    );
    const homes = published.match(/(\/Users|\/home)\/[A-Za-z0-9._-]+/g) ?? [];
    add(
      'Publishes no address or home folder',
      [...new Set([...emails, ...homes])].map(
        (each) =>
          `"${each}" appears in an added line, a commit message or the pull request's text.`,
      ),
    );

    // -- The tree the merge would produce -----------------------------------
    const merged = worktree('merged', base);
    const merge = sh('git', ['merge', '--no-commit', '--no-ff', head], {
      cwd: merged,
    });
    if (merge.status !== 0) {
      add('Merges into the branch without conflicts', [
        tail(merge.stdout + merge.stderr, 8),
      ]);
      throw new GateError('Nothing else can be checked until it merges.');
    }
    const mergedTree = gitIn(merged, 'write-tree');
    add(
      'Merges into the branch without conflicts',
      [],
      [`merged tree ${mergedTree}`],
    );
    install(merged);

    const types = sh('npm', ['run', 'check'], {cwd: path.join(merged, PKG)});
    add(
      'Type check',
      types.status === 0 ? [] : [tail(types.stdout + types.stderr)],
    );

    const biomeBin =
      process.env.BIOME ??
      ['/opt/homebrew/bin/biome', '/usr/local/bin/biome'].find((each) =>
        fs.existsSync(each),
      ) ??
      'biome';
    const biome = sh(biomeBin, ['check', 'extensions/delta', 'README.md'], {
      cwd: path.join(merged, PKG),
    });
    add('Biome', biome.status === 0 ? [] : [tail(biome.stdout + biome.stderr)]);

    // -- Its own tests, several times ---------------------------------------
    const out = path.join(scratch, 'results.jsonl');
    let mergedPassing = new Map();
    const runProblems = [];
    for (let run = 1; run <= options.runs; run += 1) {
      const result = runTests(merged, out);
      const failing = failures(result.results);
      const explain = explained(result.results);
      for (const title of failing.slice(0, 20))
        runProblems.push(`run ${run}: failed: ${explain(title)}`);
      for (const title of unrun(result.results)) {
        runProblems.push(`run ${run}: skipped or marked to do: ${title}`);
      }
      if (result.status !== 0 && failing.length === 0) {
        runProblems.push(
          `run ${run}: node --test exited ${result.status}: ${tail(result.output, 6)}`,
        );
      }
      const now = passing(result.results);
      if (run > 1 && now.size !== mergedPassing.size) {
        runProblems.push(
          `run ${run}: ${now.size} tests passed, but ${mergedPassing.size} in the run before.`,
        );
      }
      mergedPassing = now;
      for (const pid of strays())
        runProblems.push(
          `run ${run}: process ${pid} was still running afterwards.`,
        );
    }
    const mergedTotal = [...mergedPassing.values()].reduce((a, b) => a + b, 0);
    add(
      `Its tests pass ${options.runs} times in a row, with none skipped and no process left behind`,
      runProblems,
      [`${mergedTotal} tests`],
    );

    // -- The branch's tests as they are now ---------------------------------
    const sourceKey = hash(
      git('ls-tree', '-r', base, '--', PKG)
        .split('\n')
        .filter((line) => !line.includes(`\t${GATE}/`))
        .join('\n'),
    ).slice(0, 20);
    const baselineFile = path.join(cacheDir, `baseline-${sourceKey}.json`);
    let baseDir = null;
    const needBase = () => {
      if (baseDir) return baseDir;
      baseDir = worktree('base', base);
      const sameDependencies =
        sh(
          'git',
          [
            'diff',
            '--quiet',
            base,
            mergedTree,
            '--',
            `${PKG}/package.json`,
            `${PKG}/package-lock.json`,
            `${PKG}/patches`,
          ],
          {
            cwd: ROOT,
          },
        ).status === 0;
      if (sameDependencies) {
        fs.symlinkSync(
          path.join(merged, PKG, 'node_modules'),
          path.join(baseDir, PKG, 'node_modules'),
        );
      } else install(baseDir);
      return baseDir;
    };
    let basePassing;
    if (fs.existsSync(baselineFile)) {
      basePassing = new Map(JSON.parse(fs.readFileSync(baselineFile, 'utf8')));
    } else {
      const result = runTests(needBase(), out);
      if (result.status !== 0 || failures(result.results).length) {
        throw new GateError(
          `origin/${BASE_BRANCH} fails its own tests, so nothing can be compared with it:\n${failures(result.results).slice(0, 10).map(explained(result.results)).join('\n')}`,
        );
      }
      basePassing = passing(result.results);
      fs.writeFileSync(baselineFile, JSON.stringify([...basePassing]));
    }
    const baseTotal = [...basePassing.values()].reduce((a, b) => a + b, 0);

    const lost = [];
    for (const [title, count] of basePassing) {
      if (
        (mergedPassing.get(title) ?? 0) < count &&
        !reason(waive.tests[title])
      ) {
        lost.push(`No longer there, or no longer passing: ${title}`);
      }
    }
    add('Keeps every test the branch has', lost, [
      `the branch has ${baseTotal}; this has ${mergedTotal}`,
    ]);

    const before = labelCounts(basePassing);
    const after = labelCounts(mergedPassing);
    const thinner = [];
    for (const [label, count] of before) {
      if ((after.get(label) ?? 0) < count && !reason(waive.labels[label])) {
        thinner.push(
          `${label} had ${count} tests and now has ${after.get(label) ?? 0}.`,
        );
      }
    }
    add('No requirement or limit has fewer tests than before', thinner);

    const mergedTests = path.join(scratch, 'merged-tests');
    fs.cpSync(path.join(merged, TESTS), mergedTests, {recursive: true});
    if (reason(contract.baseTests?.waived)) {
      add(
        "The branch's tests, unchanged, pass against the new code",
        [],
        [`not run; the contract waives it: ${contract.baseTests.waived}`],
      );
    } else {
      fs.rmSync(path.join(merged, TESTS), {recursive: true, force: true});
      const archive = execFileSync('git', ['archive', base, '--', TESTS], {
        cwd: ROOT,
        maxBuffer: BUFFER,
      });
      execFileSync('tar', ['-x', '-C', merged], {input: archive});
      const result = runTests(merged, out);
      const oldPassing = passing(result.results);
      // A test the contract lets go is one the work is meant to break, so
      // it isn't held to passing here either. Every other test still is.
      const letGo = (title) => reason(waive.tests[title]);
      const failedTests = result.results
        .filter((each) => !each.passed && !each.group)
        .map((each) => each.title);
      // A group fails with any test in it, so one is excused when every
      // failed test in it is.
      const excused = (title) =>
        letGo(title) ||
        (failedTests.some((each) => each.startsWith(`${title} > `)) &&
          failedTests
            .filter((each) => each.startsWith(`${title} > `))
            .every(letGo));
      const failed = failures(result.results);
      const held = failed.filter((title) => !excused(title)).slice(0, 20);
      const explain = explained(result.results);
      const problems = held.map((title) => `failed: ${explain(title)}`);
      for (const [title, count] of basePassing) {
        if (
          (oldPassing.get(title) ?? 0) < count &&
          !letGo(title) &&
          !held.includes(title)
        ) {
          problems.push(`did not run: ${title}`);
        }
      }
      for (const pid of strays())
        problems.push(`process ${pid} was still running afterwards.`);
      add(
        "The branch's tests, unchanged, pass against the new code",
        problems.slice(0, 30),
        [...new Set(failedTests.filter(letGo))].map(
          (title) => `failed, and the contract lets it go: ${title}`,
        ),
      );
    }

    // -- Changes to existing tests are read before they land ----------------
    const acks = contract.ack ?? {};
    const unread = [];
    const testFiles = git(
      'diff',
      '--no-renames',
      '--name-status',
      base,
      mergedTree,
      '--',
      TESTS,
    )
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\t'));
    const importsOnly = [];
    const withoutImports = (text) => text.replace(/^import\b[^;]*;\n?/gm, '');
    for (const [status, file] of testFiles) {
      if (status === 'A') continue;
      if (
        status === 'M' &&
        withoutImports(git('show', `${base}:${file}`)) ===
          withoutImports(git('show', `${mergedTree}:${file}`))
      ) {
        importsOnly.push(`only its imports changed: ${file}`);
        continue;
      }
      const digest = hash(
        git('diff', '--no-renames', base, mergedTree, '--', file),
      ).slice(0, 16);
      if (acks[file] !== digest) {
        unread.push(
          `${file}: the integrator records "${digest}" under "ack" after reading its diff.`,
        );
      }
    }
    const await_ = (name, waiting, notes = []) => {
      checks.push({name, state: waiting.length ? 'pending' : 'pass'});
      console.log(`${waiting.length ? 'wait' : 'ok  '}  ${name}`);
      for (const each of waiting) console.log(`        ${each}`);
      for (const each of notes) console.log(`        note: ${each}`);
    };
    await_(
      'Every change to an existing test file has been read and accepted',
      unread,
      importsOnly,
    );

    // -- The specification ---------------------------------------------------
    const spec = compareSpecs(
      git('show', `${base}:${SPEC}`),
      git('show', `${mergedTree}:${SPEC}`),
      waive.spec,
    );
    add('The specification gives nothing up', spec.problems, spec.notes);

    // -- Long files ----------------------------------------------------------
    const lengths = (tree) => {
      const counts = new Map();
      const files = git('ls-tree', '-r', '--name-only', tree, '--', EXT).split(
        '\n',
      );
      for (const file of files) {
        if (!/\.(ts|mjs)$/.test(file) || file.startsWith(`${GATE}/`)) continue;
        counts.set(file, git('show', `${tree}:${file}`).split('\n').length);
      }
      return counts;
    };
    const baseLengths = lengths(base);
    const longer = [];
    for (const [file, lines] of lengths(mergedTree)) {
      const was = baseLengths.get(file) ?? 0;
      const limit =
        Math.max(was, LONG_FILE - LONG_FILE_GROWTH) + LONG_FILE_GROWTH;
      if (lines > LONG_FILE && lines > limit && !reason(waive.size[file])) {
        longer.push(
          `${file} goes from ${was} to ${lines} lines; the most it may have is ${limit}.`,
        );
      }
    }
    add('No long file gets much longer', longer);

    // -- What the contract asks for ------------------------------------------
    const asked = [];
    const askedNotes = [];
    for (const label of require_.covers ?? []) {
      if (!after.get(label))
        asked.push(`No passing test is labelled ${label}.`);
    }
    for (const [file, most] of Object.entries(require_.maxLines ?? {})) {
      const lines = lengths(mergedTree).get(`${EXT}/${file}`) ?? 0;
      if (lines > most)
        asked.push(`${file} has ${lines} lines; the contract allows ${most}.`);
    }
    for (const ids of require_.defectGone ?? []) {
      const still = [...(spec.merged.get('16')?.entries.keys() ?? [])].some(
        (text) => text.startsWith(squash(`- **${ids}**`)),
      );
      if (still) asked.push(`Section 16 still lists the defect "${ids}".`);
    }
    if (require_.liveRun) {
      if (!reason(evidence.liveRun))
        asked.push(
          'The contract has no record of a run against Delta ("evidence.liveRun").',
        );
      if (spec.base.get('17')?.raw === spec.merged.get('17')?.raw) {
        asked.push('Section 17 does not say what was checked against Delta.');
      }
    }
    const provesFix = require_.failsOnBase || spec.fixed.length > 0;
    if (provesFix && reason(evidence.failsOnBase)) {
      askedNotes.push(
        `fails-on-the-branch accepted from the contract: ${evidence.failsOnBase}`,
      );
    } else if (provesFix) {
      const dir = needBase();
      fs.rmSync(path.join(dir, TESTS), {recursive: true, force: true});
      fs.cpSync(mergedTests, path.join(dir, TESTS), {recursive: true});
      const result = runTests(dir, out);
      const proof = result.results.filter(
        (each) =>
          !each.passed &&
          !each.group &&
          !basePassing.has(each.title) &&
          mergedPassing.has(each.title),
      );
      strays();
      if (proof.length === 0) {
        asked.push(
          spec.fixed.length
            ? 'Section 16 drops a defect, but no new test fails against the code as it is on the branch.'
            : 'No new test fails against the code as it is on the branch.',
        );
      }
      for (const each of proof.slice(0, 10))
        askedNotes.push(`fails on the branch, passes here: ${each.title}`);
    }
    for (const text of spec.fixed)
      askedNotes.push(`section 16 no longer lists: ${text.slice(0, 120)}`);
    add('Does what its contract asks for', asked, askedNotes);

    // -- Review ---------------------------------------------------------------
    const review = contract.review;
    const reviewed =
      review &&
      typeof review.head === 'string' &&
      review.head.length >= 7 &&
      head.startsWith(review.head) &&
      reason(review.by);
    await_(
      'An independent review of this exact commit is recorded',
      reviewed
        ? []
        : [
            `The integrator records who reviewed ${head.slice(0, 12)} under "review".`,
          ],
      reviewed ? [`by ${review.by}`] : [],
    );

    // -- Verdict ---------------------------------------------------------------
    const failing = checks.filter((each) => each.state === 'fail');
    failed = failing.length > 0;
    const waiting = checks.filter((each) => each.state === 'pending');
    const done = !failed && waiting.length === 0;
    const verdict = failed
      ? 'fail'
      : done
        ? 'pass'
        : 'pass-awaiting-integrator';
    console.log(
      failed
        ? `\nNOT SAFE TO MERGE: ${failing.length} of ${checks.length} checks failed.`
        : done
          ? '\nSAFE TO MERGE: every check passed.'
          : `\nEvery automatic check passed. It may not be merged until the integrator has recorded the ${waiting.length === 1 ? 'one thing' : `${waiting.length} things`} marked "wait".`,
    );
    if (options.localGate && gateDiffers) {
      console.log(
        'This run used a gate that differs from the branch, so it does not count for merging.',
      );
    }
    if (options.pr) {
      fs.writeFileSync(
        path.join(cacheDir, `pr-${options.pr}.json`),
        JSON.stringify(
          {
            pr: options.pr,
            issue: options.issue,
            base,
            head,
            mergedTree,
            gate: gateTree(base),
            verdict: gateDiffers ? 'local-gate' : verdict,
            failing: failing.map((each) => each.name),
            at: new Date().toISOString(),
          },
          null,
          2,
        ),
      );
    }
    if (options.pr && options.post && !gateDiffers) {
      must(
        'gh',
        [
          'api',
          '-X',
          'POST',
          `repos/{owner}/{repo}/statuses/${head}`,
          '-f',
          `state=${failed ? 'failure' : done ? 'success' : 'pending'}`,
          '-f',
          'context=delta-gate',
          '-f',
          `description=${failed ? `${failing.length} of ${checks.length} checks failed` : done ? `All ${checks.length} checks passed` : 'Automatic checks passed; the integrator has still to record its review'}`,
        ],
        {cwd: ROOT},
      );
    }
  } finally {
    fs.rmSync(lock, {recursive: true, force: true});
    for (const pid of sh('pgrep', ['-f', path.basename(scratch)])
      .stdout.trim()
      .split('\n')
      .filter(Boolean)) {
      try {
        process.kill(Number(pid));
      } catch {}
    }
    if (options.keep) console.log(`\nKept ${scratch}`);
    else {
      for (const dir of worktrees)
        sh('git', ['worktree', 'remove', '--force', dir], {cwd: ROOT});
      fs.rmSync(scratch, {recursive: true, force: true});
      sh('git', ['worktree', 'prune'], {cwd: ROOT});
    }
  }
  return failed ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Landing

// Stages the merge of a pull request that `check` passed, in the checkout this
// runs from, and confirms the staged tree is the one that was tested. The
// commit and the push are left to the integrator, so the commit is made with
// the repository's hooks and signing in the usual way.
function land(options) {
  if (!options.pr) throw new GateError('Give the pull request: --pr <number>.');
  const cacheDir = path.join(
    git('rev-parse', '--path-format=absolute', '--git-common-dir'),
    'delta-gate',
  );
  const stampFile = path.join(cacheDir, `pr-${options.pr}.json`);
  if (!fs.existsSync(stampFile))
    throw new GateError(`#${options.pr} has not been checked.`);
  const stamp = JSON.parse(fs.readFileSync(stampFile, 'utf8'));
  git(
    'fetch',
    '-q',
    'origin',
    `+refs/heads/${BASE_BRANCH}:refs/remotes/origin/${BASE_BRANCH}`,
  );
  const base = git('rev-parse', `origin/${BASE_BRANCH}`);
  const pr = JSON.parse(
    must(
      'gh',
      ['pr', 'view', String(options.pr), '--json', 'headRefOid,state'],
      {cwd: ROOT},
    ),
  );
  const stale = [];
  if (stamp.verdict !== 'pass')
    stale.push(`its last check ended "${stamp.verdict}"`);
  if (stamp.base !== base)
    stale.push(`origin/${BASE_BRANCH} has moved since it was checked`);
  if (stamp.head !== pr.headRefOid)
    stale.push('the pull request has new commits since it was checked');
  if (stamp.gate !== gateTree(base))
    stale.push('the gate has changed since it was checked');
  if (pr.state !== 'OPEN') stale.push(`the pull request is ${pr.state}`);
  if (git('status', '--porcelain', '--untracked-files=no') !== '')
    stale.push('this checkout has uncommitted changes');
  if (git('rev-parse', 'HEAD') !== base)
    stale.push(`this checkout is not at origin/${BASE_BRANCH}`);
  if (stale.length)
    throw new GateError(`#${options.pr} can't be merged: ${stale.join('; ')}.`);

  git('fetch', '-q', 'origin', `refs/pull/${options.pr}/head`);
  must('git', ['merge', '--no-commit', '--no-ff', stamp.head], {cwd: ROOT});
  const tree = git('write-tree');
  if (tree !== stamp.mergedTree) {
    sh('git', ['merge', '--abort'], {cwd: ROOT});
    throw new GateError(
      `The merge gives tree ${tree}, not the tested ${stamp.mergedTree}. Nothing was merged.`,
    );
  }
  console.log(
    `The merge of #${options.pr} is staged and is the tree that was tested (${tree}).\nCommit it, then: git push origin HEAD:${BASE_BRANCH}`,
  );
  return 0;
}

// Whether the gate being run is anything but the one on `base`.
function localGateDiffers(base) {
  return (
    fs.realpathSync(HERE) !== fs.realpathSync(path.join(ROOT, GATE)) ||
    sh('git', ['diff', '--quiet', base, '--', GATE], {cwd: ROOT}).status !==
      0 ||
    git('status', '--porcelain', '--', GATE) !== ''
  );
}

// The gate that judges is the one on the base branch. When the copy that was
// started differs from it, this runs the base branch's copy in its place and
// returns its exit code.
function runBaseCopy(options) {
  if (process.env.DELTA_GATE_COPY || options.localGate) return undefined;
  git(
    'fetch',
    '-q',
    'origin',
    `+refs/heads/${BASE_BRANCH}:refs/remotes/origin/${BASE_BRANCH}`,
  );
  const base = git('rev-parse', `origin/${BASE_BRANCH}`);
  if (!localGateDiffers(base)) return undefined;
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-gate-copy-'));
  try {
    const archive = execFileSync('git', ['archive', base, '--', GATE], {
      cwd: ROOT,
      maxBuffer: BUFFER,
    });
    execFileSync('tar', ['-x', '-C', copy], {input: archive});
    console.log(
      `note: running the gate from origin/${BASE_BRANCH}; the copy in this checkout differs from it.\n`,
    );
    const result = spawnSync(
      process.execPath,
      [path.join(copy, GATE, 'gate.mjs'), ...process.argv.slice(2)],
      {stdio: 'inherit', env: {...process.env, DELTA_GATE_COPY: '1'}},
    );
    return result.status ?? 2;
  } finally {
    fs.rmSync(copy, {recursive: true, force: true});
  }
}

try {
  const options = parseArgs(process.argv.slice(2));
  const delegated =
    options.command === 'check' || options.command === 'land'
      ? runBaseCopy(options)
      : undefined;
  if (delegated !== undefined) process.exitCode = delegated;
  else if (options.command === 'check') process.exitCode = check(options);
  else if (options.command === 'land') process.exitCode = land(options);
  else
    throw new GateError(
      'Usage: gate.mjs check|land (see the comment at the top of the file).',
    );
} catch (error) {
  if (!(error instanceof GateError)) throw error;
  console.error(`\ngate: ${error.message}`);
  process.exitCode = 2;
}
