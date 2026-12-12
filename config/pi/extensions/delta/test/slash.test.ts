// `/delta` with a fake controller and a fake UI, with and without dialogs.

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import type {ActionResult, ShareTarget, StatusSnapshot} from '../session.ts';
import {
  CHOOSE_CANCEL,
  CHOOSE_ORGANIZATION,
  CHOOSE_PRIVATE,
  completeDeltaArgs,
  formatStatus,
  PAUSE_NOTE,
  parseDeltaArgs,
  runDeltaCommand,
  type SlashController,
  type SlashUI,
} from '../slash.ts';

const URL = 'https://delta.dev/join/thread_test';

function snapshot(over: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    enabled: true,
    mode: 'private',
    modeReason: 'default',
    continuing: false,
    connection: 'connected',
    error: undefined,
    threadId: 'thread-1',
    externalId: 'session-1',
    generation: 0,
    url: URL,
    visibility: 'private',
    upload: 'uploaded',
    access: 'granted',
    queued: 3,
    waitingForTurn: false,
    mount: {state: 'mounted', reason: undefined, reference: 'wt-1'},
    hasCheckout: true,
    attribution: {state: 'on'},
    subagents: {state: 'on', recorded: 0, recording: 0, failed: 0, waiting: 0},
    paused: false,
    pausePending: false,
    openTurn: undefined,
    ownedElsewhere: false,
    ownerPid: undefined,
    subagentSession: false,
    remoteActivity: 'context',
    pendingRemoteItems: 0,
    ...over,
  };
}

function fakeController(
  status: Partial<StatusSnapshot> = {},
  results: {share?: ActionResult} = {},
) {
  const calls: string[] = [];
  const shared: ShareTarget[] = [];
  const done = (name: string, message: string): ActionResult => {
    calls.push(name);
    return {ok: true, message};
  };
  const controller: SlashController = {
    status: () => snapshot(status),
    async refreshStatus() {
      calls.push('refreshStatus');
      return snapshot(status);
    },
    async share(target) {
      calls.push('share');
      shared.push(target);
      return results.share ?? {ok: true, message: 'Shared.', url: URL};
    },
    unshare: async () => done('unshare', 'The thread is private again.'),
    pause: () => done('pause', 'Delta paused.'),
    resume: () => done('resume', 'Delta resumed.'),
  };
  return {controller, calls, shared};
}

function fakeUI(
  answers: {hasUI?: boolean; select?: string; confirm?: boolean} = {},
) {
  const shown: {message: string; level: string}[] = [];
  const asked: {kind: string; text: string; options?: string[]}[] = [];
  const ui: SlashUI = {
    hasUI: answers.hasUI ?? true,
    async select(title, options) {
      asked.push({kind: 'select', text: title, options});
      return answers.select;
    },
    async confirm(title, message) {
      asked.push({kind: 'confirm', text: `${title}\n${message}`});
      return answers.confirm ?? false;
    },
    show(message, level) {
      shown.push({message, level});
    },
  };
  const text = () => shown.map((s) => s.message).join('\n');
  return {ui, shown, asked, text};
}

/** The prompt must say what becomes visible. */
function assertSaysWhatIsVisible(text: string) {
  for (const part of [
    /messages/,
    /thinking/,
    /tool calls with their inputs and outputs/,
    /images/,
    /uncommitted and untracked/,
    /not Git-ignored/,
  ]) {
    assert.match(text, part);
  }
}

describe('parseDeltaArgs', () => {
  it('defaults to status', () => {
    assert.deepEqual(parseDeltaArgs(''), {name: 'status'});
    assert.deepEqual(parseDeltaArgs('  status '), {name: 'status'});
  });

  it('reads each share form', () => {
    assert.deepEqual(parseDeltaArgs('share'), {name: 'share'});
    assert.deepEqual(parseDeltaArgs('share org'), {
      name: 'share',
      target: {kind: 'organization'},
    });
    assert.deepEqual(parseDeltaArgs('share private'), {
      name: 'share',
      target: {kind: 'private'},
    });
    assert.deepEqual(
      parseDeltaArgs('share a@example.com,  b@example.com c@example.com'),
      {
        name: 'share',
        target: {
          kind: 'emails',
          emails: ['a@example.com', 'b@example.com', 'c@example.com'],
        },
      },
    );
  });

  it('rejects what it does not understand', () => {
    for (const args of [
      'shar',
      'share everyone',
      'share org private',
      'share org a@example.com',
      'share ,',
      'pause now',
    ]) {
      assert.equal(parseDeltaArgs(args).name, 'usage', args);
    }
  });
});

describe('completeDeltaArgs', () => {
  const values = (prefix: string) =>
    completeDeltaArgs(prefix)?.map((i) => i.value) ?? null;

  it('completes subcommands and the arguments of share', () => {
    assert.deepEqual(values(''), [
      'status',
      'share',
      'unshare',
      'pause',
      'resume',
    ]);
    assert.deepEqual(values('s'), ['status', 'share']);
    // `private` first: Enter on the list takes its first entry.
    assert.deepEqual(values('share '), ['share private', 'share org']);
    assert.deepEqual(values('share p'), ['share private']);
    assert.equal(values('share a@'), null);
    assert.equal(values('pause '), null);
  });

  it('offers nothing for a word that is already complete', () => {
    // Otherwise Enter accepts the completion instead of running the command.
    for (const typed of ['status', 'share', 'pause', 'share private']) {
      assert.equal(values(typed), null, typed);
    }
    assert.deepEqual(values('un'), ['unshare']);
  });
});

describe('formatStatus', () => {
  it('shows the thread, upload, queue and file sync (S12.2)', () => {
    const text = formatStatus(snapshot());
    for (const line of [
      'Mode: private (default)',
      'Syncing: yes',
      `Thread: ${URL}`,
      'Visibility: private',
      'Upload: uploaded',
      'Queued records: 3',
      'File sync: on (two-way)',
      'Paused: no',
    ]) {
      assert.ok(text.split('\n').includes(line), `${line}\n---\n${text}`);
    }
    assert.doesNotMatch(text, /Error/);
  });

  it('counts subagent threads, or says why there are none (S12.2)', () => {
    const line = (subagents: StatusSnapshot['subagents']) =>
      formatStatus(snapshot({subagents}))
        .split('\n')
        .find((l) => l.startsWith('Subagents:'));
    assert.equal(
      line({state: 'on', recorded: 2, recording: 1, failed: 0, waiting: 0}),
      'Subagents: 2 threads recorded in this session, 1 recording now',
    );
    assert.equal(
      line({state: 'on', recorded: 1, recording: 0, failed: 0, waiting: 0}),
      'Subagents: 1 thread recorded in this session, 0 recording now',
    );
    assert.equal(
      line({state: 'on', recorded: 0, recording: 0, failed: 1, waiting: 1}),
      "Subagents: 0 threads recorded in this session, 0 recording now; 1 subagent's thread could not be created, 1 record waiting",
    );
    assert.equal(
      line({state: 'off_by_setting'}),
      'Subagents: not recorded (recordSubagents is false in delta.json)',
    );
    assert.equal(
      line({state: 'unavailable'}),
      'Subagents: not recorded in this session',
    );
  });

  it('says no subagents package was found until a subagent has been seen (S12.2)', () => {
    const text = formatStatus(snapshot({subagents: {state: 'no_package'}}));
    assert.ok(
      text
        .split('\n')
        .includes('Subagents: none seen yet (no subagents package found)'),
      text,
    );
    assert.doesNotMatch(text, /not loaded/);
  });

  it('says why subagents are not recorded and what to do about it (S12.2, S12.4)', () => {
    const line = (problem: {message: string; fix?: string}) =>
      formatStatus(snapshot({subagents: {state: 'unavailable', problem}}))
        .split('\n')
        .find((l) => l.startsWith('Subagents:'));
    assert.equal(
      line({message: 'it broke', fix: 'Start pi again'}),
      'Subagents: not recorded in this session: it broke. Start pi again',
    );
    assert.equal(
      line({message: 'it broke'}),
      'Subagents: not recorded in this session: it broke',
    );
  });

  it('says why files are not synced and how to fix an error (S12.2, S12.4)', () => {
    const text = formatStatus(
      snapshot({
        connection: 'signed_out',
        threadId: undefined,
        url: undefined,
        visibility: undefined,
        upload: undefined,
        mount: {
          state: 'unavailable',
          reason: 'not a Git checkout',
          reference: undefined,
        },
        error: {message: 'Not signed in to Delta', fix: 'Run it'},
      }),
    );
    assert.match(text, /Syncing: no \(signed out\)/);
    assert.match(text, /Thread: none yet/);
    assert.match(text, /File sync: off \(not a Git checkout\)/);
    assert.match(text, /Error: Not signed in to Delta\nFix: Run it/);
  });

  it('shows a paused session (S12.2)', () => {
    const text = formatStatus(
      snapshot({
        connection: 'paused',
        paused: true,
        mount: {state: 'off', reason: undefined, reference: undefined},
      }),
    );
    assert.match(text, /File sync: off \(paused\)/);
    assert.match(text, /Paused: yes/);
  });

  it('gives a pause in effect as why file sync is off, not a failure before it (S9.1, S12.2)', () => {
    const failed = {
      state: 'failed' as const,
      reason: 'delta worktree mount keeps exiting',
      reference: 'wt-1',
    };
    const paused = formatStatus(
      snapshot({connection: 'paused', paused: true, mount: failed}),
    );
    assert.match(paused, /^File sync: off \(paused\)$/m);
    // Until the pause takes effect, the failure is still why.
    const pausing = formatStatus(
      snapshot({paused: true, pausePending: true, mount: failed}),
    );
    assert.match(pausing, /^File sync: off \(delta worktree mount keeps/m);
    // A checkout that can't be mounted keeps its reason: resuming won't help.
    const unavailable = formatStatus(
      snapshot({
        connection: 'paused',
        paused: true,
        mount: {
          state: 'unavailable',
          reason: 'not a Git checkout',
          reference: undefined,
        },
      }),
    );
    assert.match(unavailable, /^File sync: off \(not a Git checkout\)$/m);
  });

  it('gives a pause in effect as why edits are not attributed (S9.1, S12.2)', () => {
    const notMounted = {state: 'not_mounted' as const};
    const paused = formatStatus(
      snapshot({connection: 'paused', paused: true, attribution: notMounted}),
    );
    assert.match(paused, /^Edit attribution: off \(paused\)$/m);
    const unpaused = formatStatus(snapshot({attribution: notMounted}));
    assert.match(unpaused, /^Edit attribution: off \(the checkout isn't/m);
    // Until the pause takes effect, the mount is still why.
    const pausing = formatStatus(
      snapshot({paused: true, pausePending: true, attribution: notMounted}),
    );
    assert.match(pausing, /^Edit attribution: off \(the checkout isn't/m);
  });

  it('does not call a session that keeps syncing manual (S4.6)', () => {
    const text = formatStatus(
      snapshot({
        mode: 'manual',
        modeReason: '.delta/settings.json',
        continuing: true,
      }),
    );
    const mode = text.split('\n').find((l) => l.startsWith('Mode:')) ?? '';
    assert.doesNotMatch(mode, /^Mode: manual/);
    assert.match(mode, /still syncing/);
    assert.match(mode, /setting for new sessions is manual/);
    assert.match(mode, /\/delta pause stops it/);
    assert.match(text, /Syncing: yes/);
  });

  it('says why file sync failed (S12.2)', () => {
    const text = formatStatus(
      snapshot({
        mount: {
          state: 'failed',
          reason: 'checkout /x is already bound to another worktree',
          reference: 'wt-1',
        },
      }),
    );
    assert.match(text, /File sync: off \(checkout \/x is already bound/);
  });

  it('says another process owns the session (S3.4)', () => {
    const text = formatStatus(
      snapshot({ownedElsewhere: true, ownerPid: 4242, connection: 'inactive'}),
    );
    assert.match(text, /not active.*another pi process \(PID 4242\)/);
  });
});

describe('/delta', () => {
  for (const args of ['', 'status']) {
    it(`shows fresh status for "${args}" (S8.8)`, async () => {
      const {controller, calls} = fakeController();
      const {ui, text} = fakeUI();
      await runDeltaCommand(args, controller, ui);
      assert.deepEqual(calls, ['refreshStatus']);
      assert.match(text(), /Syncing: yes/);
    });
  }

  it('waits for the session to finish starting before reporting (S12.2)', async () => {
    const {controller} = fakeController();
    let polls = 0;
    controller.status = () =>
      snapshot({connection: ++polls < 3 ? 'starting' : 'manual'});
    controller.refreshStatus = async () => controller.status();
    const {ui, text} = fakeUI();
    await runDeltaCommand('status', controller, ui);
    assert.match(text(), /run \/delta share/);
  });

  it('says why when there is no session (S3.3)', async () => {
    for (const args of ['', 'share org', 'pause']) {
      const {ui, text, asked} = fakeUI();
      await runDeltaCommand(args, {inactive: 'there is no session file.'}, ui);
      assert.match(text(), /not active.*no session file/);
      assert.equal(asked.length, 0);
    }
  });

  it('shows usage for an unknown subcommand', async () => {
    const {controller, calls} = fakeController();
    const {ui, text, shown} = fakeUI();
    await runDeltaCommand('frobnicate', controller, ui);
    assert.match(text(), /Unknown subcommand: frobnicate\nUsage:/);
    assert.equal(shown[0]?.level, 'warning');
    assert.deepEqual(calls, []);
  });

  it('shows the result of unshare and resume', async () => {
    const {controller, calls} = fakeController();
    const {ui, text} = fakeUI();
    await runDeltaCommand('unshare', controller, ui);
    await runDeltaCommand('resume', controller, ui);
    assert.deepEqual(calls, ['unshare', 'resume']);
    assert.match(text(), /private again\.\nDelta resumed\./);
  });

  it('says what happens to what is said while paused (S9.2)', async () => {
    const {controller, calls} = fakeController();
    const {ui, text} = fakeUI();
    await runDeltaCommand('pause', controller, ui);
    assert.deepEqual(calls, ['pause']);
    assert.equal(text(), `Delta paused.\n${PAUSE_NOTE}`);
    assert.match(PAUSE_NOTE, /stays on this computer.*sent if you resume/);
  });

  it('never throws (S13.5)', async () => {
    const {controller} = fakeController();
    controller.unshare = async () => {
      throw new Error('boom');
    };
    const {ui, shown} = fakeUI();
    await runDeltaCommand('unshare', controller, ui);
    assert.deepEqual(shown, [{message: '/delta failed: boom', level: 'error'}]);
    ui.show = () => {
      throw new Error('stale ctx');
    };
    await runDeltaCommand('unshare', controller, ui);
  });
});

describe('/delta share with a UI', () => {
  for (const [choice, target] of [
    [CHOOSE_ORGANIZATION, {kind: 'organization'}],
    [CHOOSE_PRIVATE, {kind: 'private'}],
  ] as const) {
    it(`asks who, then shares: ${choice} (S8.1, S8.3)`, async () => {
      const {controller, shared} = fakeController();
      const {ui, asked, text} = fakeUI({select: choice, confirm: true});
      await runDeltaCommand('share', controller, ui);
      // The narrowest audience is first, and anything wider is confirmed.
      assert.deepEqual(
        asked.map((a) => a.kind),
        choice === CHOOSE_ORGANIZATION ? ['select', 'confirm'] : ['select'],
      );
      assert.deepEqual(asked[0]?.options, [
        CHOOSE_PRIVATE,
        CHOOSE_ORGANIZATION,
        CHOOSE_CANCEL,
      ]);
      assertSaysWhatIsVisible(asked[0]?.text ?? '');
      assert.deepEqual(shared, [target]);
      assert.match(text(), new RegExp(`Shared\\.\n${URL}`));
    });
  }

  it('shares nothing when the organization is chosen and then declined (S8.1)', async () => {
    const {controller, calls} = fakeController();
    const {ui, asked, text} = fakeUI({
      select: CHOOSE_ORGANIZATION,
      confirm: false,
    });
    await runDeltaCommand('share', controller, ui);
    assert.deepEqual(
      asked.map((a) => a.kind),
      ['select', 'confirm'],
    );
    assert.deepEqual(calls, []);
    assert.match(text(), /Cancelled/);
  });

  it('does not promise file sync where there is no checkout (S8.3)', async () => {
    const {controller} = fakeController({hasCheckout: false});
    const {ui, asked} = fakeUI({select: CHOOSE_CANCEL});
    await runDeltaCommand('share', controller, ui);
    assert.match(asked[0]?.text ?? '', /no files are synced/);
    assert.doesNotMatch(asked[0]?.text ?? '', /two-way/);
  });

  // `select` resolves undefined when the dialog is dismissed.
  for (const choice of [CHOOSE_CANCEL, undefined]) {
    it(`shares nothing when the choice is ${choice ?? 'dismissed'} (S8.1)`, async () => {
      const {controller, calls} = fakeController();
      const {ui, text} = fakeUI({select: choice});
      await runDeltaCommand('share', controller, ui);
      assert.deepEqual(calls, []);
      assert.match(text(), /Cancelled/);
    });
  }

  for (const [args, target] of [
    ['share org', {kind: 'organization'}],
    [
      'share a@example.com b@example.com',
      {kind: 'emails', emails: ['a@example.com', 'b@example.com']},
    ],
  ] as const) {
    it(`confirms before "${args}" (S8.1, S8.3)`, async () => {
      const yes = fakeController();
      const accepted = fakeUI({confirm: true});
      await runDeltaCommand(args, yes.controller, accepted.ui);
      assert.deepEqual(
        accepted.asked.map((a) => a.kind),
        ['confirm'],
      );
      assertSaysWhatIsVisible(accepted.asked[0]?.text ?? '');
      assert.deepEqual(yes.shared, [target]);

      const no = fakeController();
      const declined = fakeUI({confirm: false});
      await runDeltaCommand(args, no.controller, declined.ui);
      assert.deepEqual(no.calls, []);
      assert.match(declined.text(), /Cancelled/);
    });
  }

  it('syncs privately without asking (S8.1)', async () => {
    const {controller, shared} = fakeController();
    const {ui, asked} = fakeUI();
    await runDeltaCommand('share private', controller, ui);
    assert.equal(asked.length, 0);
    assert.deepEqual(shared, [{kind: 'private'}]);
  });

  it('asks nothing when another process owns the session (S3.4)', async () => {
    const {controller, calls} = fakeController({ownedElsewhere: true});
    const {ui, asked, text} = fakeUI({select: CHOOSE_ORGANIZATION});
    await runDeltaCommand('share', controller, ui);
    assert.equal(asked.length, 0);
    assert.deepEqual(calls, []);
    assert.match(text(), /another pi process/);
  });

  it('shows a failure without a link', async () => {
    const {controller} = fakeController(
      {},
      {share: {ok: false, message: 'Not signed in to Delta', url: URL}},
    );
    const {ui, shown} = fakeUI();
    await runDeltaCommand('share private', controller, ui);
    assert.deepEqual(shown, [
      {message: 'Not signed in to Delta', level: 'error'},
    ]);
  });

  it('mentions that a paused session sends nothing yet (S9.1)', async () => {
    const {controller} = fakeController({paused: true});
    const {ui, text} = fakeUI();
    await runDeltaCommand('share private', controller, ui);
    assert.match(text(), /nothing new is sent until \/delta resume/);
  });
});

describe('/delta share without a UI', () => {
  it('prints usage and does nothing without an argument (S8.2)', async () => {
    const {controller, calls} = fakeController();
    const {ui, asked, text} = fakeUI({hasUI: false});
    await runDeltaCommand('share', controller, ui);
    assert.deepEqual(calls, []);
    assert.equal(asked.length, 0);
    assert.match(text(), /Usage:/);
  });

  for (const [args, kind] of [
    ['share org', 'organization'],
    ['share private', 'private'],
    ['share a@example.com', 'emails'],
  ] as const) {
    it(`takes "${args}" as the confirmation (S8.2)`, async () => {
      const {controller, shared} = fakeController();
      const {ui, asked, text} = fakeUI({hasUI: false});
      await runDeltaCommand(args, controller, ui);
      assert.equal(asked.length, 0);
      assert.deepEqual(
        shared.map((t) => t.kind),
        [kind],
      );
      assert.ok(text().includes(URL));
    });
  }
});
