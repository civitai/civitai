import { forwardRef } from 'react';
import { Text, UnstyledButton } from '@mantine/core';
import { IconChevronDown, IconChevronUp } from '@tabler/icons-react';
import clsx from 'clsx';
import classes from './AppAssistant.module.scss';

export interface DockedChatBarProps {
  expanded: boolean;
  /** A reply is running. */
  replying: boolean;
  /** The first line of the latest reply, as plain words; `''` while there is none. */
  latest: string;
  /** A reply ended while the chat was collapsed, and the user has not opened it since. */
  unread: boolean;
  onToggle: () => void;
}

/**
 * The docked chat's bar, in the chat's `composer-top` slot right above its message box: one 44px
 * row that opens and closes the chat over the preview, shows one line of the latest reply (or that a
 * reply is running), and a dot once a reply has landed that the user has not seen.
 */
export const DockedChatBar = forwardRef<HTMLDivElement, DockedChatBarProps>(function DockedChatBar(
  { expanded, replying, latest, unread, onToggle },
  ref
) {
  const Chevron = expanded ? IconChevronDown : IconChevronUp;
  return (
    <div ref={ref} className="border-t border-solid border-gray-3 dark:border-dark-4">
      <UnstyledButton
        className="flex min-h-11 w-full items-center gap-2 px-4"
        aria-expanded={expanded}
        aria-label={expanded ? 'Hide chat' : 'Show chat'}
        aria-describedby="app-assistant-docked-chat-status"
        onClick={onToggle}
        data-testid="docked-chat-toggle"
      >
        <Chevron size={18} className="shrink-0" aria-hidden />
        <Text
          size="sm"
          c={replying || latest ? undefined : 'dimmed'}
          truncate
          className="min-w-0 flex-1 text-left"
          id="app-assistant-docked-chat-status"
          role="status"
          data-testid="docked-chat-status"
        >
          {replying ? 'Replying…' : latest || 'Chat with the assistant'}
          {unread && <span className="sr-only"> · New reply</span>}
        </Text>
        {unread && (
          <span
            aria-hidden
            className={clsx('size-2.5 shrink-0 rounded-full', classes.unreadDot)}
            data-testid="docked-chat-unread"
          />
        )}
      </UnstyledButton>
    </div>
  );
});
