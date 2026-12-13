// The reconnect schedule (`reconnect.ts`): which decisions call off a try
// to reconnect that an earlier failure armed (SPEC.md S6.2).

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {ReconnectSchedule} from '../reconnect.ts';

const NOW = 1000;
const ARMED_MS = 60 * 60_000;

/**
 * Runs `fn` with a schedule whose host has a fixed clock, and with
 * `setTimeout` and `clearTimeout` replaced by ones that start no timer:
 * each handle is a fresh object, and the cleared ones are collected.
 */
function withSchedule(
  fn: (schedule: ReconnectSchedule, cleared: Set<object>) => void,
): void {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const cleared = new Set<object>();
  globalThis.setTimeout = (() => ({})) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((handle?: object) => {
    if (handle) cleared.add(handle);
  }) as typeof clearTimeout;
  try {
    const schedule = new ReconnectSchedule({
      now: () => NOW,
      timing: {
        retryBaseMs: ARMED_MS,
        retryMaxMs: ARMED_MS,
        maxConsecutiveFailures: 1,
        killGraceMs: 1,
        reconnectMaxMs: ARMED_MS,
      },
      halted: () => false,
      due: () => assert.fail('no armed try runs here'),
      logRetry: () => {},
    });
    fn(schedule, cleared);
  } finally {
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
  }
}

/** Arms a try, and checks it is armed and not cleared: the control. */
function arm(schedule: ReconnectSchedule, cleared: Set<object>): object {
  schedule.retryLater();
  const handle = schedule.timer as unknown as object;
  assert.ok(handle, 'no try armed');
  assert.equal(cleared.has(handle), false, 'the armed try was cleared');
  assert.equal(schedule.nextConnectAt, NOW + ARMED_MS);
  return handle;
}

describe('a try to reconnect armed by an earlier failure', () => {
  it('is called off when the session waits a time with nothing trying by itself (S6.2)', () =>
    withSchedule((schedule, cleared) => {
      const handle = arm(schedule, cleared);
      schedule.notBefore(200);
      assert.equal(cleared.has(handle), true, 'not called off');
      assert.equal(schedule.timer, undefined);
      assert.equal(schedule.nextConnectAt, NOW + 200);
    }));

  it('is called off when the session waits for the user (S6.2)', () =>
    withSchedule((schedule, cleared) => {
      const handle = arm(schedule, cleared);
      schedule.untilAsked();
      assert.equal(cleared.has(handle), true, 'not called off');
      assert.equal(schedule.timer, undefined);
      assert.equal(schedule.nextConnectAt, Number.POSITIVE_INFINITY);
    }));

  it('stays armed when the session may connect now (S6.2)', () =>
    withSchedule((schedule, cleared) => {
      const handle = arm(schedule, cleared);
      schedule.mayConnectNow();
      assert.equal(cleared.has(handle), false, 'called off');
      assert.equal(schedule.timer, handle);
      assert.equal(schedule.nextConnectAt, 0);
    }));

  it('stays armed when only new triggers wait (S6.2)', () =>
    withSchedule((schedule, cleared) => {
      const handle = arm(schedule, cleared);
      schedule.triggersWait(2000);
      assert.equal(cleared.has(handle), false, 'called off');
      assert.equal(schedule.timer, handle);
      assert.equal(schedule.nextConnectAt, NOW + 2000);
    }));
});
