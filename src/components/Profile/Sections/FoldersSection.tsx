import { Button, Text } from '@mantine/core';
import { IconArrowRight, IconFolder } from '@tabler/icons-react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { useInViewDynamic } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { overviewFolders } from '~/components/Profile/Folders/folder-rows';
import { FolderRow } from '~/components/Profile/Folders/FolderRow';
import type { ProfileSectionProps } from '~/components/Profile/ProfileSection';
import { ProfileSection, ProfileSectionPreview } from '~/components/Profile/ProfileSection';
import classes from '~/components/Profile/ProfileSection.module.css';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type { ProfileSectionSchema } from '~/server/schema/user-profile.schema';
import { trpc } from '~/utils/trpc';

/** The folders the owner picked for the Overview, as cards that scroll sideways. */
export const FoldersSection = ({ user }: ProfileSectionProps) => {
  const features = useFeatureFlags();
  const currentUser = useCurrentUser();
  const [ref, inView] = useInViewDynamic({ id: 'profile-folders-section' });
  const browsingLevel = useBrowsingLevelDebounced();
  const enabled = !!features.profileRedesign && !!features.profileFolders;
  const { data, isLoading } = trpc.profileFolders.getAll.useQuery(
    { userId: user.id, browsingLevel },
    { enabled: enabled && inView }
  );

  if (!enabled) return null;
  const folderIds = ((user.profile?.profileSectionsSettings ?? []) as ProfileSectionSchema[]).find(
    (section) => section.key === 'folders'
  )?.folderIds;
  const folders = overviewFolders(data?.rows ?? [], folderIds);
  const isNullState = !!data && !folders.length;
  if (isNullState && inView) return null;

  return (
    <div ref={ref} className={isNullState ? undefined : classes.profileSection}>
      {inView &&
        (isLoading ? (
          <ProfileSectionPreview rowCount={1} />
        ) : (
          <ProfileSection
            title="Folders"
            icon={<IconFolder />}
            action={
              <Link legacyBehavior href={`/user/${user.username}/folders`} passHref>
                <Button
                  h={34}
                  component="a"
                  variant="subtle"
                  rightSection={<IconArrowRight size={16} />}
                >
                  <Text inherit>View all folders</Text>
                </Button>
              </Link>
            }
          >
            <FolderRow
              row={{ name: '', folders }}
              user={user}
              isOwner={currentUser?.id === user.id}
            />
          </ProfileSection>
        ))}
    </div>
  );
};
