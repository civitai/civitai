import { Stack, Text, UnstyledButton } from '@mantine/core';
import { IconCheck, IconChevronDown, IconFile } from '@tabler/icons-react';
import { Menu } from '~/components/MantineOverlays';
import { fileChoiceLabel } from '~/components/generation_v2/inputs/file-pick';
import type { GenerationFileChoice } from '~/shared/types/generation.types';

/** Picking the default clears the pick rather than storing its id, so the request keeps the version's unpinned default AIR. */
export function GenerationFileSelect({
  choices,
  fileId,
  onChange,
  disabled,
}: {
  choices: GenerationFileChoice[];
  fileId?: number;
  onChange: (fileId: number | undefined) => void;
  disabled?: boolean;
}) {
  const selected = choices.find((c) => c.id === fileId) ?? choices.find((c) => c.isDefault);

  return (
    <Menu position="bottom-start" withinPortal disabled={disabled}>
      <Menu.Target>
        <UnstyledButton
          className="flex w-fit min-w-0 items-center gap-1 rounded-md border border-solid border-gray-4 bg-gray-0 py-0.5 pl-1.5 pr-1 text-xs text-gray-8 transition-colors hover:border-blue-5 hover:bg-gray-1 disabled:opacity-60 dark:border-dark-4 dark:bg-dark-6 dark:text-dark-0 dark:hover:border-blue-5 dark:hover:bg-dark-5"
          title={selected?.name}
          aria-label="Choose which file to generate with"
          disabled={disabled}
        >
          <IconFile size={12} className="shrink-0" />
          <span className="truncate">{selected ? fileChoiceLabel(selected) : 'File'}</span>
          <IconChevronDown size={14} className="shrink-0" />
        </UnstyledButton>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Label>File</Menu.Label>
        {choices.map((choice) => (
          <Menu.Item
            key={choice.id}
            onClick={() => onChange(choice.isDefault ? undefined : choice.id)}
            rightSection={choice.id === selected?.id ? <IconCheck size={14} /> : undefined}
          >
            <Stack gap={0}>
              <Text size="xs">
                {fileChoiceLabel(choice)}
                {choice.isDefault && ' (default)'}
              </Text>
              <Text size="xs" c="dimmed" maw={260} truncate>
                {choice.name}
              </Text>
            </Stack>
          </Menu.Item>
        ))}
      </Menu.Dropdown>
    </Menu>
  );
}
