import type { InputWrapperProps } from '@mantine/core';
import { ActionIcon, Button, Chip, Group, Input, Stack, Switch, Text } from '@mantine/core';
import React, { useState } from 'react';
import { useDidUpdate } from '@mantine/hooks';
import type {
  ProfileSectionSchema,
  ProfileSectionType,
  ShowcaseSectionSchema,
} from '~/server/schema/user-profile.schema';
import { showcaseSectionLimits } from '~/server/schema/user-profile.schema';
import { IconArrowsMoveVertical, IconPencil, IconPlus } from '@tabler/icons-react';
import {
  getAllAvailableProfileSections,
  getShowcaseSectionByKey,
  isCustomShowcaseKey,
  profileSectionLabels,
} from '~/components/Profile/profile.utils';
import { dialogStore } from '~/components/Dialog/dialogStore';
import ShowcaseSectionModal from '~/components/Profile/ShowcaseSectionModal';
import type { DragEndEvent, Modifier, UniqueIdentifier } from '@dnd-kit/core';
import { rectIntersection, DndContext, PointerSensor, useSensor, useSensors } from '@dnd-kit/core';

// Lock dragging to the vertical axis (sections only reorder up/down).
const restrictToVerticalAxis: Modifier = ({ transform }) => ({ ...transform, x: 0 });
import { arrayMove, SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { SortableHandleRow } from '~/components/ImageUpload/SortableHandleRow';
import { isEqual } from 'lodash-es';
import { withController } from '~/libs/form/hoc/withController';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { OverviewFoldersInput } from '~/components/Profile/OverviewFoldersInput';
import { useCurrentUser } from '~/hooks/useCurrentUser';

type ProfileSectionsSettingsInputProps = Omit<InputWrapperProps, 'children' | 'onChange'> & {
  value?: ProfileSectionSchema[];
  onChange?: (value: ProfileSectionSchema[]) => void;
  showcaseSections?: ShowcaseSectionSchema[];
};

const noShowcaseSections: ShowcaseSectionSchema[] = [];

export const ProfileSectionsSettingsInput = ({
  value,
  onChange,
  showcaseSections = noShowcaseSections,
  ...props
}: ProfileSectionsSettingsInputProps) => {
  const features = useFeatureFlags();
  const currentUser = useCurrentUser();
  const [sections, setSections] = useState<ProfileSectionSchema[]>(
    getAllAvailableProfileSections(value || [], showcaseSections)
  );
  const [error, setError] = useState('');

  useDidUpdate(() => {
    if (sections) {
      onChange?.(sections);
    }
  }, [sections]);

  useDidUpdate(() => {
    if (!isEqual(value, sections)) {
      // Value changed outside.
      setSections(getAllAvailableProfileSections(value || [], showcaseSections));
    }
  }, [value]);

  useDidUpdate(() => {
    setSections((current) => getAllAvailableProfileSections(current, showcaseSections));
  }, [showcaseSections]);

  const openShowcaseSection = (sectionId?: string) =>
    dialogStore.trigger({
      component: ShowcaseSectionModal,
      props: { sections: showcaseSections, sectionId },
    });

  const onToggleSection = (key: string) => {
    setSections((current) =>
      current.map((s) => (s.key === key ? { ...s, enabled: !s.enabled } : s))
    );
  };

  const onToggleHalfWidth = (key: string) => {
    setSections((current) =>
      current.map((s) =>
        s.key === key ? { ...s, width: s.width === 'half' ? 'full' : 'half' } : s
      )
    );
  };

  const onFolderIdsChange = (folderIds: number[]) => {
    setSections((current) => current.map((s) => (s.key === 'folders' ? { ...s, folderIds } : s)));
  };

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }));

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (over && active.id !== over.id) {
      setSections((items) => {
        const ids = items.map(({ key }): UniqueIdentifier => key);
        const oldIndex = ids.indexOf(active.id);
        const newIndex = ids.indexOf(over.id);
        const sorted = arrayMove(items, oldIndex, newIndex);
        return sorted;
      });
    }
  };

  return (
    <Input.Wrapper {...props} error={props.error ?? error}>
      <Stack mt="md" gap="xs">
        <DndContext
          sensors={sensors}
          collisionDetection={rectIntersection}
          onDragEnd={handleDragEnd}
          modifiers={[restrictToVerticalAxis]}
        >
          <SortableContext
            items={sections.map((s) => s.key)}
            strategy={verticalListSortingStrategy}
          >
            <Stack>
              {sections.map((s) => {
                // Kept in the saved list either way; only the toggle waits for the flag.
                if (s.key === 'creatorJourney' && !features.creatorJourney) return null;
                if (s.key === 'recent' && !features.profileRedesign) return null;
                if (s.key === 'music' && !features.music) return null;
                if (s.key === 'folders' && !(features.profileRedesign && features.profileFolders))
                  return null;
                // Toggled only from the Tree Farm page.
                if (s.key === 'holiday') return null;
                const showcase = getShowcaseSectionByKey(s.key, showcaseSections);
                if (isCustomShowcaseKey(s.key) && (!features.profileShowcases || !showcase))
                  return null;
                const label = showcase
                  ? showcase.title
                  : profileSectionLabels[s.key as ProfileSectionType];
                return (
                  <SortableHandleRow
                    key={s.key}
                    id={s.key}
                    handle={<IconArrowsMoveVertical />}
                    handleLabel={`Reorder ${label}`}
                    className="rounded-md border border-solid border-gray-3 bg-gray-1 p-2 dark:border-dark-4 dark:bg-dark-6"
                  >
                    <Group wrap="nowrap">
                      <Text size="sm" lineClamp={1}>
                        {label}
                      </Text>
                      {showcase && (
                        <ActionIcon
                          variant="subtle"
                          onClick={() => openShowcaseSection(showcase.id)}
                          aria-label={`Edit ${showcase.title}`}
                        >
                          <IconPencil size={16} />
                        </ActionIcon>
                      )}
                      {features.profileRedesign && (
                        <Chip
                          size="xs"
                          ml="auto"
                          checked={s.width === 'half'}
                          onChange={() => onToggleHalfWidth(s.key)}
                          aria-label={`Show ${label} at half width`}
                        >
                          Half width
                        </Chip>
                      )}
                      <Switch
                        checked={s.enabled}
                        onChange={() => onToggleSection(s.key)}
                        labelPosition="left"
                        aria-label={label}
                        ml={features.profileRedesign ? undefined : 'auto'}
                      />
                    </Group>
                    {s.key === 'folders' && s.enabled && currentUser && (
                      <div className="mt-2">
                        <OverviewFoldersInput
                          userId={currentUser.id}
                          value={s.folderIds}
                          onChange={onFolderIdsChange}
                        />
                      </div>
                    )}
                  </SortableHandleRow>
                );
              })}
            </Stack>
          </SortableContext>
        </DndContext>
        {features.profileShowcases && (
          <Button
            variant="light"
            leftSection={<IconPlus size={16} />}
            onClick={() => openShowcaseSection()}
            disabled={showcaseSections.length >= showcaseSectionLimits.sections}
          >
            Add showcase section ({showcaseSections.length}/{showcaseSectionLimits.sections})
          </Button>
        )}
      </Stack>
    </Input.Wrapper>
  );
};

export const InputProfileSectionsSettingsInput = withController(ProfileSectionsSettingsInput);
