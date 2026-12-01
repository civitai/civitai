import { useCallback, useRef, useState } from 'react';
import type { ReplyChangeDetail } from '@civitai/components-chat/civitai-chat';

export interface LatestReply {
  /** A reply is running in the open chat (the chat's `replying`). */
  replying: boolean;
  /** The first line of the open chat's latest reply, as plain words; `''` while it has none. */
  line: string;
  /** Counts each reply that finished in the chat it started in (starts at 0). */
  landed: number;
  /** Hand to `AppAssistantChat`'s `onReplyChange`, which listens from before the chat starts. */
  onReplyChange: (reply: ReplyChangeDetail) => void;
}

/** A line's leading block marks: heading, quote, list bullet or number. */
const LEADING_MARK = /^(?:[#>]+|[-*+]|\d+[.)])\s+/;

/**
 * The first line of a reply's words (markdown source), as one plain line: code-fence lines skipped,
 * leading heading, quote and list marks dropped (however many are stacked), a link left as its text,
 * and emphasis and code marks dropped (an underscore inside a word, as in `app_state`, stays).
 */
export function firstReplyLine(text: string): string {
  let line =
    text
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('```') && !l.startsWith('~~~')) ?? '';
  for (let before = ''; before !== line; ) {
    before = line;
    line = line.replace(LEADING_MARK, '');
  }
  return line
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*`~]+/g, '')
    .replace(/(^|\W)_+/g, '$1')
    .replace(/_+(?=\W|$)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The open chat's latest reply, from the chat's `reply-change` (components-chat 0.37): whether one is
 * running, its first line, and each time one finishes — `running: false` right after `running: true`
 * for the same chat. Another chat opening (or the chat starting) is never a finished reply.
 */
export function useLatestReply(): LatestReply {
  const [replying, setReplying] = useState(false);
  const [line, setLine] = useState('');
  const [landed, setLanded] = useState(0);
  const last = useRef<ReplyChangeDetail | null>(null);

  const onReplyChange = useCallback((reply: ReplyChangeDetail) => {
    const before = last.current;
    last.current = reply;
    setReplying(reply.running);
    setLine(firstReplyLine(reply.text));
    if (!reply.running && before?.running && before.chatId === reply.chatId)
      setLanded((n) => n + 1);
  }, []);

  return { replying, line, landed, onReplyChange };
}
