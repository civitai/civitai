import { Divider, Group, Indicator, Stack, Text } from '@mantine/core';
import { useLocalStorage } from '@mantine/hooks';
import { IconCheck, IconExclamationMark, IconStack2 } from '@tabler/icons-react';
import { useEffect, useRef, useState } from 'react';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { Popover } from '~/components/MantineOverlays';
import type { MyQuant } from '~/components/QuantStudio/my-quants';
import { QUANT_KEEP_DAYS, useMyQuants } from '~/components/QuantStudio/my-quants';
import { DownloadQuantButton, MyQuantRow } from '~/components/QuantStudio/MyQuantRow';
import { quantFormatLabel } from '~/shared/constants/quant-studio.constants';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';

/** A finished quant started within this long counts as news on the tracker, until the popover is opened. */
const NEWS_HOURS = 24;
const SEEN_KEY = 'quant-tracker-seen';

const isFinished = (q: MyQuant) => q.state === 'ready' || q.state === 'failed';
const isRecent = (q: MyQuant) =>
  Date.now() - new Date(q.createdAt).getTime() < NEWS_HOURS * 60 * 60 * 1000;

/**
 * The header's quant button, beside the upload tracker: shown while a quant runs or one finished
 * since the viewer last opened it. Lists running quants and those finished recently, across all models.
 */
export function QuantTracker() {
  const { quants } = useMyQuants();
  const [seen, setSeen] = useLocalStorage<string[]>({ key: SEEN_KEY, defaultValue: [] });
  const [opened, setOpened] = useState(false);

  const running = quants.filter((q) => q.state === 'running');
  const news = quants.filter((q) => isFinished(q) && isRecent(q) && !seen.includes(q.workflowId));
  // Opening marks everything seen; stay mounted until it closes so the list doesn't vanish.
  if (!running.length && !news.length && !opened) return null;

  const listed = quants.filter((q) => q.state === 'running' || (isFinished(q) && isRecent(q)));
  const failedNews = news.some((q) => q.state === 'failed');
  const label = running.length ? (
    running.length
  ) : failedNews ? (
    <IconExclamationMark size={12} stroke={3} />
  ) : (
    <IconCheck size={12} stroke={3} />
  );
  const color = running.length ? 'violet' : failedNews ? 'red' : 'green';
  const readyCount = listed.filter((q) => q.state === 'ready').length;

  return (
    <Popover
      width={360}
      position="bottom-end"
      onOpen={() => {
        setOpened(true);
        setSeen(listed.filter(isFinished).map((q) => q.workflowId));
      }}
      onClose={() => setOpened(false)}
    >
      <Popover.Target>
        <Indicator color={color} label={label} size={16}>
          <LegacyActionIcon aria-label="Quants">
            <IconStack2 />
          </LegacyActionIcon>
        </Indicator>
      </Popover.Target>
      <Popover.Dropdown p={0}>
        <Group justify="space-between" p="sm">
          <Text fw="bold" size="sm">
            Quants
          </Text>
          <Text size="xs" c="dimmed">
            {[
              running.length ? `${running.length} running` : null,
              readyCount ? `${readyCount} ready` : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </Text>
        </Group>
        <Divider />
        <Stack gap="sm" p="sm" style={{ overflow: 'auto', maxHeight: 320 }}>
          {listed.map((quant) => (
            <MyQuantRow key={quant.workflowId} quant={quant} showModel />
          ))}
        </Stack>
        <Divider />
        <Text size="xs" c="dimmed" p="sm">
          Ready quants stay downloadable for {QUANT_KEEP_DAYS} days, from the model&apos;s page.
        </Text>
      </Popover.Dropdown>
    </Popover>
  );
}

/** Toasts when one of the viewer's quants finishes while they are on the site. Mount once. */
export function QuantFinishedToasts() {
  const { quants } = useMyQuants();
  const previous = useRef<Map<string, MyQuant['state']>>();

  useEffect(() => {
    const before = previous.current;
    previous.current = new Map(quants.map((q) => [q.workflowId, q.state]));
    // The first answer is history, not news.
    if (!before) return;
    for (const quant of quants) {
      if (before.get(quant.workflowId) !== 'running') continue;
      const name = `${quantFormatLabel(quant.format).toLowerCase()} quant of ${quant.modelName}`;
      if (quant.state === 'ready')
        showSuccessNotification({
          title: `Your ${name} is ready`,
          message: <DownloadQuantButton quant={quant} />,
          autoClose: 15_000,
        });
      else if (quant.state === 'failed')
        showErrorNotification({
          title: `Your ${name} couldn't be made`,
          error: new Error(
            quant.refunded
              ? `⚡ ${quant.refunded.toLocaleString()} has been refunded.`
              : 'Try again from the model page.'
          ),
        });
    }
  }, [quants]);

  return null;
}
