// `/delta status` counts a subagent's thread only once it exists, and
// reports subagents whose thread couldn't be created as such, with their
// records waiting (S12.2; live report, case d7).
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {formatStatus} from '../slash.ts';
import {sleep, waitFor, withFake} from './helpers.ts';
import {
  childDone,
  parentReady,
  Subagent,
  shutdown,
  startParent,
} from './subagent-harness.ts';

describe('subagents in /delta status (R5-6)', () => {
  it("doesn't count threads that could not be created", () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      fake.script({
        childCreateError: {
          code: 'invalid_request',
          message: 'refused',
          retryable: false,
        },
      });
      for (const id of ['child-1', 'child-2']) {
        new Subagent(id, parent.root)
          .load(parent.registry)
          .run('Look into it', 'Done.');
      }
      await waitFor(() => {
        const s = parent.recorder.status();
        return s.state === 'on' && s.failed === 2;
      }, 'both subagents without a thread');
      await sleep(200);
      const status = parent.recorder.status();
      assert.equal(status.state, 'on');
      if (status.state !== 'on') return;
      assert.equal(status.recorded, 0);
      assert.equal(status.recording, 0);
      assert.equal(status.failed, 2);
      assert.ok(status.waiting > 0, JSON.stringify(status));
      const text = formatStatus(parent.session.status());
      assert.match(
        text,
        /Subagents: 0 threads recorded in this session, 0 recording now; 2 subagents' threads could not be created, \d+ records waiting/,
      );
      await shutdown(parent);
    }));

  it('counts a thread once it exists', () =>
    withFake(async (fake, sessions) => {
      const parent = startParent(fake, sessions);
      await parentReady(parent);
      // Its thread is not there yet: nothing counted.
      fake.script({delays: {'thread create': 600}});
      new Subagent('child-1', parent.root)
        .load(parent.registry)
        .run('Look into it', 'Done.');
      await sleep(250);
      const before = parent.recorder.status();
      assert.deepEqual(before, {
        state: 'on',
        recorded: 0,
        recording: 1,
        failed: 0,
        waiting: 0,
      });
      await childDone(parent);
      assert.deepEqual(parent.recorder.status(), {
        state: 'on',
        recorded: 1,
        recording: 0,
        failed: 0,
        waiting: 0,
      });
      await shutdown(parent);
    }));
});
