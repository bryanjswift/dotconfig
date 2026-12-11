// The footer's text (SPEC section 12): `Δ`, then the session's state as one
// symbol or in words (the `footer` setting), then the count of records
// waiting to be sent when that is worth showing. It is worked out from a
// plain description of the session (`FooterView`), which `session.ts` fills
// in each time the footer may have changed.

import type {DeltaConfig} from './config.ts';
import type {ConnectionState} from './session.ts';
import type {PersistedState} from './store.ts';

/** What the footer can say. See `footerText`. */
type FooterState =
  | 'synced'
  | 'conversationOnly'
  | 'syncedOrganization'
  | 'conversationOnlyOrganization'
  | 'connecting'
  | 'manual'
  | 'idle'
  | 'offline'
  | 'notInstalled'
  | 'elsewhere'
  | 'pausing'
  | 'paused'
  | 'signedOut'
  | 'incompatible'
  | 'error';

export const FOOTER_MARK = 'Δ';

/** The `footer: "symbol"` setting: one symbol, several states share one. */
const FOOTER_SYMBOL: Record<FooterState, string> = {
  synced: '●',
  conversationOnly: '◐',
  // Who can see the thread matters more than which half of it is syncing.
  syncedOrganization: '◉',
  conversationOnlyOrganization: '◉',
  connecting: '◌',
  manual: '○',
  idle: '○',
  offline: '○',
  notInstalled: '○',
  elsewhere: '○',
  pausing: '‖',
  paused: '‖',
  signedOut: '!',
  incompatible: '!',
  error: '!',
};

/** The `footer: "words"` setting. */
const FOOTER_WORDS: Record<FooterState, string> = {
  synced: 'synced',
  conversationOnly: 'synced, no file sync',
  syncedOrganization: 'synced (org)',
  conversationOnlyOrganization: 'synced, no file sync (org)',
  connecting: 'connecting',
  manual: 'not shared',
  idle: 'on',
  offline: 'offline',
  notInstalled: 'not installed',
  elsewhere: 'in use by another pi',
  pausing: 'pausing',
  paused: 'paused',
  signedOut: 'signed out',
  incompatible: 'update needed',
  error: 'error',
};

/** What the footer is worked out from. */
export interface FooterView {
  /** The `footer` setting. */
  footer: DeltaConfig['footer'];
  /** Another live pi process is syncing this session. */
  ownedElsewhere: boolean;
  paused: boolean;
  /** Paused, but not until the current turn finishes. */
  pausePending: boolean;
  /** The connection as the footer and /delta status show it. */
  connection: ConnectionState;
  /** Who the session last learned can see the thread. */
  audience: PersistedState['audience'];
  /** File sync is off in a checkout that could have had it. */
  fileSyncOff: boolean;
  /** Records waiting to be sent. */
  queued: number;
}

/**
 * The footer text: the mark, then the state as one symbol or in words (the
 * `footer` setting), then the count of records waiting to be sent when
 * that is worth showing. `/delta status` has the detail.
 */
export function footerText(view: FooterView): string | undefined {
  const queued = view.queued;
  let state: FooterState;
  let waiting = 0;
  if (view.ownedElsewhere) state = 'elsewhere';
  else if (view.paused) {
    state = view.pausePending ? 'pausing' : 'paused';
    if (!view.pausePending) waiting = queued;
  } else {
    switch (view.connection) {
      case 'manual':
        state = 'manual';
        break;
      case 'idle':
        state = 'idle';
        break;
      case 'not_installed':
        state = 'notInstalled';
        break;
      case 'connecting':
        state = 'connecting';
        break;
      case 'connected':
        // `audience` is what the session last learned: it also turns to
        // organization when a share is only under way, and misses a
        // share made elsewhere until Delta is next asked.
        if (view.audience === 'organization') {
          state = view.fileSyncOff
            ? 'conversationOnlyOrganization'
            : 'syncedOrganization';
        } else state = view.fileSyncOff ? 'conversationOnly' : 'synced';
        if (queued >= 10) waiting = queued;
        break;
      case 'offline':
        state = 'offline';
        waiting = queued;
        break;
      case 'signed_out':
        state = 'signedOut';
        break;
      case 'incompatible':
        state = 'incompatible';
        break;
      case 'error':
        state = 'error';
        break;
      default:
        return undefined;
    }
  }
  if (view.footer === 'words') {
    const count = waiting > 0 ? ` (${waiting} queued)` : '';
    return `${FOOTER_MARK} ${FOOTER_WORDS[state]}${count}`;
  }
  return FOOTER_MARK + FOOTER_SYMBOL[state] + (waiting > 0 ? waiting : '');
}
