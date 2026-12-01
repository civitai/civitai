import type { MutableRefObject } from 'react';
import { useEffect, useRef, useState } from 'react';
import type { ReplyChangeDetail } from '@civitai/components-chat/civitai-chat';

type ReplyChat = Pick<HTMLElement, 'addEventListener' | 'removeEventListener'> & {
  readonly replying: boolean;
};

export interface LatestReply {
  /** A reply is running in the open chat (the chat's `replying`). */
  replying: boolean;
  /** The first line of the open chat's latest reply, as plain words; `''` while it has none. */
  line: string;
  /** Counts each reply that finished in the chat it started in (starts at 0). */
  landed: number;
}

/**
 * The first line of a reply's words (markdown source), as one plain line: list markers, heading and
 * quote marks, emphasis and code ticks dropped, and a link left as its text.
 */
export function firstReplyLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim()) ?? '';
  return line
    .replace(/^\s*(?:[#>]+|[-*+]|\d+[.)])\s+/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The open chat's latest reply, from the chat's `reply-change` (components-chat 0.37): whether one is
 * running, its first line, and each time one finishes — `running: false` right after `running: true`
 * for the same chat. Another chat opening (or the chat starting) is never a finished reply.
 */
export function useLatestReply(
  chatRef: MutableRefObject<ReplyChat | null>,
  ready: boolean
): LatestReply {
  const [replying, setReplying] = useState(false);
  const [line, setLine] = useState('');
  const [landed, setLanded] = useState(0);
  const last = useRef<ReplyChangeDetail | null>(null);

  useEffect(() => {
    const chat = chatRef.current;
    if (!ready || !chat) return;
    // A reply that started before this listens reads as running from the start.
    setReplying(chat.replying);
    const onChange = (event: Event) => {
      const reply = (event as CustomEvent<ReplyChangeDetail>).detail;
      const before = last.current;
      last.current = reply;
      setReplying(reply.running);
      setLine(firstReplyLine(reply.text));
      if (!reply.running && before?.running && before.chatId === reply.chatId)
        setLanded((n) => n + 1);
    };
    chat.addEventListener('reply-change', onChange);
    return () => chat.removeEventListener('reply-change', onChange);
  }, [chatRef, ready]);

  return { replying, line, landed };
}
