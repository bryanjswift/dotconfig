// The transcript block for other participants' activity.

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {ACTIVITY_TITLE, formatActivity} from '../render.ts';

const entry = (over: Record<string, unknown> = {}) => ({
  author: 'Alice',
  kind: 'user_message',
  text: 'please add a test',
  continued: false,
  ...over,
});

describe('formatActivity', () => {
  it('labels the block and shows each author and text (S7.1)', () => {
    const text = formatActivity(
      {
        batchId: 'b1',
        entries: [
          entry(),
          entry({
            author: 'Delta',
            kind: 'agent_message',
            text: 'one\ntwo',
            continued: true,
          }),
        ],
      },
      'what the model sees',
    );
    assert.equal(
      text,
      [
        ACTIVITY_TITLE,
        '',
        'Alice:',
        'please add a test',
        '',
        'Delta (agent reply, continued):',
        'one\ntwo',
      ].join('\n'),
    );
    assert.match(ACTIVITY_TITLE, /^Delta/);
  });

  it('styles the heading and the authors only', () => {
    const text = formatActivity({batchId: 'b1', entries: [entry()]}, '', {
      title: (t) => `<${t}>`,
      author: (t) => `[${t}]`,
    });
    assert.equal(text, `<${ACTIVITY_TITLE}>\n\n[Alice:]\nplease add a test`);
  });

  it('removes terminal control characters from others’ text', () => {
    const text = formatActivity(
      {
        batchId: 'b1',
        entries: [
          entry({author: 'Al\x1b[2Jice', text: 'a\x1b]0;x\x07\r\n\tb'}),
        ],
      },
      '',
    );
    assert.equal(text, `${ACTIVITY_TITLE}\n\nAl[2Jice:\na]0;x\n\tb`);
  });

  it('falls back to the content without usable details', () => {
    assert.equal(
      formatActivity(undefined, 'raw text'),
      `${ACTIVITY_TITLE}\n\nraw text`,
    );
  });
});
