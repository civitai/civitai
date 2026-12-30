import type { RefObject } from 'react';
import { useEffect, useState } from 'react';
import { Text } from '@mantine/core';
import { CIVBOT_AI_DISCLOSURE, watchChatEmpty } from '@civitai/shared/civbot';

/** CivBot's start-screen line, shown while the `<civitai-chat>` in `chatRef` has no messages. */
export function CivBotDisclosure({ chatRef }: { chatRef: RefObject<EventTarget | null> }) {
  const [empty, setEmpty] = useState(true);

  // Mounted before the chat starts, so the last chat it opens on start is seen.
  useEffect(() => {
    const chat = chatRef.current;
    return chat ? watchChatEmpty(chat, setEmpty) : undefined;
  }, [chatRef]);

  if (!empty) return null;
  return (
    <Text size="xs" c="dimmed" ta="center" px="xs" py={4}>
      {CIVBOT_AI_DISCLOSURE}
    </Text>
  );
}
