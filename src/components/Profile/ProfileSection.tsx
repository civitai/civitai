import { AspectRatio, Group, Skeleton, Stack, Text, ThemeIcon } from '@mantine/core';
import { IconCloudOff } from '@tabler/icons-react';
import React from 'react';
import type { UserWithProfile } from '~/types/router';
import { containerQuery } from '~/utils/mantine-css-helpers';
import { ShowcaseGrid } from '~/components/Profile/Sections/ShowcaseGrid';
import classes from '~/components/Profile/ProfileSection.module.css';

type Props = {
  title: string;
  icon: React.ReactNode;
  children?: React.ReactNode;
  action?: React.ReactNode;
};

export type ProfileSectionProps = { user: UserWithProfile & { username: string } };

export const ProfileSectionPreview = ({
  rowCount = 1,
  columnCount = 7,
}: {
  rowCount?: number;
  columnCount?: number;
}) => {
  return (
    <Stack gap="md" w="100%">
      {/* Mirrors ProfileSection's header row so the section keeps its height when it loads. */}
      <Group>
        <Skeleton width={44} height={44} radius="sm" />
        <Skeleton width="33%">
          <Text className={classes.title} fw={590}>
            &nbsp;
          </Text>
        </Skeleton>
      </Group>
      <ShowcaseGrid itemCount={rowCount * columnCount} rows={rowCount}>
        {Array.from({ length: rowCount * columnCount }).map((_, i) => (
          <AspectRatio key={i} ratio={7 / 9}>
            <Skeleton width="100%" />
          </AspectRatio>
        ))}
      </ShowcaseGrid>
    </Stack>
  );
};
export const ProfileSection = ({ children, title, icon, action }: Props) => {
  return (
    <Stack gap="md">
      <Group justify="space-between" align="center">
        <Group>
          <ThemeIcon size="xl" color="dark" variant="default">
            {icon}
          </ThemeIcon>
          <Text
            className={classes.title}
            fw={590}
            // White or black by theme, and dark or light on a member's card colour.
            c="var(--mantine-color-bright)"
          >
            {title}
          </Text>
        </Group>
        {action && <div className={classes.action}>{action}</div>}
      </Group>
      {children}
    </Stack>
  );
};

export const ProfileSectionNoResults = () => {
  return (
    <Stack align="center" py="lg">
      <ThemeIcon size={128} radius={100}>
        <IconCloudOff size={80} />
      </ThemeIcon>
      <Text fz={32} align="center">
        No results found
      </Text>
      <Text align="center">
        {"Try adjusting your search or filters to find what you're looking for"}
      </Text>
    </Stack>
  );
};
