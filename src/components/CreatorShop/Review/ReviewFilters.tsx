import { Anchor, Button, Group, Stack, Text, UnstyledButton } from '@mantine/core';
import { IconAdjustmentsHorizontal, IconX } from '@tabler/icons-react';
import clsx from 'clsx';
import { useState } from 'react';
import { Popover } from '~/components/MantineOverlays';
import type { GetReviewQueueInput } from '~/server/schema/creator-shop.schema';

export type QueueRefinements = Pick<GetReviewQueueInput, 'resale' | 'eventTags' | 'quantity'>;
type RefinementKey = keyof QueueRefinements;

const refinementGroups: {
  key: RefinementKey;
  title: string;
  options: { value: string; label: string; chip: string }[];
}[] = [
  {
    key: 'resale',
    title: 'Resale',
    options: [
      { value: 'resellable', label: 'Resellable', chip: 'Resellable' },
      { value: 'ownerOnly', label: 'Owner only', chip: 'Owner only' },
    ],
  },
  {
    key: 'eventTags',
    title: 'Event tags',
    options: [
      { value: 'tagged', label: 'Has tags', chip: 'Has tags' },
      { value: 'untagged', label: 'No tags', chip: 'No tags' },
    ],
  },
  {
    key: 'quantity',
    title: 'Quantity',
    options: [
      { value: 'limited', label: 'Limited', chip: 'Limited quantity' },
      { value: 'unlimited', label: 'Unlimited', chip: 'Unlimited quantity' },
    ],
  },
];

const optionClass = (on: boolean) =>
  clsx(
    'min-h-[34px] whitespace-nowrap rounded-md border px-1 text-[13px]',
    on
      ? 'border-blue-6 bg-blue-1 text-blue-9 dark:bg-blue-9/30 dark:text-blue-2'
      : 'border-gray-3 dark:border-dark-4'
  );

export const activeChipClass =
  'flex min-h-8 items-center gap-1.5 whitespace-nowrap rounded-full border border-blue-6 bg-blue-1 pl-3 pr-2.5 text-[13px] text-blue-9 dark:bg-blue-9/30 dark:text-blue-2';

export function ReviewFiltersButton({
  value,
  onChange,
}: {
  value: QueueRefinements;
  onChange: (value: QueueRefinements) => void;
}) {
  const [opened, setOpened] = useState(false);
  const active = refinementGroups.filter((group) => value[group.key]).length;
  const set = (key: RefinementKey, next: string | undefined) =>
    onChange({ ...value, [key]: next } as QueueRefinements);

  return (
    <Popover
      opened={opened}
      onChange={setOpened}
      position="bottom-end"
      width={320}
      withinPortal
      shadow="md"
    >
      <Popover.Target>
        <Button
          onClick={() => setOpened((o) => !o)}
          aria-expanded={opened}
          variant={active ? 'light' : 'default'}
          leftSection={<IconAdjustmentsHorizontal size={16} />}
          rightSection={
            active ? (
              <span className="rounded-full bg-blue-7 px-1.5 text-xs text-white">{active}</span>
            ) : undefined
          }
        >
          Filters
        </Button>
      </Popover.Target>
      <Popover.Dropdown p="xs">
        <Stack gap={4}>
          {refinementGroups.map((group) => (
            <Stack key={group.key} gap={5} p={4} pb={8}>
              <Text size="xs" c="dimmed">
                {group.title}
              </Text>
              <div className="grid grid-cols-3 gap-1">
                <UnstyledButton
                  aria-pressed={!value[group.key]}
                  className={optionClass(!value[group.key])}
                  onClick={() => set(group.key, undefined)}
                >
                  Any
                </UnstyledButton>
                {group.options.map((option) => {
                  const on = value[group.key] === option.value;
                  return (
                    <UnstyledButton
                      key={option.value}
                      aria-pressed={on}
                      className={optionClass(on)}
                      onClick={() => set(group.key, on ? undefined : option.value)}
                    >
                      {option.label}
                    </UnstyledButton>
                  );
                })}
              </div>
            </Stack>
          ))}
          <Group
            justify="space-between"
            px="xs"
            pt="xs"
            className="border-t border-gray-3 dark:border-dark-4"
          >
            <Anchor component="button" type="button" size="sm" onClick={() => onChange({})}>
              Clear
            </Anchor>
            <Anchor
              component="button"
              type="button"
              size="sm"
              fw={600}
              c="dimmed"
              onClick={() => setOpened(false)}
            >
              Done
            </Anchor>
          </Group>
        </Stack>
      </Popover.Dropdown>
    </Popover>
  );
}

export function ActiveRefinementChips({
  value,
  onChange,
}: {
  value: QueueRefinements;
  onChange: (value: QueueRefinements) => void;
}) {
  return (
    <>
      {refinementGroups.flatMap((group) => {
        const option = group.options.find((o) => o.value === value[group.key]);
        if (!option) return [];
        return (
          <UnstyledButton
            key={group.key}
            aria-label={`Remove filter: ${option.chip}`}
            onClick={() => onChange({ ...value, [group.key]: undefined })}
            className={activeChipClass}
          >
            {option.chip}
            <IconX size={11} stroke={3} />
          </UnstyledButton>
        );
      })}
    </>
  );
}
