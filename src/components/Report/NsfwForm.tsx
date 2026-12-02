import React, { useMemo } from 'react';
import { createReportForm } from './create-report-form';
import { withController } from '~/libs/form/hoc/withController';
import { reportNsfwDetailsSchema } from '~/server/schema/report.schema';
import type { InputWrapperProps } from '@mantine/core';
import { Accordion, Badge, Chip, Group, Input, Text } from '@mantine/core';
import { entityModerationCategories } from '~/libs/moderation';
import { InputTextArea } from '~/libs/form/inputs/InputTextArea';
import type { TagVotableEntityType } from '~/libs/tags';
import * as z from 'zod';

export const ImageNsfwForm = createReportForm({
  schema: reportNsfwDetailsSchema.extend({
    tags: z.array(z.string()).min(1, 'Please select at least one reason'),
  }),
  Element: () => {
    return (
      <>
        <InputModerationTags type="image" name="tags" label="Select all that apply" required />
        <InputTextArea name="comment" label="Comment (optional)" />
      </>
    );
  },
});

export const ModelNsfwForm = createReportForm({
  schema: reportNsfwDetailsSchema.extend({
    tags: z.array(z.string()).min(1, 'Please select at least one reason'),
  }),
  Element: () => {
    return (
      <>
        <InputModerationTags type="model" name="tags" label="Select all that apply" required />
        <InputTextArea name="comment" label="Comment (optional)" />
      </>
    );
  },
});

export const ArticleNsfwForm = createReportForm({
  schema: reportNsfwDetailsSchema,
  Element: () => {
    return (
      <>
        <InputTextArea name="comment" label="Comment (optional)" />
      </>
    );
  },
});

type ModerationTagsInputProps = Omit<InputWrapperProps, 'children' | 'onChange'> & {
  value?: string[];
  type: TagVotableEntityType;
  onChange?: (value: string[]) => void;
};

const defaultAccordions: Record<TagVotableEntityType, string[]> = {
  model: ['explicit nudity'],
  image: ['suggestive', 'explicit nudity'],
};
function ModerationTagsInput({ value = [], onChange, type, ...props }: ModerationTagsInputProps) {
  value = Array.isArray(value) ? value : value ? [value] : [];

  const toggleTag = (tag: string) => {
    const updated = value.includes(tag) ? value.filter((x) => x !== tag) : [...value, tag];
    onChange?.(updated);
  };

  const moderationCategories = useMemo(() => entityModerationCategories[type], [type]);

  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const category of moderationCategories) {
      counts[category.value] = 0;
      for (const child of category.children ?? [])
        if (value.includes(child.value)) counts[category.value] += 1;
    }
    return counts;
  }, [value]);

  return (
    <Input.Wrapper {...props}>
      <Accordion defaultValue={defaultAccordions[type]} variant="contained" multiple>
        {moderationCategories
          .filter((x) => !!x.children?.length && !x.noInput)
          .map((category) => {
            const count = categoryCounts[category.value];
            return (
              <Accordion.Item key={category.value} value={category.value}>
                <Accordion.Control py="xs">
                  <Group justify="space-between">
                    <Text fw={500}>{category.label}</Text>
                    {count && <Badge>{count}</Badge>}
                  </Group>
                </Accordion.Control>
                <Accordion.Panel>
                  <Group gap={5}>
                    {category.children
                      ?.filter((x) => !x.noInput)
                      .map((child) => (
                        <Chip
                          variant="filled"
                          radius="xs"
                          size="xs"
                          key={child.value}
                          onChange={() => toggleTag(child.value)}
                          checked={value.includes(child.value) ?? false}
                        >
                          <span>{child.label}</span>
                        </Chip>
                      ))}
                  </Group>
                </Accordion.Panel>
              </Accordion.Item>
            );
          })}
      </Accordion>
    </Input.Wrapper>
  );
}
const InputModerationTags = withController(ModerationTagsInput);
