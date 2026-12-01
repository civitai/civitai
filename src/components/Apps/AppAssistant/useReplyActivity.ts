import type { MutableRefObject } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CanSendChangeDetail } from '@civitai/components-chat/civitai-chat';

type ReplyChat = Pick<HTMLElement, 'addEventListener' | 'removeEventListener'> & {
  readonly canSend: boolean;
};

export interface ReplyActivity {
  /** A reply the page expects is running: the chat cannot send since it was asked for. */
  replying: boolean;
  /** Counts each reply that ended after the page expected it (starts at 0). */
  landed: number;
  /** The page just let a reply start: a message went, or the chat asks again for a failed one. */
  expectReply: () => void;
  /** Forget an expected reply (another chat opened): its end is not this chat's. */
  forget: () => void;
}

/**
 * Whether a reply is running, read from what the chat's public surface has (components-chat 0.36):
 * the page marks the moments a reply starts (`expectReply`) and the chat's `can-send-change` says when
 * it can send again. An approximation: `canSend` is also false while the chat holds for its own
 * reasons (a saved chat opening, an app's tools being listed), and such a hold during an expected
 * reply reads as part of it. Nothing reads as replying unless the page expected a reply.
 */
export function useReplyActivity(
  chatRef: MutableRefObject<ReplyChat | null>,
  ready: boolean
): ReplyActivity {
  const [replying, setReplying] = useState(false);
  const [landed, setLanded] = useState(0);
  // A reply was asked for, and whether the chat has since been unable to send (it took it).
  const expected = useRef(false);
  const busy = useRef(false);

  const expectReply = useCallback(() => {
    expected.current = true;
    // `before-send` fires while the chat can still send; a released message may go while it holds.
    busy.current = chatRef.current ? !chatRef.current.canSend : false;
    setReplying(busy.current);
  }, [chatRef]);

  const forget = useCallback(() => {
    expected.current = false;
    busy.current = false;
    setReplying(false);
  }, []);

  useEffect(() => {
    const chat = chatRef.current;
    if (!ready || !chat) return;
    const onChange = (event: Event) => {
      if (!expected.current) return;
      const { canSend } = (event as CustomEvent<CanSendChangeDetail>).detail;
      if (!canSend) {
        busy.current = true;
        setReplying(true);
        return;
      }
      // Able to send again before it ever took the message (cancelled, or refused): no reply ended.
      if (!busy.current) return;
      expected.current = false;
      busy.current = false;
      setReplying(false);
      setLanded((n) => n + 1);
    };
    chat.addEventListener('can-send-change', onChange);
    return () => chat.removeEventListener('can-send-change', onChange);
  }, [chatRef, ready]);

  return { replying, landed, expectReply, forget };
}
