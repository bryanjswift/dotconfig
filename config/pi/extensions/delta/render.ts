// How other participants' activity looks in pi's transcript. This changes
// only what is drawn: the model is sent the message's `content`.

import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {Text} from '@earendil-works/pi-tui';
import {CONTEXT_MESSAGE_TYPE, KIND_LABEL} from './inbox.ts';
import type {DeltaActivityDetails} from './index.ts';

export interface ActivityStyle {
  title(text: string): string;
  author(text: string): string;
}

const PLAIN: ActivityStyle = {title: (t) => t, author: (t) => t};

export const ACTIVITY_TITLE = 'Delta · from other participants';

/** Other people's text must not carry terminal escape sequences. */
function clean(text: string): string {
  return text.replace(/\p{Cc}/gu, (c) => (c === '\n' || c === '\t' ? c : ''));
}

/**
 * The block's text: a Delta heading, then each entry's author and text.
 * Without usable `details`, the message's own content under the heading.
 */
export function formatActivity(
  details: DeltaActivityDetails | undefined,
  content: string,
  style: ActivityStyle = PLAIN,
): string {
  const lines = [style.title(ACTIVITY_TITLE)];
  const entries = Array.isArray(details?.entries) ? details.entries : [];
  if (entries.length === 0) lines.push('', clean(content));
  for (const entry of entries) {
    const notes = [
      // A person's message needs no label.
      entry.kind === 'user_message'
        ? undefined
        : (KIND_LABEL[entry.kind] ?? entry.kind),
      entry.edited ? 'edited' : entry.continued ? 'continued' : undefined,
    ].filter(Boolean);
    const suffix = notes.length > 0 ? ` (${notes.join(', ')})` : '';
    lines.push(
      '',
      style.author(clean(`${entry.author}${suffix}:`)),
      clean(String(entry.text)),
    );
  }
  return lines.join('\n');
}

export function registerActivityRenderer(pi: ExtensionAPI): void {
  pi.registerMessageRenderer<DeltaActivityDetails>(
    CONTEXT_MESSAGE_TYPE,
    (message, {outputPad}, theme) => {
      const content =
        typeof message.content === 'string'
          ? message.content
          : message.content
              .map((block) => (block.type === 'text' ? block.text : ''))
              .join('\n');
      return new Text(
        formatActivity(message.details, content, {
          title: (t) => theme.fg('accent', theme.bold(t)),
          author: (t) => theme.bold(t),
        }),
        outputPad,
        1,
        (t) => theme.bg('customMessageBg', t),
      );
    },
  );
}
