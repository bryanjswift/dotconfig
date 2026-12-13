// The rules of `connection.ts`, row by row: what the session shows of its
// connection, whether it may send, the word it settles on, and whether
// waiting at exit can help. Each row's expected value is written out from
// the rule as the session has it. Rows marked as a pinned oddity are
// behaviour no requirement asks for or forbids, kept so that changing it is
// a visible change here; rows that pin a defect section 16 of SPEC.md lists
// say so.

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {
  type ConnectionState,
  cannotSend,
  type ExitFacts,
  type Facts,
  givesUpAtExit,
  initialWord,
  linkDown,
  linkUsable,
  pauseInEffect,
  sendingAllowed,
  settledWord,
  shownConn,
  waitingForTurn,
} from '../connection.ts';
import {footerText} from '../footer.ts';
import type {StatusSnapshot} from '../session.ts';
import {formatStatus} from '../slash.ts';

/** A private session with a thread, connected, nothing lost or paused. */
function facts(over: Partial<Facts> = {}): Facts {
  return {
    inert: false,
    stopped: false,
    journalBroken: false,
    mode: 'private',
    thread: true,
    shared: false,
    paused: false,
    pausePending: false,
    pauseDraining: false,
    conn: 'connected',
    outage: false,
    watchLost: false,
    senderUnreachable: false,
    ...over,
  };
}

/** At exit: a sender that has not failed, before any deadline. */
function exit(over: Partial<ExitFacts> = {}): ExitFacts {
  return {
    hasSender: true,
    senderFailures: 0,
    connectQueued: false,
    now: () => 1000,
    nextConnectAt: () => 0,
    modeUnknown: 'gives up',
    ...over,
  };
}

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
    url: undefined,
    visibility: 'private',
    upload: undefined,
    access: undefined,
    queued: 0,
    waitingForTurn: false,
    mount: {state: 'off', reason: undefined, reference: undefined},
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

function syncingLine(s: StatusSnapshot): string | undefined {
  return formatStatus(s)
    .split('\n')
    .find((line) => line.startsWith('Syncing: '));
}

type LinkRow = {
  conn: ConnectionState;
  outage: boolean;
  watchLost: boolean;
  senderUnreachable: boolean;
  linkDown: boolean;
  shown: ConnectionState;
  linkUsable: boolean;
};

/** One row of the link table, from its flags written as `o`, `w`, `s`. */
function link(
  conn: ConnectionState,
  flags: string,
  down: boolean,
  shown: ConnectionState,
  usable: boolean,
): LinkRow {
  return {
    conn,
    outage: flags.includes('o'),
    watchLost: flags.includes('w'),
    senderUnreachable: flags.includes('s'),
    linkDown: down,
    shown,
    linkUsable: usable,
  };
}

describe('the connection as shown', () => {
  it('shows a try to reconnect while Delta can’t be reached as not connected (S12.1)', () => {
    const rows = [
      link('connecting', '', false, 'connecting', false),
      link('connecting', 'o', false, 'offline', false),
      link('connecting', 'w', false, 'connecting', false),
      link('connecting', 's', false, 'connecting', false),
      link('connecting', 'ows', false, 'offline', false),
    ];
    for (const row of rows) checkLink(row);
  });

  it('shows a connection that has lost Delta as not connected (S12.1)', () => {
    const rows = [
      link('connected', '', false, 'connected', true),
      link('connected', 'w', true, 'offline', false),
      link('connected', 's', true, 'offline', false),
      link('connected', 'ws', true, 'offline', false),
      // `setConn('connected')` clears the outage, so the session never has
      // both; the rule reads only the watch and the sender here.
      link('connected', 'o', false, 'connected', true),
      link('connected', 'ow', true, 'offline', false),
      link('connected', 'os', true, 'offline', false),
      link('connected', 'ows', true, 'offline', false),
    ];
    for (const row of rows) checkLink(row);
  });

  it('shows every other word as it is, whatever was lost (S12.1)', () => {
    const words: ConnectionState[] = [
      'starting',
      'manual',
      'idle',
      'offline',
      'paused',
      'signed_out',
      'incompatible',
      'error',
      'not_installed',
      'inactive',
      'stopped',
    ];
    for (const word of words) {
      for (const flags of ['', 'o', 'w', 's', 'ows']) {
        checkLink(link(word, flags, false, word, false));
      }
    }
  });
});

function checkLink(row: LinkRow): void {
  const f = facts({
    conn: row.conn,
    outage: row.outage,
    watchLost: row.watchLost,
    senderUnreachable: row.senderUnreachable,
  });
  const label = JSON.stringify(row);
  assert.equal(linkDown(f), row.linkDown, `linkDown ${label}`);
  assert.equal(shownConn(f), row.shown, `shownConn ${label}`);
  assert.equal(linkUsable(f), row.linkUsable, `linkUsable ${label}`);
  // What file sync needs and what is shown agree today; nothing requires
  // them to, and a change that tells them apart changes this line.
  assert.equal(row.linkUsable, row.shown === 'connected', label);
}

describe('whether the pause holds what is journalled now', () => {
  it('holds once the pause is in effect, also while it sends what came before it (S9.1, S9.3)', () => {
    assert.equal(pauseInEffect(facts({paused: true})), true);
    assert.equal(
      pauseInEffect(facts({paused: true, pauseDraining: true})),
      true,
    );
  });

  it('doesn’t hold while the pause waits for the run to end, nor without a pause (S9.1)', () => {
    assert.equal(
      pauseInEffect(facts({paused: true, pausePending: true})),
      false,
    );
    assert.equal(pauseInEffect(facts()), false);
  });
});

describe('whether the session may send', () => {
  // `closing` isn't among the facts: sending goes on while pi exits (S6.4).

  it('sends nothing from a second pi process that has the session open (S3.4)', () => {
    assert.equal(sendingAllowed(facts({inert: true})), false);
  });

  it('sends nothing once its journal can’t be written (S6.1, S6.9)', () => {
    assert.equal(sendingAllowed(facts({journalBroken: true})), false);
  });

  it('sends nothing more once shutdown has stopped it, leaving it for the resumed session (S6.4)', () => {
    assert.equal(sendingAllowed(facts({stopped: true})), false);
  });

  it('sends nothing while the pause holds (S9.1)', () => {
    assert.equal(sendingAllowed(facts({paused: true})), false);
    assert.equal(
      sendingAllowed(facts({paused: true, mode: 'manual', shared: true})),
      false,
    );
  });

  it('still sends while a pause waits for the run, and what came before a pause (S9.1, S9.3)', () => {
    assert.equal(
      sendingAllowed(facts({paused: true, pausePending: true})),
      true,
    );
    assert.equal(
      sendingAllowed(facts({paused: true, pauseDraining: true})),
      true,
    );
  });

  it('sends in a mode that syncs (S4.1)', () => {
    for (const mode of ['private', 'organization'] as const) {
      assert.equal(sendingAllowed(facts({mode, thread: false})), true, mode);
    }
    assert.equal(sendingAllowed(facts({mode: 'manual', thread: false})), false);
  });

  it('sends in a manual session once it is shared (S8.4)', () => {
    assert.equal(
      sendingAllowed(facts({mode: 'manual', thread: false, shared: true})),
      true,
    );
    // Before the mode is known, too.
    assert.equal(
      sendingAllowed(facts({mode: undefined, thread: false, shared: true})),
      true,
    );
  });

  it('keeps sending for a thread it has, whatever the mode (S4.6)', () => {
    assert.equal(sendingAllowed(facts({mode: 'manual'})), true);
    // Before the mode is known: a caller that must wait for the mode checks
    // it as well.
    assert.equal(sendingAllowed(facts({mode: undefined})), true);
  });

  it('sends nothing before the mode is known without a thread or a share (S3.2)', () => {
    assert.equal(
      sendingAllowed(facts({mode: undefined, thread: false})),
      false,
    );
  });
});

describe('the word a session settles on', () => {
  it('keeps the error of a journal that can’t be written (S6.9)', () => {
    assert.equal(settledWord(facts({journalBroken: true})), undefined);
    assert.equal(
      settledWord(facts({journalBroken: true, paused: true})),
      undefined,
    );
  });

  it('settles on no word once shutdown has stopped the session', () => {
    assert.equal(settledWord(facts({stopped: true})), undefined);
  });

  it('settles on paused while the pause holds (S12.1)', () => {
    assert.equal(settledWord(facts({paused: true})), 'paused');
    assert.equal(
      settledWord(facts({paused: true, pausePending: true})),
      'idle',
    );
  });

  it('settles on whether the session syncs (S12.2)', () => {
    assert.equal(settledWord(facts({thread: false})), 'idle');
    assert.equal(settledWord(facts({mode: 'manual', thread: false})), 'manual');
    assert.equal(
      settledWord(facts({mode: 'manual', thread: false, shared: true})),
      'idle',
    );
    assert.equal(settledWord(facts({mode: undefined})), 'idle');
  });

  it('pinned oddity: settles on manual before the mode is known without a thread or a share', () => {
    // `/delta resume` before the mode is known settles the word, and the
    // word stands until the mode is known (the description of the state on
    // issue 13, section 3 item 4). It is never `starting`.
    assert.equal(
      settledWord(facts({mode: undefined, thread: false})),
      'manual',
    );
  });
});

describe('the word once the mode is known', () => {
  it('starts paused, idle or manual (S12.1, S12.2)', () => {
    assert.equal(initialWord(facts({paused: true})), 'paused');
    assert.equal(initialWord(facts({thread: false})), 'idle');
    assert.equal(initialWord(facts({mode: 'manual', thread: false})), 'manual');
    assert.equal(initialWord(facts({mode: 'manual'})), 'idle');
  });

  it('keeps the error of a journal that can’t be written (S6.9)', () => {
    assert.equal(initialWord(facts({journalBroken: true})), undefined);
  });

  it('starts paused over a journal that can’t be written, a defect section 16 lists (S6.9, S12.2)', () => {
    // Setting `paused` clears the journal's error: section 16 of SPEC.md
    // under S6.9, S12.2. Fixing it changes this row.
    assert.equal(
      initialWord(facts({journalBroken: true, paused: true})),
      'paused',
    );
  });

  it('pinned oddity: starts paused while a pause waits for the run to end', () => {
    // The saved pause alone decides, so a pause asked for during a run
    // before the mode is known starts as `paused` while records still go
    // (the description of the state on issue 13, section 3 item 5b).
    assert.equal(
      initialWord(facts({paused: true, pausePending: true})),
      'paused',
    );
  });
});

describe('records waiting for a turn', () => {
  it('says records wait for a turn only while connected (S6.6, S12.2)', () => {
    assert.equal(waitingForTurn(7, 'connected'), true);
    // While Delta can't be reached, that is what is said instead.
    assert.equal(waitingForTurn(7, 'offline'), false);
    assert.equal(waitingForTurn(7, 'connecting'), false);
    assert.equal(waitingForTurn(undefined, 'connected'), false);
    // Any number counts, 0 too.
    assert.equal(waitingForTurn(0, 'connected'), true);
  });
});

describe('waiting at exit', () => {
  it('gives up in the connection states where waiting can’t help (S6.4)', () => {
    const rows: [ConnectionState, boolean][] = [
      ['starting', false],
      ['manual', false],
      ['idle', false],
      ['connecting', false],
      ['connected', false],
      ['offline', true],
      ['paused', false],
      ['signed_out', true],
      ['incompatible', true],
      ['error', true],
      ['not_installed', true],
      ['inactive', false],
      ['stopped', false],
    ];
    for (const [word, expected] of rows) {
      assert.equal(cannotSend(word), expected, word);
    }
  });

  it('waits only while a paused session still sends what came before (S6.4)', () => {
    const paused = facts({paused: true});
    assert.equal(givesUpAtExit(paused, exit()), false);
    assert.equal(givesUpAtExit(paused, exit({hasSender: false})), true);
    // The pause decides alone: a sender that keeps failing is waited for.
    assert.equal(givesUpAtExit(paused, exit({senderFailures: 5})), false);
    // A pause that waits for the run doesn't hold yet.
    assert.equal(
      givesUpAtExit(
        facts({paused: true, pausePending: true}),
        exit({hasSender: false}),
      ),
      false,
    );
  });

  it('answers as asked while the mode is unknown (S6.4)', () => {
    const f = facts({mode: undefined});
    assert.equal(givesUpAtExit(f, exit({modeUnknown: 'gives up'})), true);
    assert.equal(givesUpAtExit(f, exit({modeUnknown: 'waits'})), false);
  });

  it('gives up when the session doesn’t sync (S6.4)', () => {
    assert.equal(
      givesUpAtExit(facts({mode: 'manual', thread: false}), exit()),
      true,
    );
    assert.equal(givesUpAtExit(facts({inert: true}), exit()), true);
  });

  it('gives up offline, and waits for a try to reconnect (S6.4)', () => {
    assert.equal(givesUpAtExit(facts({conn: 'offline'}), exit()), true);
    assert.equal(givesUpAtExit(facts({conn: 'signed_out'}), exit()), true);
    // A try to reconnect is shown offline but is waited for: the rule reads
    // the session's own word. Whether S6.4's "offline" means the word shown
    // is open (issue 13, section 3 item 12).
    assert.equal(
      givesUpAtExit(facts({conn: 'connecting', outage: true}), exit()),
      false,
    );
  });

  it('gives up on a sender that has failed twice since its last receipt (S6.4)', () => {
    assert.equal(givesUpAtExit(facts(), exit({senderFailures: 1})), false);
    assert.equal(givesUpAtExit(facts(), exit({senderFailures: 2})), true);
  });

  it('gives up without a sender until the next connect may start (S6.4)', () => {
    const none = {hasSender: false, senderFailures: 0, now: () => 1000};
    const f = facts({conn: 'idle'});
    const at = (deadline: number) => ({...none, nextConnectAt: () => deadline});
    assert.equal(givesUpAtExit(f, exit(at(1001))), true);
    assert.equal(givesUpAtExit(f, exit(at(1000))), false);
    assert.equal(
      givesUpAtExit(f, exit({...at(1001), connectQueued: true})),
      false,
    );
  });

  it('reads the deadline after the time, so a clock that moves the deadline decides by the new one (S6.4)', () => {
    let deadline = 900;
    const now = () => {
      deadline = 1100;
      return 1000;
    };
    const x = exit({hasSender: false, now, nextConnectAt: () => deadline});
    assert.equal(givesUpAtExit(facts({conn: 'idle'}), x), true);
  });

  it('reads the time only when the deadline decides (S6.4)', () => {
    let reads = 0;
    const now = () => {
      reads++;
      return 1000;
    };
    givesUpAtExit(facts(), exit({now}));
    givesUpAtExit(facts({paused: true}), exit({hasSender: false, now}));
    givesUpAtExit(facts(), exit({hasSender: false, connectQueued: true, now}));
    assert.equal(reads, 0);
    givesUpAtExit(facts(), exit({hasSender: false, now}));
    assert.equal(reads, 1);
  });
});

describe('what /delta status says of syncing', () => {
  it('says pi keeps trying while a paused session is offline, a defect section 16 lists (S9.2)', () => {
    // A paused share that can't reach Delta leaves the session offline:
    // section 16 of SPEC.md under S9.2. Fixing it changes this row.
    assert.equal(
      syncingLine(snapshot({paused: true, connection: 'offline'})),
      "Syncing: no (not connected to Delta: it can't be reached. pi keeps trying, and what is queued is sent when it reconnects)",
    );
  });

  it('pinned oddity: says syncing while a pause in effect sends what came before it', () => {
    // Records are still being sent, and the footer says paused (the
    // description of the state on issue 13, section 3 item 14).
    const s = snapshot({paused: true, connection: 'connected'});
    assert.equal(syncingLine(s), 'Syncing: yes');
    assert.match(formatStatus(s), /^Paused: yes$/m);
    assert.equal(
      footerText({
        footer: 'words',
        ownedElsewhere: false,
        paused: true,
        pausePending: false,
        connection: 'connected',
        audience: 'private',
        fileSyncOff: false,
        queued: 0,
      }),
      'Δ paused',
    );
  });
});
