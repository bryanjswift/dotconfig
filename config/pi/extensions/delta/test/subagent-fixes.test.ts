// Subagents: the fixes made after the review of subagent recording (fix
// list 4, R4-1 to R4-14), against the fake `delta`, with the fake subagent
// of `subagent-harness.ts`.

import assert from 'node:assert/strict';
import {mkdirSync, readFileSync, statSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import {formatStatus} from '../slash.ts';
import {
  newSession,
  REPO_CHECKOUT,
  simpleRun,
  sleep,
  withFake,
} from './helpers.ts';
import {
  childDone,
  parentReady,
  root,
  Subagent,
  shutdown,
  startParent,
  stateFiles,
} from './subagent-harness.ts';

describe('a subagent’s session opened on its own (R4-1)', () => {
  it('is not recorded when the subagent never was, found by where its file is', () =>
    withFake(async (fake, sessions) => {
      const dir = path.join(fake.root, 'pi-subagents', 'sessions');
      mkdirSync(dir, {recursive: true});
      const opened = newSession(fake, {
        sessionId: 'child-unrecorded',
        sessionFile: path.join(dir, 'child-unrecorded.jsonl'),
        checkout: REPO_CHECKOUT(root(fake)),
        subagentSessionsDir: dir,
      });
      sessions.push(opened.session);
      simpleRun(opened.session, opened.host, 'directly', 'answer');
      await sleep(300);
      assert.equal(opened.session.status().connection, 'inactive');
      assert.deepEqual(fake.calls(), [], 'no delta command');
      assert.deepEqual(stateFiles(fake, 'child-unrecorded'), []);
      const text = formatStatus(opened.session.status());
      assert.match(text, /subagent's session/);
      assert.match(text, /isn't recorded on its own/);
      assert.doesNotMatch(text, /subagents package/);
    }));

  it('leaves a recorded subagent’s state as it was, and says what it is', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      const child = new Subagent('child-1', parent.root).load(parent.registry);
      child.run('A task', 'Done');
      await childDone(parent);
      await shutdown(parent);
      const file = path.join(fake.stateDir, 'child-1.json');
      const before = readFileSync(file, 'utf8');
      const mtime = statSync(file).mtimeMs;
      await sleep(20);
      // Opened from wherever the file was copied to: the state says it is a
      // subagent's.
      const opened = newSession(fake, {
        sessionId: 'child-1',
        sessionFile: '/tmp/elsewhere/child-1.jsonl',
        checkout: REPO_CHECKOUT(root(fake)),
      });
      sessions.push(opened.session);
      simpleRun(opened.session, opened.host, 'directly', 'answer');
      await sleep(200);
      assert.equal(opened.session.status().connection, 'inactive');
      assert.equal(readFileSync(file, 'utf8'), before);
      assert.equal(statSync(file).mtimeMs, mtime);
      assert.deepEqual(
        stateFiles(fake, 'child-1').sort(),
        ['child-1.journal.jsonl', 'child-1.json'].sort(),
        'no lock taken',
      );
      const text = formatStatus(opened.session.status());
      assert.match(text, /subagent's session/);
      assert.doesNotMatch(text, /subagents package/);
    }));

  it('still records a session outside the subagents’ directory', () =>
    withFake(async (fake, sessions) => {
      const dir = path.join(fake.root, 'pi-subagents', 'sessions');
      const opened = newSession(fake, {
        sessionFile: path.join(fake.root, 'pi-subagents', 'other.jsonl'),
        checkout: REPO_CHECKOUT(root(fake)),
        subagentSessionsDir: dir,
      });
      sessions.push(opened.session);
      simpleRun(opened.session, opened.host, 'a prompt', 'an answer');
      await sleep(50);
      assert.notEqual(opened.session.status().connection, 'inactive');
    }));
});
