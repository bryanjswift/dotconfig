# Delta CLI stand-in

[Archived fake-delta.mjs](https://github.com/bryanjswift/dotconfig/blob/8525689efe065dd1ec161bbae604e420e4674f07/config/pi/extensions/delta/test/fake-delta.mjs) · [Reference notes](README.md)

This is a historical listing, not a runnable test. Section numbers in the
comments refer to the archived documents, not the current specification.

```js
// A fake `delta` for the extension's tests. It keeps its state in
// $FAKE_DELTA_DIR/state.json (guarded by a mkdir lock, since the append,
// watch and mount children run at once) and reads scripted failures from
// $FAKE_DELTA_DIR/script.json. Output shapes follow the Delta CLI contract
// reference. Every invocation's arguments are logged to calls.jsonl, and
// each `thread capture stop` adds a line to events.jsonl as it finishes.
//
// The switches in script.json, all optional, are defined and documented in
// `switches.ts`. The fake exits with an error on one it doesn't define.
//
// `thread capture` follows the contract reference: only the `claude-code` and
// `pi` sources, and a `stop` may run before its `start`, which then captures
// what happened between the two times. Captures are in `state.captures`. What
// the real command prints on success has not been observed, so the fake's
// output is made up and the extension doesn't read it.
//
// Worktrees follow Delta's rules: a directory is bound to the first worktree
// mounted on it, and mounting a different worktree there fails; a thread
// takes one worktree per repository.
//
// Child threads follow the live child probe (contract section 11):
// `thread create --parent P --name N [--shared-worktrees]` takes no audience
// (`--organization` with `--parent` is a usage error, exit 2), follows the
// root's visibility, and prints a `reference` (`<root>#s=<key>`) that
// `status`, `append`, `watch`, `capture`, `share` and `worktree attach`
// accept as well as its `thread_id`. The same external ID under another
// parent, or of a top-level thread, is `identity_mismatch`. A shared child
// copies the parent's attached worktrees at creation and never follows
// later attaches. `capture start` on a child with no worktree is
// `checkout_inactive`. Sharing a child shares its root; unsharing one is
// refused.
//
// Turns follow the contract's turn protocol: a `running` record takes over
// whatever turn is running in the thread, any producer's, and a watch sees
// `producer.turn` events only for its own producer (events stored with a
// `producer` key), and `turn` events for the whole thread, starting with the
// thread's state after `live`.
//
// What a record does follows the resend probe (contract 3.2 and 3.10): agent
// records (`agent_message`, `agent_thought`, `tool_call_update`, `idle`)
// naming a turn that isn't running are `fenced`, but a `user_message` is
// recorded whatever turn it names. A `tool_call_update` for a call that a
// different turn of the producer stored is `fenced` even while its own turn
// runs, and writes nothing. A message sent again under the same `messageId`,
// in any turn, replaces that message where it first appeared; `content` that
// is `null`, `[]` or only empty text removes it, and omitting `content`
// changes nothing. What the thread shows as a result is kept per thread in
// `shown` (one entry per message or tool call, in the order they first
// appeared, removed ones marked); the fake doesn't merge adjacent messages
// as Delta does.

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import {enableCompileCache} from 'node:module';
import path from 'node:path';
import {createInterface} from 'node:readline';

// Removing the types from `switches.ts` would add about 25 ms to every start
// of the fake; the compile cache keeps the result from one start to the next.
enableCompileCache();
const {checkSwitches} = await import('./switches.ts');

const dir = process.env.FAKE_DELTA_DIR;
if (!dir) {
  process.stderr.write('FAKE_DELTA_DIR not set\n');
  process.exit(2);
}
const stateFile = path.join(dir, 'state.json');
const scriptFile = path.join(dir, 'script.json');
const lockDir = path.join(dir, 'lock.d');

const sleepSync = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Takes the lock. One older than `STALE_LOCK_MS` was left by a fake that
 * was killed holding it (every holder lets go within milliseconds), and is
 * broken. The tests' side (`helpers.ts`) does the same.
 */
const STALE_LOCK_MS = 2000;

function withLock(fn) {
  for (let i = 0; ; i++) {
    try {
      mkdirSync(lockDir);
      break;
    } catch {
      if (i > 2000) throw new Error('lock timeout');
      try {
        if (Date.now() - statSync(lockDir).mtimeMs > STALE_LOCK_MS) {
          rmdirSync(lockDir);
        }
      } catch {
        // gone already
      }
      sleepSync(2);
    }
  }
  try {
    const state = readState();
    const result = fn(state);
    const tmp = `${stateFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 1));
    renameSync(tmp, stateFile);
    return result;
  } finally {
    rmdirSync(lockDir);
  }
}

function readState() {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    return {};
  }
}

function norm(state) {
  state.threads ??= {};
  state.producers ??= {};
  state.events ??= [];
  state.worktrees ??= [];
  state.consumed ??= {};
  state.pids ??= {watch: [], mount: [], append: []};
  state.counter ??= 0;
  state.bindings ??= {};
  state.mounts ??= [];
  state.captures ??= [];
  return state;
}

/**
 * Waits while the switch `name` is set (a list names one under another). A
 * script that can't be read as JSON
 * is one the test is writing just then: it changes nothing, where `script()`
 * would read it as no switches at all and let go too soon.
 */
async function whileHeld(name, each = () => {}) {
  for (;;) {
    let switches;
    try {
      switches = JSON.parse(readFileSync(scriptFile, 'utf8'));
    } catch (err) {
      if (err?.code === 'ENOENT') return;
    }
    if (switches && ![name].flat().reduce((v, k) => v?.[k], switches)) return;
    await sleep(25);
    each();
  }
}

function script() {
  let switches;
  try {
    switches = JSON.parse(readFileSync(scriptFile, 'utf8'));
  } catch {
    return {};
  }
  checkSwitches(switches);
  return switches;
}

// Synchronous writes: on macOS, pipe writes are asynchronous and would be
// lost by process.exit.
const out = (v) => writeSync(1, `${JSON.stringify(v)}\n`);
const fail = (error, code = 1, pretty = false) => {
  writeSync(
    1,
    `${pretty ? JSON.stringify({error}, null, 2) : JSON.stringify({error})}\n`,
  );
  writeSync(2, `delta: ${error.message}\n`);
  process.exit(code);
};
const disconnected = {
  code: 'failed',
  reason: 'remote',
  message: 'disconnected',
  retryable: true,
};

function failFirst(name) {
  const n = script().failFirst?.[name] ?? 0;
  if (!n) return false;
  return withLock((s) => {
    norm(s);
    const used = s.consumed[`failFirst.${name}`] ?? 0;
    if (used >= n) return false;
    s.consumed[`failFirst.${name}`] = used + 1;
    return true;
  });
}

/** Whether the line an append just read is lost with its process. */
function lineFails() {
  const n = script().appendFailLines ?? 0;
  if (!n) return false;
  return withLock((s) => {
    norm(s);
    const used = s.consumed.appendFailLines ?? 0;
    if (used >= n) return false;
    s.consumed.appendFailLines = used + 1;
    return true;
  });
}

/** Whether this `stop` fails: always, or the first `times` while scripted. */
function stopFails(times) {
  if (times === undefined) return true;
  return withLock((s) => {
    norm(s);
    const used = s.consumed['capture.stopError'] ?? 0;
    if (used >= times) return false;
    s.consumed['capture.stopError'] = used + 1;
    return true;
  });
}

// ---------------------------------------------------------------------------

let argv = process.argv.slice(2);
appendFileSync(path.join(dir, 'calls.jsonl'), `${JSON.stringify(argv)}\n`);
argv = argv.filter((a) => a !== '--json');

function flag(name) {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
}
function bool(name) {
  const i = argv.indexOf(name);
  if (i < 0) return false;
  argv.splice(i, 1);
  return true;
}

const [group, command] = argv;
argv = argv.slice(2);

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Whether the thread's Cloud record exists. */
function uploaded(t) {
  if (t.uploadedAt === undefined || t.uploadedAt === null) return !!t.url;
  return Date.now() - t.uploadedAt >= (script().uploadDelayMs ?? 0);
}

/** The thread's URL, once it exists. */
function urlOf(t) {
  const delay = script().linkDelayMs ?? 0;
  if (!t.url || !uploaded(t)) return null;
  return Date.now() - (t.createdAt ?? 0) >= delay ? t.url : null;
}

const key = (source, externalId) => `${source}|${externalId}`;

/** A thread's ID from its ID or, for a child, its reference. */
function resolve(s, given) {
  if (!given) return given;
  if (s.threads?.[given]) return given;
  const shareKey = given.split('#s=')[1];
  if (!shareKey) return given;
  const found = Object.values(s.threads ?? {}).find(
    (t) => t.shareKey === shareKey,
  );
  return found ? found.id : given;
}

/** The top of a thread's tree. */
function rootOf(s, t) {
  let r = t;
  while (r?.parent && s.threads[r.parent]) r = s.threads[r.parent];
  return r;
}

function producerInfo(p) {
  if (!p) return null;
  return {
    source: p.source,
    external_id: p.externalId,
    actor_id: p.records.length ? `actor-${p.externalId}` : null,
    next_sequence: p.nextSequence,
    turn: p.turn,
  };
}

function pushEvent(s, threadId, event, producer) {
  s.events.push(
    producer === undefined
      ? {thread: threadId, event}
      : {thread: threadId, producer, event},
  );
}

/** Whether any producer's turn is running in the thread. */
function threadRunning(s, threadId) {
  return Object.values(s.producers).some(
    (p) => p.threadId === threadId && p.turn?.status === 'running',
  );
}

/** Adds this process to `oneshot-pids.jsonl`, under `command`. */
function logPid(command) {
  appendFileSync(
    path.join(dir, 'oneshot-pids.jsonl'),
    `${JSON.stringify({command, pid: process.pid})}\n`,
  );
}

async function main() {
  if (script().offline) fail(disconnected, group === 'worktree' ? 2 : 1);
  const name = `${group} ${command}`;
  const delay = script().delays?.[name];
  const held = script().held?.[name];
  if (delay) {
    logPid(name);
    await sleep(delay);
  }
  if (held) {
    if (script().heldIgnoreTerm) {
      process.on('SIGTERM', () => logPid(`${name} SIGTERM`));
    }
    // Only now: a test that sees it may signal it.
    logPid(name);
    await whileHeld(['held', name]);
  }
  if (group === 'thread' && command === 'contract') {
    out({operation: 'contract', ...(script().contract ?? {min: 8, max: 13})});
    return;
  }
  if (group === 'auth' && command === 'status') {
    if (failFirst('auth')) fail(disconnected, 2);
    if (script().signedOut) {
      out({status: 'signed_out'});
      process.exit(1);
    }
    out({
      status: 'signed_in',
      account: {account_id: 'acct-1', login: 'tester'},
    });
    return;
  }
  if (group === 'org' && command === 'current') {
    out({
      operation: 'current',
      organization: {id: 'org-1', name: 'Org', current: true},
    });
    return;
  }
  if (group === 'thread' && command === 'create') {
    if (failFirst('create')) fail(disconnected);
    const source = flag('--source');
    const externalId = flag('--external-id');
    const organization = flag('--organization');
    const visibility = flag('--visibility');
    const parentGiven = flag('--parent');
    const name = flag('--name');
    const shared = bool('--shared-worktrees');
    const isolated = bool('--isolated-worktrees');
    if (parentGiven !== undefined) {
      const childError = script().childCreateError;
      if (childError) fail(childError);
      if (organization !== undefined) {
        usage(
          "the argument '--parent <THREAD>' cannot be used with '--organization <ORG_ID>'",
        );
      }
      if (shared && isolated) {
        usage(
          "the argument '--shared-worktrees' cannot be used with '--isolated-worktrees'",
        );
      }
      const result = withLock((s) => {
        norm(s);
        const parentId = resolve(s, parentGiven);
        const parent = s.threads[parentId];
        if (!parent) return {error: 'not_visible'};
        const k = key(source, externalId);
        const existing = s.producers[k];
        if (existing) {
          const t = s.threads[existing.threadId];
          if (t.parent !== parentId) {
            return {
              error: 'identity_mismatch',
              message: t.parent
                ? 'this producer identity is bound to a child of another parent'
                : 'this producer identity is bound to a top-level thread',
            };
          }
          return {thread_id: t.id, created: false, reference: t.reference};
        }
        s.counter++;
        const id = `thread-${s.counter}`;
        const shareKey = `k${s.counter}`;
        const root = rootOf(s, parent);
        const t = {
          id,
          parent: parentId,
          reference: `${root.id}#s=${shareKey}`,
          shareKey,
          url: null,
          items: [],
          title: name && name.trim() !== '' ? name : null,
          createdAt: Date.now(),
          worktrees: shared ? [...(parent.worktrees ?? [])] : [],
          worktreeMode: shared ? 'shared' : isolated ? 'isolated' : 'none',
          agentSpawned: true,
        };
        s.threads[id] = t;
        s.producers[k] = {
          source,
          externalId,
          threadId: id,
          nextSequence: 1,
          records: [],
          turn: null,
          turns: [],
        };
        return {thread_id: id, created: true, reference: t.reference};
      });
      if (result.error === 'not_visible') {
        fail({
          code: 'not_visible',
          reason: 'not_visible',
          message:
            'this thread is not known locally; retry when Delta can reach the server',
          retryable: false,
        });
      }
      if (result.error) {
        fail({
          code: 'failed',
          reason: result.error,
          message: result.message,
          retryable: false,
        });
      }
      out({operation: 'created', ...result});
      return;
    }
    const result = withLock((s) => {
      norm(s);
      const k = key(source, externalId);
      const existing = s.producers[k];
      if (existing && s.threads[existing.threadId]?.parent) {
        return {
          error: {
            code: 'failed',
            reason: 'identity_mismatch',
            message:
              'this producer identity is bound to a child of another parent',
            retryable: false,
          },
        };
      }
      if (existing) {
        const t = s.threads[existing.threadId];
        if (organization) t.organization = organization;
        if (visibility && !t.visibility) t.visibility = visibility;
        return {thread_id: existing.threadId, created: false};
      }
      s.counter++;
      const id = `thread-${s.counter}`;
      s.threads[id] = {
        id,
        organization,
        visibility,
        url: null,
        items: [],
        title: 'Recorded conversation',
        createdAt: Date.now(),
        worktrees: [],
      };
      s.producers[k] = {
        source,
        externalId,
        threadId: id,
        nextSequence: 1,
        records: [],
        turn: null,
        turns: [],
      };
      return {thread_id: id, created: true};
    });
    if (result.error) fail(result.error);
    out({operation: 'created', ...result});
    return;
  }
  if (group === 'thread' && command === 'status') {
    if (failFirst('status')) fail(disconnected, 1, true);
    const source = flag('--source');
    const externalId = flag('--external-id');
    const s = norm(readState());
    const threadId = resolve(s, argv[0]);
    const t = s.threads[threadId];
    if (!t) {
      fail(
        {
          code: 'invalid_reference',
          reason: 'invalid_reference',
          message: 'no such thread',
          retryable: false,
        },
        1,
        true,
      );
    }
    const p = s.producers[key(source, externalId)];
    const url = urlOf(t);
    // A child has no audience of its own: it follows its root's.
    const audience = rootOf(s, t).visibility;
    out({
      operation: 'status',
      thread_id: threadId,
      title: t.title,
      url,
      visibility: url && !script().noVisibility ? audience : null,
      upload: {
        state: url && uploaded(t) ? 'uploaded' : 'queued',
        organization_id: t.organization,
        error: null,
      },
      access: {state: url ? 'granted' : 'local_only', is_owner: true},
      worktrees: {
        status: 'available',
        items: (t.worktrees ?? []).map((w) => ({
          reference: `${w}#t=${w}-timeline.1`,
          checkouts: [],
        })),
      },
      producer: producerInfo(p) ?? {
        source,
        external_id: externalId,
        actor_id: null,
        next_sequence: 1,
        turn: null,
      },
    });
    return;
  }
  if (group === 'thread' && command === 'capture') {
    await capture();
    return;
  }
  if (group === 'thread' && command === 'append') {
    await append();
    return;
  }
  if (group === 'thread' && command === 'watch') {
    await watch();
    return;
  }
  if (
    group === 'thread' &&
    (command === 'share' || command === 'unshare' || command === 'invite')
  ) {
    const given = argv[0];
    const emails = argv.slice(1).filter((a) => !a.startsWith('--'));
    flag('--visibility');
    let threadId = given;
    const result = withLock((s) => {
      norm(s);
      threadId = resolve(s, given);
      let t = s.threads[threadId];
      if (!t) return undefined;
      if (t.parent) {
        if (command === 'unshare') return {subthread: true};
        // Sharing a child shares the whole tree, from its root.
        t = rootOf(s, t);
      }
      if (command === 'unshare' && !uploaded(t)) return {noRecord: true};
      // Sharing and inviting upload the thread first if needed.
      t.url ??= `https://delta.dev/join/${threadId}`;
      t.uploadedAt ??= Date.now();
      if (command === 'share') t.visibility = 'organization';
      if (command === 'unshare') t.visibility = 'private';
      // As observed live: one result per address, exit 0 whatever they say.
      const results = [];
      if (command === 'invite') {
        t.invited ??= [];
        for (const email of emails) {
          if (!email.includes('@')) {
            results.push({
              status: 'failed',
              email,
              reason: 'invalid_email',
              message: "Email address must contain an '@' sign",
            });
          } else if (t.invited.includes(email)) {
            results.push({
              status: 'failed',
              email,
              reason: 'already_invited',
              message: `User with email ${email} has already been invited to this thread`,
            });
          } else {
            t.invited.push(email);
            results.push({status: 'invited', email});
          }
        }
      }
      return {url: urlOf(t), visibility: t.visibility, results};
    });
    if (!result) {
      fail({code: 'not_visible', message: 'no such thread', retryable: false});
    }
    if (result.subthread) {
      fail(
        {
          code: 'invalid_reference',
          reason: 'invalid_reference',
          message: 'unshare the parent thread, not one of its subthreads',
          retryable: false,
        },
        1,
        true,
      );
    }
    if (result.noRecord) {
      fail(
        {
          code: 'not_shared',
          reason: 'not_shared',
          message: 'this thread has no Cloud record to unshare',
          retryable: false,
        },
        1,
        true,
      );
    }
    if (command === 'invite') {
      out({
        operation: 'invited',
        thread_id: threadId,
        url: result.url,
        results: result.results,
      });
    } else {
      out({
        operation: `${command}d`,
        thread_id: threadId,
        url: result.url,
        visibility: result.visibility,
      });
    }
    return;
  }
  if (group === 'worktree' && command === 'list') {
    const s = norm(readState());
    out({
      operation: 'listed',
      worktrees: s.worktrees.map((w) => ({
        worktree_id: null,
        reference: `${w.id}#t=${w.id}-timeline.1`,
        repository: 'repo',
        timeline: `${w.id}-timeline.1`,
        directories: Object.entries(s.bindings)
          .filter(([, id]) => id === w.id)
          .map(([d]) => d)
          .map((d) => ({
            directory: d,
            state: 'inactive',
            error: null,
            owners: [],
          })),
      })),
      managed_checkouts: [],
    });
    return;
  }
  if (group === 'worktree' && command === 'create') {
    flag('--organization');
    const root = argv[0];
    const id = withLock((s) => {
      norm(s);
      s.counter++;
      const wid = `wt-${s.counter}`;
      s.worktrees.push({id: wid, root, directories: [], attached: []});
      return wid;
    });
    out({operation: 'created', worktree_id: id, reference: id});
    return;
  }
  if (group === 'worktree' && (command === 'attach' || command === 'detach')) {
    const given = flag('--thread');
    let threadId = given;
    const reference = argv[0];
    const id = reference.split('#')[0];
    const ref = (wid) => `${wid}#t=${wid}-timeline.1`;
    const conflict = withLock((s) => {
      norm(s);
      threadId = resolve(s, given);
      const t = s.threads[threadId];
      const w = s.worktrees.find((x) => x.id === id);
      if (t) t.worktrees ??= [];
      if (command === 'detach') {
        if (t) t.worktrees = t.worktrees.filter((x) => x !== id);
        if (w) w.attached = w.attached.filter((x) => x !== threadId);
        return undefined;
      }
      const other = t?.worktrees.find((x) => x !== id);
      if (other) return other;
      if (t && !t.worktrees.includes(id)) t.worktrees.push(id);
      if (w && !w.attached.includes(threadId)) w.attached.push(threadId);
      return undefined;
    });
    const childError = script().childAttachError;
    if (command === 'attach' && childError) {
      const isChild = withLock((s) => !!norm(s).threads[threadId]?.parent);
      if (isChild) fail(childError);
    }
    if (conflict) {
      fail(
        {
          code: 'failed',
          reason: 'worktree_conflict',
          message: `the thread already has worktree ${ref(conflict)} from this repository; detach it with \`delta worktree detach ${ref(conflict)} --thread ${threadId}\` before attaching another`,
          retryable: false,
        },
        2,
        true,
      );
    }
    out({
      operation: command === 'attach' ? 'attached' : 'detached',
      reference: ref(id),
      thread_id: threadId,
    });
    return;
  }
  if (group === 'worktree' && command === 'mount') {
    bool('--existing-checkout');
    const [reference, directory] = argv;
    const sc = script();
    if (sc.mountError) fail(sc.mountError, 2, true);
    if (sc.mountFailTimes) {
      const fails = withLock((s) => {
        norm(s);
        const used = s.consumed.mountFailTimes ?? 0;
        if (used >= sc.mountFailTimes) return false;
        s.consumed.mountFailTimes = used + 1;
        return true;
      });
      if (fails) fail(disconnected, 2, true);
    }
    withLock((s) => {
      norm(s).pids.mount.push(process.pid);
    });
    if (sc.mountHang) {
      process.on('SIGTERM', () => {});
      setInterval(() => {}, 1 << 30);
      return;
    }
    if (sc.mountDelayMs) await sleep(sc.mountDelayMs);
    const id = reference.split('#')[0];
    const refused = withLock((s) => {
      norm(s);
      const bound = s.bindings[directory];
      if (bound && bound !== id) {
        const live = s.mounts.some(
          (m) => m.id === bound && m.dir === directory && alive(m.pid),
        );
        return live
          ? 'checkout belongs to another worktree timeline'
          : `checkout ${directory} is already bound to another worktree`;
      }
      s.bindings[directory] = id;
      const w = s.worktrees.find((x) => x.id === id);
      if (w && !w.directories.includes(directory))
        w.directories.push(directory);
      s.mounts.push({pid: process.pid, id, dir: directory});
      return undefined;
    });
    if (refused) {
      fail(
        {code: 'worktree_conflict', message: refused, retryable: false},
        2,
        true,
      );
    }
    out({
      operation: 'mounted',
      reference: `${id}#t=${id}-timeline.1`,
      directory,
    });
    setInterval(() => {}, 1 << 30);
    return;
  }
  process.stderr.write(`fake delta: unsupported ${group} ${command}\n`);
  process.exit(2);
}

// ---------------------------------------------------------------------------
// thread capture

function usage(message) {
  writeSync(
    2,
    `error: ${message}\n\nUsage: delta thread [OPTIONS] <COMMAND>\n\nFor more information, try '--help'.\n`,
  );
  process.exit(2);
}

async function capture() {
  const sc = script().capture ?? {};
  if (sc.unknownCommand) usage("unrecognized subcommand 'capture'");
  const action = argv.shift();
  if (sc.ignoreTerm) process.on('SIGTERM', () => {});
  appendFileSync(
    path.join(dir, 'oneshot-pids.jsonl'),
    `${JSON.stringify({command: `thread capture ${action}`, pid: process.pid})}\n`,
  );
  const source = flag('--source');
  const externalId = flag('--external-id');
  const toolCallId = flag('--tool-call-id');
  const start = action === 'start';
  if (!start && action !== 'stop') usage(`unrecognized subcommand '${action}'`);
  const ownerPid = start ? flag('--owner-pid') : undefined;
  const startedAt = start ? flag('--started-at') : undefined;
  const endedAt = start ? undefined : flag('--ended-at');
  const [threadId, ...extra] = argv;
  if (!source || !externalId || !toolCallId || !threadId) {
    usage('the following required arguments were not provided');
  }
  if (extra.length) usage(`unexpected argument '${extra[0]}' found`);
  const delay = start ? sc.startDelayMs : sc.stopDelayMs;
  if (delay) await sleep(delay);
  if (source !== 'pi' && source !== 'claude-code') {
    fail({
      code: 'invalid_reference',
      reason: 'invalid_identity',
      message: 'capture supports only the claude-code and pi sources',
      retryable: false,
    });
  }
  const error = start ? sc.startError : sc.stopError;
  if (error && (start || stopFails(sc.stopErrorTimes))) fail(error);
  const known = withLock((s) => {
    norm(s);
    const id = resolve(s, threadId);
    const t = s.threads[id];
    if (!t) return false;
    if (start && t.parent && (t.worktrees ?? []).length === 0) {
      return 'checkout_inactive';
    }
    const found = s.captures.find(
      (c) =>
        c.threadId === id &&
        c.externalId === externalId &&
        c.toolCallId === toolCallId,
    );
    const entry = found ?? {threadId: id, externalId, toolCallId};
    if (!found) s.captures.push(entry);
    if (start) {
      entry.ownerPid = Number(ownerPid ?? process.ppid);
      entry.startedAt = Number(startedAt ?? Date.now());
    } else {
      // Without a start yet, this waits for one.
      entry.endedAt = Number(endedAt ?? Date.now());
    }
    return true;
  });
  if (!known) {
    fail({code: 'not_visible', message: 'no such thread', retryable: false});
  }
  if (known === 'checkout_inactive') {
    fail({
      code: 'checkout_inactive',
      reason: 'checkout_inactive',
      message:
        "none of the thread's checkouts is mounted here, so its edits can't be captured",
      retryable: false,
    });
  }
  if (start && sc.startReplyDelayMs) await sleep(sc.startReplyDelayMs);
  if (!start) {
    const event = {event: 'capture stop done', toolCallId, pid: process.pid};
    appendFileSync(
      path.join(dir, 'events.jsonl'),
      `${JSON.stringify(event)}\n`,
    );
  }
  out({operation: start ? 'capture_started' : 'capture_stopped'});
}

// ---------------------------------------------------------------------------
// thread append

function appendOne(line, source, externalId, given) {
  return withLock((s) => {
    norm(s);
    const threadId = resolve(s, given);
    const k = key(source, externalId);
    const p = s.producers[k];
    const t = s.threads[threadId];
    if (!p || !t || p.threadId !== threadId) {
      return {
        error: {
          code: 'invalid_reference',
          message: 'unknown producer',
          retryable: false,
        },
      };
    }
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      return {
        error: {
          code: 'invalid_record',
          reason: 'invalid_record',
          message: 'invalid recording: bad JSON',
          retryable: false,
        },
      };
    }
    const sc = script();
    for (const [i, r] of (sc.reject ?? []).entries()) {
      const used = s.consumed[`reject.${i}`] ?? 0;
      if (r.sequence === rec.sequence && used < (r.times ?? 1)) {
        s.consumed[`reject.${i}`] = used + 1;
        return {error: r.error};
      }
    }
    if (sc.gapAt === rec.sequence && !s.consumed.gap) {
      s.consumed.gap = true;
      return {
        error: {
          code: 'sequence_gap',
          reason: 'sequence_gap',
          message: `expected sequence ${p.nextSequence + 5}, received ${rec.sequence}`,
          retryable: false,
        },
      };
    }
    const seq = rec.sequence;
    const ts = rec.turnSequence;
    const receipt = (disposition) => ({
      operation: 'appended',
      thread_id: threadId,
      sequence: seq,
      next_sequence: p.nextSequence,
      duplicate: disposition === 'duplicate',
      disposition,
      turn_sequence: ts ?? null,
      version: `v${s.events.length}`,
    });
    if (seq < p.nextSequence) {
      // Delta keeps the original and says `duplicate` whatever was sent;
      // the fake also notes a resend whose content differs, for the tests.
      const stored = p.records.find((r) => r.sequence === seq);
      const same = (r) => JSON.stringify({t: r.turnSequence, u: r.update});
      if (stored && same(stored) !== same(rec)) {
        s.conflicts ??= [];
        s.conflicts.push({sequence: seq, stored, sent: rec});
      }
      return {receipt: receipt('duplicate')};
    }
    if (seq > p.nextSequence) {
      return {
        error: {
          code: 'sequence_gap',
          reason: 'sequence_gap',
          message: `expected sequence ${p.nextSequence}, received ${seq}`,
          retryable: false,
        },
      };
    }
    const u = rec.update ?? {};
    const isRunning =
      u.sessionUpdate === 'state_update' && u.state === 'running';
    if (rec.schemaVersion !== 1) {
      return {
        error: {
          code: 'invalid_record',
          message: `unsupported recording schema ${rec.schemaVersion}`,
          retryable: false,
        },
      };
    }
    if (isRunning && ts !== seq) {
      return {
        error: {
          code: 'invalid_record',
          message:
            'invalid recording: running turnSequence must equal its own sequence',
          retryable: false,
        },
      };
    }
    if (!isRunning && ts !== undefined && !p.turns.includes(ts)) {
      return {
        error: {
          code: 'invalid_record',
          message:
            'invalid recording: turnSequence must name an earlier start sequence',
          retryable: false,
        },
      };
    }
    if (
      ['agent_message', 'agent_thought', 'user_message'].includes(
        u.sessionUpdate,
      ) &&
      typeof u.messageId !== 'string'
    ) {
      return {
        error: {
          code: 'invalid_record',
          message: `invalid recording: ${u.sessionUpdate} requires messageId to be a string`,
          retryable: false,
        },
      };
    }
    let disposition = 'recorded';
    if (isRunning) {
      // Starting a turn takes over the running one, whoever's it is.
      for (const [other, q] of Object.entries(s.producers)) {
        if (q.threadId !== threadId || q.turn?.status !== 'running') continue;
        q.turn.status = 'superseded';
        pushEvent(
          s,
          threadId,
          {
            type: 'producer.turn',
            sequence: q.turn.sequence,
            status: 'superseded',
          },
          other,
        );
      }
      p.turn = {sequence: seq, status: 'running'};
      p.turns.push(seq);
      pushEvent(
        s,
        threadId,
        {type: 'producer.turn', sequence: seq, status: 'running'},
        k,
      );
      pushEvent(s, threadId, {
        type: 'turn',
        state: 'running',
        turn_id: String(p.turns.length),
        user: null,
      });
    } else if (ts !== undefined) {
      if (
        u.sessionUpdate === 'tool_call_update' &&
        p.records.some(
          (r) =>
            r.disposition === 'recorded' &&
            r.update?.sessionUpdate === 'tool_call_update' &&
            r.update.toolCallId === u.toolCallId &&
            r.turnSequence !== ts,
        )
      ) {
        // Stored by another turn, which has ended: Delta takes no more
        // updates to the call, and the running turn carries on.
        disposition = 'fenced';
      } else if (p.turn?.sequence === ts && p.turn.status === 'running') {
        if (u.sessionUpdate === 'state_update' && u.state === 'idle') {
          p.turn.status = 'finished';
          pushEvent(
            s,
            threadId,
            {type: 'producer.turn', sequence: ts, status: 'finished'},
            k,
          );
          pushEvent(s, threadId, {
            type: 'turn',
            state: 'idle',
            turn_id: null,
            user: null,
          });
        }
      } else if (u.sessionUpdate !== 'user_message') {
        disposition = 'fenced';
      }
    } else if (
      p.turns.length > 0 &&
      u.sessionUpdate !== 'user_message' &&
      u.sessionUpdate !== 'session_info_update'
    ) {
      disposition = 'fenced';
    }
    p.nextSequence++;
    p.records.push({...rec, disposition});
    if (disposition === 'recorded') show(t, k, u);
    if (disposition === 'recorded' && sc.recordsAsItems) {
      asItem(s, threadId, t, k, u);
    }
    if (u.sessionUpdate === 'session_info_update' && u.title) t.title = u.title;
    t.url ??= `https://delta.dev/join/${threadId}`;
    t.uploadedAt ??= Date.now();
    return {receipt: receipt(disposition)};
  });
}

/** Text of a message's content, or undefined when it clears the message. */
function messageText(content) {
  if (!Array.isArray(content)) return undefined;
  const text = content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('');
  return text === '' ? undefined : text;
}

/** Updates what thread `t` shows for a record producer `k` got recorded. */
function show(t, k, u) {
  t.shown ??= [];
  if (
    ['user_message', 'agent_message', 'agent_thought'].includes(u.sessionUpdate)
  ) {
    if (!('content' in u)) return; // unchanged
    const key = `${k}|message|${u.messageId}`;
    let entry = t.shown.find((e) => e.key === key);
    if (!entry) {
      entry = {key, kind: u.sessionUpdate, id: u.messageId};
      t.shown.push(entry);
    }
    const text = messageText(u.content);
    entry.removed = text === undefined;
    entry.text = text ?? '';
    return;
  }
  if (u.sessionUpdate === 'tool_call_update') {
    const key = `${k}|tool|${u.toolCallId}`;
    let entry = t.shown.find((e) => e.key === key);
    if (!entry) {
      entry = {key, kind: 'tool_call', id: u.toolCallId, removed: false};
      t.shown.push(entry);
    }
    for (const field of ['name', 'title', 'kind', 'status', 'rawInput']) {
      if (u[field] !== undefined) {
        entry[field === 'kind' ? 'toolKind' : field] = u[field];
      }
    }
    if (Array.isArray(u.content)) {
      entry.output = u.content
        .map((c) => (c?.content?.type === 'text' ? c.content.text : ''))
        .join('');
    }
  }
}

/**
 * With the switch `recordsAsItems`: message `u`, which producer `k` got
 * recorded, as the item every watch of the thread sees but that producer's
 * own. Kept in the thread's items, marked `hiddenFrom`, for the snapshot a
 * later watch begins with.
 */
function asItem(s, threadId, t, k, u) {
  if (!['user_message', 'agent_message'].includes(u.sessionUpdate)) return;
  if (!('content' in u)) return; // unchanged
  const item = {
    id: `${k}|${u.messageId}`,
    kind: u.sessionUpdate,
    author: {user_id: 'acct-1', name: 'tester', actor_id: `actor-${k}`},
    open: false,
    content: {text: messageText(u.content) ?? ''},
  };
  const i = t.items.findIndex((x) => x.id === item.id);
  if (i >= 0) t.items[i] = {...item, hiddenFrom: k};
  else t.items.push({...item, hiddenFrom: k});
  s.events.push({thread: threadId, hiddenFrom: k, event: {type: 'item', item}});
}

/** Whether Delta recorded an update to tool call `id` from this producer. */
function callRecorded(source, externalId, id) {
  if (id === undefined) return false;
  const p = norm(readState()).producers[key(source, externalId)];
  return (p?.records ?? []).some(
    (r) =>
      r.disposition === 'recorded' &&
      r.update?.sessionUpdate === 'tool_call_update' &&
      r.update.toolCallId === id,
  );
}

async function append() {
  const source = flag('--source');
  const externalId = flag('--external-id');
  flag('--acknowledge');
  const threadId = argv[0];
  if (failFirst('append')) fail(disconnected);
  if (script().appendIgnoreTerm) process.on('SIGTERM', () => {});
  withLock((s) => {
    norm(s).pids.append.push(process.pid);
  });
  const delay = script().receiptDelayMs ?? 0;
  const firstDelay = script().firstReceiptDelayMs ?? 0;
  // Delta going away ends a running append, also an idle one.
  const gone = setInterval(() => {
    if (script().offline) fail(disconnected);
  }, 25);
  const rl = createInterface({input: process.stdin});
  let answered = 0;
  for await (const line of rl) {
    if (script().offline || lineFails()) fail(disconnected);
    if (firstDelay) {
      const first = withLock((s) => {
        const k = `uploaded.${threadId}`;
        if (norm(s).consumed[k]) return false;
        s.consumed[k] = true;
        return true;
      });
      if (first) await sleep(firstDelay);
    }
    if (line === '') {
      fail({
        code: 'invalid_record',
        message: 'invalid recording: EOF while parsing a value',
        retryable: false,
      });
    }
    if (delay) await sleep(delay);
    await whileHeld('receiptsHeld');
    if (answered >= (script().receiptsHeldAfter ?? Infinity)) {
      await whileHeld('receiptsHeldAfter');
    }
    if (callRecorded(source, externalId, script().receiptsHeldAfterCall)) {
      await whileHeld('receiptsHeldAfterCall');
    }
    const result = appendOne(line, source, externalId, threadId);
    if (result.error) fail(result.error);
    if (!script().silentReceipts) out(result.receipt);
    answered++;
  }
  clearInterval(gone);
}

// ---------------------------------------------------------------------------
// thread watch

async function watch() {
  const source = flag('--source');
  const externalId = flag('--external-id');
  flag('--participate');
  if (failFirst('watch')) fail(disconnected);
  let threadId = argv[0];
  const self = key(source, externalId);
  const start = withLock((s) => {
    norm(s);
    s.pids.watch.push(process.pid);
    threadId = resolve(s, threadId);
    // Whose turn Delta ends when this watch and pi are both gone (`crash`
    // in the tests' helpers).
    s.watchers ??= [];
    s.watchers.push({pid: process.pid, producer: key(source, externalId)});
    const t = s.threads[threadId];
    if (!t) return undefined;
    return {
      producer: producerInfo(s.producers[key(source, externalId)]),
      items: t.items
        .filter((item) => item.hiddenFrom !== self || script().ownRecordsShown)
        .map(({hiddenFrom: _, ...item}) => item),
      running: threadRunning(s, threadId),
      cursor: s.events.length,
    };
  });
  if (!start) {
    fail({
      code: 'invalid_reference',
      message: 'no such thread',
      retryable: false,
    });
  }
  if (script().watchIgnoreTerm) process.on('SIGTERM', () => {});
  if (script().watchReadyDelayMs) await sleep(script().watchReadyDelayMs);
  out({type: 'ready', thread_id: threadId, producer: start.producer});
  if (script().watchExitAfterReady) process.exit(0);
  for (const item of start.items) out({type: 'item', item});
  out({type: 'live'});
  await whileHeld('watchTurnHeld', () => {
    if (script().offline) fail(disconnected);
  });
  out({
    type: 'turn',
    state: start.running ? 'running' : 'idle',
    turn_id: null,
    user: null,
  });
  let cursor = start.cursor;
  for (;;) {
    await sleep(25);
    if (script().offline) fail(disconnected);
    if (!existsSync(stateFile)) continue;
    const s = norm(readState());
    while (cursor < s.events.length) {
      const e = s.events[cursor++];
      if (e.thread !== threadId) continue;
      if (e.producer !== undefined && e.producer !== self) continue;
      if (e.hiddenFrom === self && !script().ownRecordsShown) continue;
      out(e.event);
    }
  }
}

main().catch((err) => {
  process.stderr.write(`fake delta crashed: ${err?.stack ?? err}\n`);
  process.exit(3);
});
```
