// A `deltaBinary` may be a wrapper script that runs `delta` as its child
// rather than replacing itself with it: every long-lived `delta` process is
// stopped with whatever it started, when pi exits and when a later pi cleans
// up after a killed one, and only processes this extension started are
// stopped (S13.3; live report, S13.3 entry).
import assert from 'node:assert/strict';
import {type ChildProcess, spawn} from 'node:child_process';
import {readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import {
  type ChildRecord,
  isDeltaChild,
  type ProcessOps,
  stopOrphans,
} from '../store.ts';
import {
  type FakeDelta,
  newSession,
  privateSession,
  REPO_CHECKOUT,
  simpleRun,
  waitFor,
  withFake,
} from './helpers.ts';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The fake's own long-lived processes (the wrappers' children). */
function fakePids(fake: FakeDelta): number[] {
  const {pids} = fake.state();
  return [...pids.watch, ...pids.append, ...pids.mount].filter(alive);
}

describe('a deltaBinary that is a wrapper script (R5-5)', () => {
  it('has what it started stopped when the session shuts down', () =>
    withFake(async (fake, sessions) => {
      const deltaBinary = fake.wrapper();
      const {session, host} = privateSession(fake, sessions, {
        config: {deltaBinary},
      });
      simpleRun(session, host, 'a question', 'an answer');
      await waitFor(
        () =>
          session.status().connection === 'connected' &&
          session.status().queued === 0 &&
          session.status().mount.state === 'mounted',
        'synced',
      );
      const started = fakePids(fake);
      assert.ok(started.length >= 3, JSON.stringify(fake.state().pids));
      await session.shutdown();
      await waitFor(
        () => started.every((pid) => !alive(pid)),
        `every delta process stopped (${started.filter(alive)} left)`,
        3000,
      );
    }));

  it('has what it started stopped by the next pi after pi was killed', () =>
    withFake(async (fake, sessions) => {
      const deltaBinary = fake.wrapper();
      const a = newSession(fake, {
        checkout: REPO_CHECKOUT(fake.root),
        pid: 3_999_970,
        config: {deltaBinary},
      });
      simpleRun(a.session, a.host, 'a question', 'an answer');
      await waitFor(
        () =>
          a.session.status().connection === 'connected' &&
          a.session.status().queued === 0,
        'synced',
      );
      await a.session.shutdown();
      // What a killed pi leaves: its watch, run by the wrapper, still
      // running, and recorded as its child.
      const statePath = path.join(fake.stateDir, 'session-1.json');
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      const wrapper: ChildProcess = spawn(
        deltaBinary,
        [
          '--json',
          'thread',
          'watch',
          state.threadId,
          '--source',
          'pi',
          '--external-id',
          'session-1',
        ],
        {stdio: 'ignore'},
      );
      try {
        await waitFor(() => fakePids(fake).length === 1, 'the watch started');
        const [inner] = fakePids(fake) as [number];
        assert.notEqual(inner, wrapper.pid, 'the wrapper runs it as a child');
        state.owner = {
          pid: 3_999_970,
          children: [{pid: wrapper.pid, kind: 'watch', target: state.threadId}],
        };
        writeFileSync(statePath, JSON.stringify(state));

        privateSession(fake, sessions, {config: {deltaBinary}});
        await waitFor(
          () => !alive(inner) && !alive(wrapper.pid as number),
          'the wrapper and its delta stopped',
          4000,
        );
      } finally {
        wrapper.kill('SIGKILL');
      }
    }));
});

describe('a recorded delta child run by a shell (R5-5)', () => {
  const bin = '/opt/delta/bin/delta';
  const child: ChildRecord = {pid: 1, kind: 'watch', target: 'T-1'};
  const args = '--json thread watch T-1 --source pi';

  it('is recognised', () => {
    for (const command of [
      `/bin/sh ${bin} ${args}`,
      `sh ${bin} ${args}`,
      `/bin/bash ${bin} ${args}`,
      `bash -e ${bin} ${args}`,
      `/bin/zsh ${bin} ${args}`,
      `/bin/dash -eu ${bin} ${args}`,
    ]) {
      assert.ok(isDeltaChild(command, bin, child), command);
    }
    assert.ok(
      isDeltaChild(`/bin/sh /usr/local/bin/delta ${args}`, 'delta', child),
    );
  });

  it('is not confused with something else', () => {
    for (const command of [
      // A command string, not a script: not how pi starts it.
      `/bin/sh -c ${bin} ${args}`,
      `sh -c "${bin} ${args}"`,
      // Another script, or another interpreter.
      `/bin/sh /opt/other/delta ${args}`,
      `/bin/sh ${bin}-old ${args}`,
      `python3 ${bin} ${args}`,
      `/usr/bin/vim ${bin} ${args}`,
      // Not the recorded child.
      `/bin/sh ${bin} --json thread watch T-2 --source pi`,
      `/bin/sh ${bin} --json thread append T-1`,
      `/bin/sh ${bin}`,
      '/bin/sh',
    ]) {
      assert.ok(!isDeltaChild(command, bin, child), command);
    }
  });
});

describe('stopping what an orphan started (R5-5)', () => {
  const bin = '/opt/delta/bin/delta';
  const args = '--json thread watch T-1 --source pi';
  const leader: ChildRecord = {pid: 10, kind: 'watch', target: 'T-1'};

  it('kills it only while it is the process that was found', async () => {
    const signals: string[] = [];
    // The wrapper stops at once; what it started ignores SIGTERM, and 11's
    // PID is meanwhile another program's.
    const alive = new Set([10, 11, 12]);
    const ops: ProcessOps = {
      isAlive: (pid) => alive.has(pid),
      startTime: () => undefined,
      commandLine: async (pid) =>
        pid === 10
          ? `/bin/sh ${bin} ${args}`
          : pid === 11
            ? 'vim notes.txt'
            : `/real/delta ${args}`,
      descendants: async () => [
        {pid: 11, command: `/real/delta ${args}`},
        {pid: 12, command: `/real/delta ${args}`},
      ],
      kill: (pid, signal) => {
        signals.push(`${pid} ${signal}`);
        if (pid === 10) alive.delete(10);
      },
    };
    const {killed, gone} = await stopOrphans([leader], 1, bin, ops);
    assert.deepEqual(killed, [10]);
    assert.ok(gone.has(10));
    assert.deepEqual(signals, [
      '10 SIGTERM',
      '11 SIGTERM',
      '12 SIGTERM',
      '12 SIGKILL',
    ]);
  });

  it('lists nothing for a process that is not the recorded child', async () => {
    let listed = false;
    const signals: string[] = [];
    const ops: ProcessOps = {
      isAlive: () => true,
      startTime: () => undefined,
      commandLine: async () => `/bin/sh /opt/other/delta ${args}`,
      descendants: async () => {
        listed = true;
        return [{pid: 11, command: 'x'}];
      },
      kill: (pid, signal) => {
        signals.push(`${pid} ${signal}`);
      },
    };
    const {killed} = await stopOrphans([leader], 1, bin, ops);
    assert.deepEqual(killed, []);
    assert.equal(listed, false);
    assert.deepEqual(signals, []);
  });
});
